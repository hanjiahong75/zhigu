import { useState, useEffect } from "react";
import { App, Empty, Popconfirm, Skeleton } from "antd";
import { ArrowDownOutlined, ArrowUpOutlined, DeleteOutlined, DownOutlined, RightOutlined } from "@ant-design/icons";
import { getWatchlist, getWatchlistQuotes, INDEX_CODES, quoteKey, removeFromWatchlist, subscribeWatchlist } from "../api/client";
import { useQuoteStream } from "../api/useQuoteStream";
import { streamLabel, useSignalStream, type LiveSignal } from "../api/useSignalStream";
import type { WatchlistItem, StockQuote } from "../types";
import "./watchlist.css";

const fields = { added: "添加时间", price: "最新价", change_pct: "涨跌幅", score: "策略得分" };
type SortKey = keyof typeof fields;
const quoteTime = (q?: StockQuote) => Date.parse(q?.as_of || "") || 0;
const isStock = (item: WatchlistItem) => item.market !== "fund";
const timeFormat = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
});

interface Props {
  onSelectStock?: (code: string, name: string, market: string) => void;
  alertThreshold?: number;
  includeIndex?: boolean;
}

function signalDetails(signal: LiveSignal) {
  return <div className="watch-insight">
    <div className="watch-insight-head">
      <strong>策略信号 · {signal.rating}</strong>
      <span>置信度 {Math.round(signal.confidence * 100)}%</span>
      {signal.ts && <span>计算于 {timeFormat.format(signal.ts * 1000)}</span>}
    </div>
    {signal.components?.length ? signal.components.map(factor =>
      <div className="watch-factor" key={factor.name}>
        <strong>{factor.name}</strong>
        <span className={factor.score > 0 ? "watch-rise" : factor.score < 0 ? "watch-fall" : ""}>
          {factor.score > 0 && "+"}{factor.score.toFixed(2)}
        </span>
        <span>{factor.detail}</span>
      </div>) : <span>{signal.summary || "暂无分项数据"}</span>}
  </div>;
}

