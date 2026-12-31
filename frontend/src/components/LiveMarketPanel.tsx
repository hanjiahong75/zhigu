import { useEffect, useRef, useState } from "react";
import { App, Tag, Tooltip, Button, Switch, Select, Input, Modal, Empty, Popconfirm } from "antd";
import {
  ReloadOutlined, CloseOutlined, LeftOutlined, StockOutlined,
  PlusOutlined, DeleteOutlined, EyeOutlined, HistoryOutlined, RobotOutlined,
} from "@ant-design/icons";
import {
  getWatchlist, quoteKey,
  getThreadWatches, addThreadWatch, removeThreadWatch, refreshThreadWatch,
  getConclusionDiff, subscribeWatchlist, type ThreadWatch,
} from "../api/client";
import { useQuoteStream } from "../api/useQuoteStream";
import { streamLabel, useSignalStream, type LiveAdvice } from "../api/useSignalStream";
import { useChat } from "../api/ChatContext";
import { useIsMobile } from "../hooks/useIsMobile";
import { useAuth } from "../api/auth";
import type { WatchlistItem } from "../types";
import "./liveMarket.css";

const RATING_COLOR: Record<string, string> = {
  "强烈买入": "red",
  "买入": "red",
  "观望": "default",
  "卖出": "green",
  "强烈卖出": "green",
};

const TRIGGER_LABEL: Record<string, string> = {
  rating_change: "评级变化",
  price_move: "价格异动",
  manual: "手动刷新",
  deep_analysis: "深度研判",
  strong_band: "进入强信号",
  score_jump: "得分跳变",
};

function triggerLabel(t?: string): string {
  if (!t) return "";
  if (t.startsWith("deep:")) return TRIGGER_LABEL[t.slice(5)] || "异动";
  return TRIGGER_LABEL[t] || t;
}

function relTime(ts?: number): string {
  if (!ts) return "";
  const diff = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  if (diff < 60) return `${diff}秒前`;
  if (diff < 3600) return `${Math.floor(diff / 60)}分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}小时前`;
  return `${Math.floor(diff / 86400)}天前`;
}

/** The board is a compact signal view, so markdown emphasis markers are stripped
 *  rather than rendered (list numbering and line structure are preserved). */