export default function WatchlistPage({ onSelectStock, alertThreshold = 3, includeIndex = false }: Props) {
  const { message } = App.useApp();
  const [items, setItems] = useState<WatchlistItem[]>([]);
  const [quotes, setQuotes] = useState<StockQuote[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState("");
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "added", desc: true });
  const stocks = items.filter(isStock);
  const liveQuotes = useQuoteStream(stocks, 10, stocks.length > 0);
  const { signals, status } = useSignalStream(stocks.map(quoteKey), 30);

  useEffect(() => {
    let request = 0;
    const load = async () => {
      const id = ++request;
      try {
        const data: WatchlistItem[] = await getWatchlist();
        if (id !== request) return;
        if (!Array.isArray(data)) throw new Error();
        setItems(data);
        const stocks = data.filter(isStock);
        const snapshot = stocks.length ? await getWatchlistQuotes(stocks) : [];
        if (id !== request) return;
        if (!Array.isArray(snapshot) || (stocks.length && !snapshot.length)) throw new Error();
        setQuotes(snapshot);
        setFailed(false);
      } catch {
        if (id === request) setFailed(true);
      } finally {
        if (id === request) setLoading(false);
      }
    };
    load();
    const unsubscribe = subscribeWatchlist(load);
    const timer = setInterval(load, 30000);
    return () => { request++; unsubscribe(); clearInterval(timer); };
  }, []);

  const handleRemove = async (item: WatchlistItem) => {
    try {
      await removeFromWatchlist(item.code, item.market);
      if (expanded === quoteKey(item)) setExpanded("");
      message.success("已移除");
    } catch { message.error("移除失败"); }
  };

  const snapshots = new Map(quotes.map(q => [q.market + ":" + q.code, q]));
  const rows = items.map((item, index) => {
    const key = quoteKey(item);
    const live = liveQuotes[key];
    const snapshot = snapshots.get(key);
    const quote = live && quoteTime(live) >= quoteTime(snapshot) ? live : snapshot;
    const signal = signals[key];
    const isIndex = INDEX_CODES.has(key) || item.code.includes(".");
    const alert = (includeIndex || !isIndex) && Math.abs(quote?.change_pct ?? 0) >= alertThreshold;
    return { key, item, quote, alert, signal, score: signal?.score, added: -index, price: quote?.price, change_pct: quote?.change_pct };
  }).sort((a, b) => {
    const x = a[sort.key], y = b[sort.key];
    if (x == null || y == null) return Number(x == null) - Number(y == null);
    return sort.desc ? y - x : x - y;
  });

  const rising = rows.filter(row => (row.change_pct ?? 0) > 0).length;
  const falling = rows.filter(row => (row.change_pct ?? 0) < 0).length;
  if (loading && !items.length) return <div className="watch-page"><Skeleton active /></div>;
  return <div className="watch-page">
    {failed && <p role="status">刷新失败，行情可能过期，请以报价时间为准。稍后自动重试。</p>}
    {!rows.length && !failed && <Empty description="在上方搜索股票，点击 ＋ 加入自选。" />}
    {!!rows.length && <>
      <div className="watch-overview">
        <strong>{rows.length} 只自选</strong>
        {stocks.length > 0 && <>
          <span className="watch-rise">{rising} 上涨</span>
          <span className="watch-fall">{falling} 下跌</span>
          <span className="watch-state" data-status={status} role="status">{streamLabel[status]}</span>
        </>}
      </div>
      <div className="watch-grid watch-heading">
        {(Object.keys(fields) as SortKey[]).map(key =>
          <button type="button" key={key} aria-pressed={sort.key === key}
            onClick={() => setSort({ key, desc: sort.key !== key || !sort.desc })}>
            {fields[key]}{sort.key === key && (sort.desc ? <ArrowDownOutlined /> : <ArrowUpOutlined />)}
          </button>)}
        <span className="watch-time">报价时间</span>
      </div>
      {rows.map(({ key, item, quote, alert, signal, price, change_pct: pct }) => {
        const time = quoteTime(quote);
        const open = expanded === key;
        const label = (isStock(item) ? item.market.toUpperCase() : "基金") + " · " + item.code;
        const openDetail = () => onSelectStock?.(item.code, item.name, item.market);
        return <div key={key} className="watch-row">
          <div className="watch-grid">
            <button className="watch-main" type="button" title={"查看" + item.name + "行情"}
              onClick={openDetail}>
              <span className="watch-name">
                <strong>{item.name || item.code}<RightOutlined /></strong>
                <small>{label}{alert && <em>异动</em>}</small>
              </span>
              <span>{price?.toFixed(2) ?? "—"}</span>
              <span className={pct ? (pct > 0 ? "watch-rise" : "watch-fall") : ""}>
                {pct == null ? "—" : (pct > 0 ? "+" : "") + pct.toFixed(2) + "%"}
              </span>
            </button>
            {!isStock(item) ? <button className="watch-signal" type="button" onClick={openDetail}>查看净值</button>
            : signal ? <button className="watch-signal" type="button" aria-expanded={open}
              title={(open ? "收起" : "查看") + item.name + "策略因子"} onClick={() => setExpanded(open ? "" : key)}>
              <span>{signal.rating}</span> {signal.score.toFixed(2)} <DownOutlined />
            </button> : <span className="watch-pending">{status === "connecting" ? "连接中" : "暂无信号"}</span>}
            <time className="watch-time" dateTime={quote?.as_of || undefined}>{time ? timeFormat.format(time) : "—"}</time>
            <Popconfirm title={"移除自选「" + item.name + " " + label + "」？"} onConfirm={() => handleRemove(item)}>
              <button type="button" aria-label={"移除" + item.name + " " + label} className="watch-remove"><DeleteOutlined /></button>
            </Popconfirm>
          </div>
          {open && signal && signalDetails(signal)}
        </div>;
      })}
    </>}
  </div>;
}