function plainText(text: string): string {
  return (text || "").replace(/\*\*(.+?)\*\*/g, "$1").replace(/`/g, "").trim();
}

function marketOfCode(code: string): string {
  return code.startsWith("6") || code.startsWith("9") ? "sh" : "sz";
}

function ratingTag(rating: string | undefined) {
  const r = rating || "--";
  return <Tag color={RATING_COLOR[r] || "default"} style={{ margin: 0 }}>{r}</Tag>;
}

/** Advice to render for a code: the freshest streamed event, else the persisted one. */
function resolveAdvice(code: string, w: ThreadWatch,
                       streamed?: LiveAdvice): LiveAdvice | null {
  if (streamed?.thread_id === w.thread_id && streamed.ts >= Math.floor(w.last_advice_ts || 0)) return streamed;
  if (!w.last_advice) return null;
  return {
    thread_id: w.thread_id, code, name: w.name || code, market: w.market,
    old_rating: "", new_rating: w.last_rating || "",
    score: w.last_score || 0, confidence: w.last_confidence || 0,
    content: w.last_advice, trigger: w.last_advice_trigger || "",
    source: "monitor", ts: w.last_advice_ts || 0,
  };
}

// Liquid-glass morph helpers (panel outline in objectBoundingBox space: 0..1)
const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
const lp = (a: number, b: number, t: number) => a + (b - a) * t;
function morphPath(p: number): string {
  // Unfold anchor is the top-right corner; the bottom/left edge trails behind
  const A: [number, number] = [1, 0];
  const TLs: [number, number] = [0, 0];
  const TRs: [number, number] = [1, 0];
  const BRs: [number, number] = [1, 1];
  const BLs: [number, number] = [0, 1];
  const lag = p * p;
  const TL: [number, number] = [lp(TLs[0], A[0], p), lp(TLs[1], A[1], p)];
  const TR: [number, number] = [lp(TRs[0], A[0], p), lp(TRs[1], A[1], p)];
  const BR: [number, number] = [lp(BRs[0], A[0], p), lp(BRs[1], A[1], p)];
  const BL: [number, number] = [lp(BLs[0], A[0], lag), lp(BLs[1], A[1], lag)];
  const c1: [number, number] = [lp(lp(BLs[0], TLs[0], 0.34), A[0], p * 0.9), lp(lp(BLs[1], TLs[1], 0.34), A[1], p * 0.9)];
  const c2: [number, number] = [lp(lp(BLs[0], TLs[0], 0.66), A[0], p * 0.9), lp(lp(BLs[1], TLs[1], 0.66), A[1], p * 0.9)];
  return `M ${TL[0]} ${TL[1]} L ${TR[0]} ${TR[1]} L ${BR[0]} ${BR[1]} L ${BL[0]} ${BL[1]} C ${c1[0]} ${c1[1]}, ${c2[0]} ${c2[1]}, ${TL[0]} ${TL[1]} Z`;
}

interface Props {
  /** Desktop: inline column. Phone: overlay drawer. */
  expanded: boolean;
  onToggle: () => void;
  onUnread?: (value: boolean) => void;
  onAsk?: () => void;
}

/** Right sidebar of the chat workbench: live signal board (M4/M5) + M15. */
export default function LiveMarketPanel({ expanded, onToggle, onUnread, onAsk }: Props) {
  const { threadId, messages, handleSend, loading } = useChat();
  const { message } = App.useApp();
  const { user } = useAuth();
  const pref = "zhigu_watch_" + user?.id + "_";
  const panelRef = useRef<HTMLDivElement | null>(null);
  const lidRef = useRef<SVGPathElement | null>(null);
  const isMobile = useIsMobile();
  const [items, setItems] = useState<WatchlistItem[]>([]);
  const [watchRows, setWatches] = useState<ThreadWatch[]>([]);
  const watches = watchRows.filter(w => w.thread_id === threadId);
  const [reload, setReload] = useState(0);
  const [itemsFailed, setItemsFailed] = useState(false);
  const [watchesFailed, setWatchesFailed] = useState(false);
  const [addCode, setAddCode] = useState("");
  const [market, setMarket] = useState("");
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [auto, setAuto] = useState(() => localStorage.getItem(pref + "auto") !== "off");
  const [intervalSec, setIntervalSec] = useState(() => Number(localStorage.getItem(pref + "interval")) || 15);
  const [deep, setDeep] = useState(() => {
    const value = localStorage.getItem(pref + "deep");
    return value == null ? undefined : value === "on";
  });
  const [expandedAdvice, setExpandedAdvice] = useState("");
  const [, setTick] = useState(0);
  const diffRequest = useRef(0);
  const [diffCode, setDiffCode] = useState("");
  const [diffLoading, setDiffLoading] = useState(false);
  const [diff, setDiff] = useState<any>(null);

  const watchCodes = new Set(watches.map(quoteKey));
  const symbols = [...watches, ...items.filter(i => !watchCodes.has(quoteKey(i)))];
  const { quotes: liveQuotes, notice } = useQuoteStream(symbols, intervalSec, expanded && auto);
  const { signals, advice: liveAdvice, status, clearAdvice } = useSignalStream(
    expanded ? symbols.map(quoteKey) : [...watchCodes], intervalSec, auto && (expanded || !!onUnread), threadId, deep,
  );
  const lastAdvice = useRef(0);
  useEffect(() => {
    lastAdvice.current = 0;
    onUnread?.(false);
  }, [threadId, onUnread]);
  useEffect(() => {
    for (const advice of Object.values(liveAdvice)) {
      if (advice.thread_id !== threadId || advice.ts <= lastAdvice.current) continue;
      lastAdvice.current = advice.ts;
      if (!expanded) onUnread?.(true);
    }
  }, [liveAdvice, threadId, expanded, onUnread]);

  useEffect(() => {
    if (!expanded) return;
    const t = setInterval(() => setTick((n) => n + 1), 30000);
    return () => clearInterval(t);
  }, [expanded]);

  useEffect(() => {
    const pathEl = lidRef.current;
    const panel = panelRef.current;
    if (!pathEl || !panel) return;
    // Phone: the panel is an overlay drawer — it slides in/out via CSS transform
    if (isMobile) {
      pathEl.setAttribute("d", morphPath(0));
      panel.style.filter = "";
      return;
    }
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      pathEl.setAttribute("d", morphPath(expanded ? 0 : 1));
      panel.style.filter = "";
      return;
    }
    const dur = 620;
    const start = performance.now();
    let raf = 0;
    const step = (now: number) => {
      const t = Math.min((now - start) / dur, 1);
      // Both directions ease out on "how far the fold has travelled" (see ThreadSidebar)
      const p = expanded ? 1 - easeOutCubic(t) : easeOutCubic(t);
      pathEl.setAttribute("d", morphPath(p));
      panel.style.filter = `blur(${Math.round(p * 10)}px)`;
      if (t < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [expanded, isMobile]);

  useEffect(() => {
    let request = 0;
    const loadItems = async () => {
      const id = ++request;
      try {
        const data: WatchlistItem[] = await getWatchlist();
        if (request !== id) return;
        setItems(data.filter(item => item.market === "sh" || item.market === "sz"));
        setItemsFailed(false);
      } catch {
        if (request === id) setItemsFailed(true);
      }
    };
    loadItems();
    const unsubscribe = subscribeWatchlist(loadItems);
    return () => { request++; unsubscribe(); };
  }, [reload]);

  useEffect(() => {
    setWatches([]);
    setExpandedAdvice("");
    setAddCode("");
    setMarket("");
    setWatchesFailed(false);
    setDiffCode("");
    diffRequest.current++;
  }, [threadId]);

  useEffect(() => {
    if (!threadId || loading) return;
    let current = true;
    getThreadWatches(threadId).then(data => {
      if (!current) return;
      setWatches(data);
      setWatchesFailed(false);
    }).catch(() => { if (current) setWatchesFailed(true); });
    return () => { current = false; };
  }, [threadId, messages.length, loading, expanded, reload]);

  const updateWatch = async (action: "add" | "remove" | "refresh", target: { code: string; market: string; name: string }) => {
    if (!threadId) return;
    const key = threadId + ":" + quoteKey(target);
    if (busy[key]) return;
    const { code, market, name } = target;
    if (!/^\d{6}$/.test(code)) return message.warning("请输入 6 位股票代码");
    setBusy(prev => ({ ...prev, [key]: true }));
    try {
      const result = action === "add" ? await addThreadWatch(threadId, code, market, name)
        : action === "remove" ? await removeThreadWatch(threadId, code, market)
        : await refreshThreadWatch(threadId, code, market);
      if (result?.error) return message.error(result.error);
      if (action === "remove") clearAdvice(quoteKey(target));
      if (action === "add" && !name) {
        setAddCode("");
        setMarket("");
      }
      setReload(value => value + 1);
    } catch (error) {
      message.error(error instanceof Error ? error.message : "盯盘操作失败，请重试");
    } finally {
      setBusy(prev => ({ ...prev, [key]: false }));
    }
  };

  const addManual = () => updateWatch("add", { code: addCode, market: market || marketOfCode(addCode), name: "" });

  const openDiff = async (item: WatchlistItem) => {
    const id = ++diffRequest.current;
    setDiffCode(item.market.toUpperCase() + " · " + item.code);
    setDiff(null);
    setDiffLoading(true);
    try {
      const result = await getConclusionDiff(item.code, item.market);
      if (id === diffRequest.current) setDiff(result);
    } catch {
      if (id !== diffRequest.current) return;
      setDiffCode("");
      message.error("结论加载失败，请重试");
    } finally {
      if (id === diffRequest.current) setDiffLoading(false);
    }
  };

  const renderStock = (item: WatchlistItem, watch?: ThreadWatch) => {
    const key = quoteKey(item);
    const quote = liveQuotes[key];
    const advice = watch && resolveAdvice(item.code, watch, liveAdvice[key]);
    const signal = signals[key];
    const name = item.name || quote?.name || signal?.name || item.code;
    const label = item.market.toUpperCase() + " · " + item.code;
    const pct = quote?.change_pct;
    // 手动重算可能早于下一轮因子推送。
    const latest = advice && advice.ts >= (signal?.ts ?? 0) ? advice : signal;
    const score = latest?.score ?? (watch?.last_rating ? watch.last_score : undefined);
    const confidence = latest?.confidence ?? watch?.last_confidence;
    const rating = latest && "new_rating" in latest ? latest.new_rating : latest?.rating;
    const open = expandedAdvice === key;
    const pending = busy[threadId + ":" + key];
    return <article className="live-stock" key={key}>
      <div className="live-line">
        <div className="live-name">
          <strong title={name}>{name}</strong>
          <span>{label}</span>
        </div>
        <div className="live-price">
          <strong>{(quote?.price ?? watch?.last_price)?.toFixed(2) ?? "—"}</strong>
          <span className={pct ? (pct > 0 ? "live-rise" : "live-fall") : ""}>
            {!quote && watch?.last_price != null ? "上次记录" :
              pct == null ? "—" : (pct > 0 ? "+" : "") + pct.toFixed(2) + "%"}
          </span>
        </div>
      </div>
      <div className="live-signal">
        {score != null ? <>
          {!signal && <span>上次研判</span>}
          <Tooltip title={latest === signal ? signal?.summary : undefined}>{ratingTag(rating || watch?.last_rating)}</Tooltip>
          <span>得分 {score.toFixed(2)}</span>
          {confidence != null && <span>置信度 {Math.round(confidence * 100)}%</span>}
        </> : <span>{status === "connecting" ? "正在获取信号" : "暂无策略信号"}</span>}
      </div>
      {advice && <div className="live-advice">
        <div className="live-line">
          <span>{advice.source === "agent" ? "深度研判" : triggerLabel(advice.trigger) || "盯盘"}</span>
          <span>{relTime(advice.ts)}</span>
        </div>
        <p className={open ? "" : "live-short"}>{plainText(advice.content)}</p>
        {(advice.content.length > 30 || advice.content.includes("\n")) &&
          <Button type="link" size="small" aria-expanded={open} onClick={() => setExpandedAdvice(open ? "" : key)}>
            {open ? "收起" : "展开全文"}
          </Button>}
      </div>}
      <div className="live-actions">
        <Tooltip title="发送到对话，调用 AI 分析">
          <Button type="text" size="small" disabled={loading} onClick={() => {
            onAsk?.();
            handleSend(`深入分析一下 ${name}（${label}）`);
          }} icon={<RobotOutlined />}>分析</Button>
        </Tooltip>
        <Button type="text" size="small" onClick={() => openDiff(item)} title="结论版本对比" icon={<HistoryOutlined />}>对比</Button>
        {watch ? <>
          <Button type="text" size="small" loading={pending} icon={<ReloadOutlined />} title="立即重算建议"
            onClick={() => updateWatch("refresh", item)}>重算</Button>
          <Popconfirm title={"取消盯盘「" + name + " " + label + "」？"} onConfirm={() => updateWatch("remove", item)}>
            <Button type="text" size="small" disabled={pending} icon={<DeleteOutlined />} aria-label={"取消盯盘 " + label} title="取消盯盘" />
          </Popconfirm>
        </> : threadId && (watchCodes.has(key) ? <span>已盯盘</span> :
          <Button type="link" size="small" loading={pending} icon={<PlusOutlined />} onClick={() => updateWatch("add", item)}>盯盘</Button>)}
      </div>
    </article>;
  };

  return (
    <div style={isMobile
      ? { display: "contents" }
      : { display: "flex", flexShrink: 0, borderLeft: "1px solid var(--border-color)" }}>
      <svg width="0" height="0" style={{ position: "absolute" }} aria-hidden="true">
        <defs>
          <clipPath id="liveLiquidClip" clipPathUnits="objectBoundingBox">
            <path
              id="liveLiquidPath"
              ref={lidRef}
              d="M 0 0 L 1 0 L 1 1 L 0 1 L 0 0 Z"
            />
          </clipPath>
        </defs>
      </svg>
      <div
        ref={panelRef}
        className="glass-panel live-panel"
        style={isMobile
          ? {
              position: "absolute", top: 0, bottom: 0, right: 0, zIndex: 21,
              width: "min(85vw, 340px)",
              transform: expanded ? "translateX(0)" : "translateX(100%)",
              display: "flex", flexDirection: "column", overflow: "hidden",
              boxShadow: expanded ? "0 0 24px rgba(0, 0, 0, 0.35)" : "none",
            }
          : {
              width: expanded ? 300 : 0, flexShrink: 0,
              display: "flex", flexDirection: "column", overflow: "hidden",
              clipPath: "url(#liveLiquidClip)",
            }}
      >
      {/* Inner surface keeps a fixed width and stays pinned to the right edge, so the
          content is unveiled right-to-left instead of reflowing/sliding */}
      <div style={isMobile
        ? { width: "100%", flex: 1, display: "flex", flexDirection: "column", overflow: "hidden" }
        : {
            width: 300, minWidth: 300, flex: 1, alignSelf: "flex-end",
            display: "flex", flexDirection: "column", overflow: "hidden",
          }}>
      <div className="live-board">
        <header className="live-line">
          <h2><StockOutlined /> 智能盯盘</h2>
          <div>
            <Button type="text" icon={<ReloadOutlined />} onClick={() => setReload(v => v + 1)}
              title="重新拉取盯盘与自选" aria-label="重新拉取盯盘与自选" />
            <Button type="text" icon={<CloseOutlined />} onClick={onToggle} title="收起盯盘" aria-label="收起盯盘" />
          </div>
        </header>
        <div className="live-preferences">
          <div className="live-line">
            <span><EyeOutlined /> 自动刷新</span>
            <Select size="small" aria-label="行情刷新间隔" disabled={!auto} value={intervalSec}
              options={[5, 10, 15, 30].map(s => ({ value: s, label: s + " 秒" }))}
              onChange={v => { setIntervalSec(v); localStorage.setItem(pref + "interval", String(v)); }} />
            <Switch size="small" aria-label="自动刷新" checked={auto}
              onChange={v => { setAuto(v); localStorage.setItem(pref + "auto", v ? "on" : "off"); }} />
          </div>
          <div className="live-line">
            <span>异动时深度研判</span>
            <Switch size="small" aria-label="异动时深度研判" checked={auto && !!deep} disabled={!auto}
              onChange={v => { setDeep(v); localStorage.setItem(pref + "deep", v ? "on" : "off"); }} />
          </div>
          <small role="status">
            {!auto ? "刷新已暂停" : [notice, streamLabel[status]].filter(Boolean).join(" · ")} · {auto && deep ? "在线时可能消耗 AI 额度" : "深度研判会消耗 AI 额度"}
          </small>
        </div>
        <section>
          <h3>当前对话 <span>{watches.length}</span></h3>
          {threadId && <div className="live-add">
            <Select aria-label="交易所" value={market || marketOfCode(addCode)} onChange={setMarket}
              options={[{ value: "sh", label: "沪" }, { value: "sz", label: "深" }]} />
            <Input placeholder="6 位股票代码" inputMode="numeric" maxLength={6} value={addCode}
              onChange={e => setAddCode(e.target.value.trim())} onPressEnter={addManual} />
            <Button icon={<PlusOutlined />} onClick={addManual} title="添加盯盘" aria-label="添加盯盘" />
          </div>}
          {watchesFailed ? <p role="status">盯盘加载失败，请刷新重试。</p> : !watches.length &&
            <p>{threadId ? "输入股票代码，或从下方自选股加入盯盘。" : "先在 AI 助手中开启对话，再添加盯盘。"}</p>}
          {watches.map(watch => renderStock(watch, watch))}
        </section>
        <section>
          <h3>沪深自选 <span>{items.length}</span></h3>
          {itemsFailed ? <p role="status">自选加载失败，请刷新重试。</p> : !items.length &&
            <p>暂无沪深自选，可在行情页搜索添加。</p>}
          {items.map(item => renderStock(item))}
        </section>
      </div>
      </div>
      </div>
      <div className={(isMobile ? "live-toggle-btn" : "live-toggle") + (expanded ? " hide" : "")}>
        <Button type="text" size="small" icon={<LeftOutlined />} onClick={onToggle} title="展开实时行情/信号" />
      </div>

      {/* Conclusion version diff (L3: traceable view changes) */}
      <Modal
        open={!!diffCode}
        onCancel={() => { diffRequest.current++; setDiffCode(""); setDiff(null); }}
        footer={null}
        width={560}
        title={`结论版本 · ${diffCode}`}
      >
        {diffLoading ? (
          <div style={{ padding: 24, textAlign: "center", color: "var(--text-muted)" }}>加载中…</div>
        ) : !diff || !diff.found ? (
          <Empty description="该标的暂无结论记录" style={{ padding: 24 }} />
        ) : !diff.has_previous ? (
          <div style={{ padding: 8, fontSize: 14, color: "var(--text-muted)" }}>
            只有一条结论，尚无对比基线。
            <div style={{ marginTop: 8, color: "var(--text-primary)" }}>
              {diff.curr?.rating}（{Number(diff.curr?.score ?? 0).toFixed(2)}）
              {diff.curr?.created_at ? ` · ${diff.curr.created_at}` : ""}
            </div>
          </div>
        ) : (
          <div style={{ fontSize: 14 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
              {ratingTag(diff.prev?.rating)}
              <span style={{ color: "var(--text-muted)" }}>→</span>
              {ratingTag(diff.curr?.rating)}
              {diff.rating_changed && <Tag color="orange" style={{ margin: 0 }}>评级已变</Tag>}
            </div>
            <div style={{ color: "var(--text-secondary)", lineHeight: "20px" }}>
              得分 {Number(diff.prev?.score ?? 0).toFixed(2)} → <b>{Number(diff.curr?.score ?? 0).toFixed(2)}</b>
              （{diff.score_delta >= 0 ? "+" : ""}{diff.score_delta}）
              <span style={{ margin: "0 6px", color: "var(--text-muted)" }}>·</span>
              置信度 {Number(diff.prev?.confidence ?? 0).toFixed(2)} →{" "}
              <b>{Number(diff.curr?.confidence ?? 0).toFixed(2)}</b>
            </div>
            {Array.isArray(diff.flipped_components) && diff.flipped_components.length > 0 && (
              <div style={{ marginTop: 10 }}>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>翻转因子</div>
                {diff.flipped_components.map((c: any) => (
                  <div key={c.name} style={{ color: "var(--text-secondary)", lineHeight: "18px" }}>
                    <b>{c.name}</b> {Number(c.from).toFixed(2)} → {Number(c.to).toFixed(2)}
                    {c.detail ? <span style={{ color: "var(--text-muted)" }}>（{c.detail}）</span> : null}
                  </div>
                ))}
              </div>
            )}
            <div style={{ marginTop: 10 }}>
              <div style={{ fontWeight: 600, marginBottom: 4 }}>本次结论</div>
              <div style={{ color: "var(--text-secondary)", lineHeight: "1.7", whiteSpace: "pre-wrap" }}>
                {diff.curr?.summary || diff.curr?.reason}
              </div>
            </div>
            <div style={{ marginTop: 10 }}>
              <div style={{ fontWeight: 600, marginBottom: 4 }}>上次结论</div>
              <div style={{ color: "var(--text-muted)", lineHeight: "1.7", whiteSpace: "pre-wrap" }}>
                {diff.prev?.summary || diff.prev?.reason}
              </div>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
