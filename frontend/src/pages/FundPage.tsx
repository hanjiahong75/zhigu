import { useSearchParams } from "react-router-dom";
import { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { Modal, Typography, Spin, Skeleton, Empty, message, Segmented, Button } from "antd";
import { SearchOutlined, FundOutlined, PlusOutlined, CheckOutlined, ArrowUpOutlined, ArrowDownOutlined, ReloadOutlined } from "@ant-design/icons";
import { createChart, ColorType } from "lightweight-charts";
import { searchFunds, getFundNav, getFundRecommendations, getFundHoldings, addToWatchlist, getWatchlist, removeFromWatchlist } from "../api/client";
import { useTheme } from "../api/ThemeContext";

const { Text } = Typography;

const CATEGORIES = [
  { key: "hot", label: "热门榜单", icon: "🔥" },
  { key: "bond", label: "债券基金", icon: "📊" },
  { key: "index", label: "指数基金", icon: "📈" },
  { key: "qdii", label: "海外基金", icon: "🌍" },
  { key: "commodity", label: "黄金石油", icon: "🛢️" },
] as const;

const PERIODS = [
  { key: "近1月", days: 22, label: "1月" },
  { key: "近3月", days: 66, label: "3月" },
  { key: "近6月", days: 132, label: "6月" },
  { key: "近1年", days: 252, label: "1年" },
  { key: "近2年", days: 504, label: "2年" },
  { key: "近5年", days: 1260, label: "5年" },
  { key: "成立以来", days: -1, label: "全部" },
];

interface FundSearchItem {
  code: string; name: string; pinyin: string; pinyin_short: string; fund_type: string;
}
interface FundCard {
  code: string; name: string; nav: number | null; daily_return: number | null;
  return_1m: number | null; return_1y: number | null;
  return_3m?: number | null; return_6m?: number | null; return_ytd?: number | null;
  fee?: string | null;
}
interface FundDetail {
  code: string; name: string; fund_type: string; company: string; setup_date: string;
  manager: string; nav: number; daily_return: number | null; nav_date: string;
  period_returns: Record<string, number | null>;
  nav_history: Array<{ date: string; nav: number; daily_return: number | null }>;
}

/** One leaderboard column. `priority` drives progressive column dropping on narrow panes. */
interface FundColumn {
  key: string;
  label: string;
  width: string;
  align: "left" | "right";
  sortable?: boolean;
  priority: 1 | 2 | 3;
  heat?: boolean;
}

const FUND_COLUMNS: FundColumn[] = [
  { key: "rank", label: "#", width: "44px", align: "left", priority: 1 },
  { key: "name", label: "基金名称", width: "minmax(190px, 1fr)", align: "left", priority: 1 },
  { key: "nav", label: "单位净值", width: "92px", align: "right", sortable: true, priority: 1 },
  { key: "daily_return", label: "日涨跌", width: "84px", align: "right", sortable: true, priority: 1, heat: true },
  { key: "return_1m", label: "近1月", width: "80px", align: "right", sortable: true, priority: 1, heat: true },
  { key: "return_3m", label: "近3月", width: "80px", align: "right", sortable: true, priority: 2, heat: true },
  { key: "return_6m", label: "近6月", width: "80px", align: "right", sortable: true, priority: 3, heat: true },
  { key: "return_ytd", label: "今年来", width: "80px", align: "right", sortable: true, priority: 2, heat: true },
  { key: "return_1y", label: "近1年", width: "86px", align: "right", sortable: true, priority: 1, heat: true },
  { key: "fee", label: "手续费", width: "72px", align: "right", sortable: true, priority: 3 },
];

const SORT_KEYS = new Set(FUND_COLUMNS.filter((c) => c.sortable).map((c) => c.key));

function toNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Sort helper. Nulls sink to the bottom in BOTH directions so ranks stay meaningful. */
function sortFunds(funds: FundCard[], key: string, dir: "asc" | "desc"): FundCard[] {
  const valueOf = (f: FundCard): number | null => {
    if (key === "fee") {
      const n = parseFloat(String(f.fee ?? "").replace("%", ""));
      return Number.isFinite(n) ? n : null;
    }
    return toNumber((f as unknown as Record<string, unknown>)[key]);
  };
  return [...funds].sort((a, b) => {
    const va = valueOf(a);
    const vb = valueOf(b);
    if (va === null && vb === null) return a.code.localeCompare(b.code);
    if (va === null) return 1;
    if (vb === null) return -1;
    if (va === vb) return a.code.localeCompare(b.code);
    return dir === "asc" ? va - vb : vb - va;
  });
}

/** Heat overlay: magnitude normalised against the column max, drawn over the row bg. */
function heatStyle(v: number | null, max: number): React.CSSProperties {
  if (v === null || !max) return {};
  const alpha = 0.05 + 0.2 * Math.min(Math.abs(v) / max, 1);
  if (v > 0) return { background: `rgba(239,68,68,${alpha.toFixed(3)})` };
  if (v < 0) return { background: `rgba(34,197,94,${alpha.toFixed(3)})` };
  return {};
}

/** Measures the pane width so the column set matches the real space.
 *  Uses a CALLBACK ref: the table only mounts after the data loads, so a plain
 *  useEffect([]) would run while the node is still null and never observe it. */
function useElementWidth<T extends HTMLElement>() {
  const [width, setWidth] = useState(0);
  const observerRef = useRef<ResizeObserver | null>(null);
  const measureRef = useCallback((node: T | null) => {
    observerRef.current?.disconnect();
    observerRef.current = null;
    if (!node) return;
    setWidth(node.clientWidth);
    const ro = new ResizeObserver((entries) => {
      for (const e of entries) setWidth(e.contentRect.width);
    });
    ro.observe(node);
    observerRef.current = ro;
  }, []);
  useEffect(() => () => observerRef.current?.disconnect(), []);
  return [measureRef, width] as const;
}

export default function FundPage() {
  const { isDark } = useTheme();
  const [keyword, setKeyword] = useState("");
  const [results, setResults] = useState<FundSearchItem[]>([]);
  const [searching, setSearching] = useState(false);
  const [recommendations, setRecommendations] = useState<Record<string, FundCard[]>>({});
  const [recLoading, setRecLoading] = useState(true);
  const [activeCategory, setActiveCategory] = useState<string>("hot");
  const [sortKey, setSortKey] = useState("return_1y");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [detail, setDetail] = useState<FundDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [chartPeriod, setChartPeriod] = useState("近1年");
  const [inWatchlist, setInWatchlist] = useState(false);
  const [holdings, setHoldings] = useState<{ quarter: string; stocks: Array<{ code: string; name: string; pct: number }>; industries: Array<{ name: string; pct: number }> } | null>(null);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const chartRef = useRef<HTMLDivElement>(null);
  const chartInstance = useRef<ReturnType<typeof createChart> | undefined>(undefined);
  const [tableWrapRef, tableWidth] = useElementWidth<HTMLDivElement>();

  const bgColor = isDark ? "#1a1a1a" : "#f5f5f5";
  const textColor = isDark ? "#ccc" : "#333";
  const gridColor = isDark ? "#2a2a2a" : "#e0e0e0";

  const loadRecommendations = useCallback(() => {
    setRecLoading(true);
    getFundRecommendations()
      .then(setRecommendations)
      .catch(() => {})
      .finally(() => setRecLoading(false));
  }, []);

  useEffect(() => { loadRecommendations(); }, [loadRecommendations]);

  // Search
  const doSearch = useCallback((kw: string) => {
    if (!kw.trim()) { setResults([]); return; }
    setSearching(true);
    searchFunds(kw).then(setResults).catch(() => setResults([])).finally(() => setSearching(false));
  }, []);

  const handleInput = (val: string) => {
    setKeyword(val);
    if (searchTimer.current) clearTimeout(searchTimer.current);
    searchTimer.current = setTimeout(() => doSearch(val), 300);
  };

  // Detail modal
  const openDetail = async (fund: { code: string }) => {
    setDetailLoading(true);
    setModalOpen(true);
    try {
      const data = await getFundNav(fund.code);
      setDetail(data);
      getFundHoldings(fund.code).then(setHoldings).catch(() => setHoldings(null));
      const wl = await getWatchlist().catch(() => []);
      setInWatchlist(Array.isArray(wl) ? wl.some((i: any) => i.code === fund.code && i.market === "fund") : false);
    } catch {
      setDetail(null);
    }
    setDetailLoading(false);
  };

  const [params] = useSearchParams();
  const fundCode = params.get("code");
  useEffect(() => {
    if (fundCode) openDetail({ code: fundCode });
  }, [fundCode]);

  const toggleWatchlist = async () => {
    if (!detail) return;
    try {
      if (inWatchlist) {
        await removeFromWatchlist(detail.code, "fund");
        setInWatchlist(false);
        message.success("已取消自选");
      } else {
        await addToWatchlist(detail.code, detail.name, "fund");
        setInWatchlist(true);
        message.success("已加自选");
      }
    } catch {
      message.error("操作失败");
    }
  };

  // ── Ranked leaderboard derivation ──
  const activeFunds = useMemo(() => recommendations[activeCategory] || [], [recommendations, activeCategory]);
  const sortedFunds = useMemo(() => sortFunds(activeFunds, sortKey, sortDir), [activeFunds, sortKey, sortDir]);
  const hasAnyData = useMemo(
    () => CATEGORIES.some((c) => (recommendations[c.key] || []).length > 0),
    [recommendations],
  );

  // The column set must match the grid template exactly, so both derive from one filter.
  // (Hiding cells with display:none would leave orphaned grid tracks and misalign columns.)
  // Thresholds are the measured table width the columns must fit into, with a small margin:
  // 10 cols need ~948px, 8 cols ~780px, 5 cols ~536px.
  const effWidth = tableWidth || 1200;
  const maxPriority = effWidth >= 960 ? 3 : effWidth >= 800 ? 2 : 1;
  const visibleColumns = useMemo(() => FUND_COLUMNS.filter((c) => c.priority <= maxPriority), [maxPriority]);
  const gridTemplate = useMemo(() => visibleColumns.map((c) => c.width).join(" "), [visibleColumns]);

  // If the active sort column gets dropped on a narrow pane, fall back to the default.
  useEffect(() => {
    if (!visibleColumns.some((c) => c.key === sortKey)) {
      setSortKey("return_1y");
      setSortDir("desc");
    }
  }, [visibleColumns, sortKey]);

  // If the selected category has no data, fall back to the first one that does.
  useEffect(() => {
    if (!recLoading && !activeFunds.length) {
      const first = CATEGORIES.find((c) => (recommendations[c.key] || []).length > 0);
      if (first && first.key !== activeCategory) setActiveCategory(first.key);
    }
  }, [recLoading, activeFunds, recommendations, activeCategory]);

  const heatMax = useMemo(() => {
    const out: Record<string, number> = {};
    for (const col of FUND_COLUMNS) {
      if (!col.heat) continue;
      let mx = 0;
      for (const f of sortedFunds) {
        const v = toNumber((f as unknown as Record<string, unknown>)[col.key]);
        if (v !== null) mx = Math.max(mx, Math.abs(v));
      }
      out[col.key] = mx;
    }
    return out;
  }, [sortedFunds]);

  /** Category context line: how many listed, plus average and leader on the default metric. */
  const summary = useMemo(() => {
    const vals = activeFunds.map((f) => toNumber(f.return_1y)).filter((v): v is number => v !== null);
    if (!vals.length) return null;
    const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
    const best = activeFunds.reduce<FundCard | null>((acc, f) => {
      const v = toNumber(f.return_1y);
      if (v === null) return acc;
      if (!acc || (toNumber(acc.return_1y) ?? -Infinity) < v) return f;
      return acc;
    }, null);
    return { count: activeFunds.length, avg, best };
  }, [activeFunds]);

  const handleSort = (key: string) => {
    if (!SORT_KEYS.has(key)) return;
    if (key === sortKey) setSortDir((d) => (d === "desc" ? "asc" : "desc"));
    else { setSortKey(key); setSortDir("desc"); }
  };

  // NAV chart
  useEffect(() => {
    if (!modalOpen || !chartRef.current || !detail?.nav_history?.length) return;
    const container = chartRef.current;
    const chart = createChart(container, {
      layout: { background: { type: ColorType.Solid, color: bgColor }, textColor },
      grid: { vertLines: { color: gridColor }, horzLines: { color: gridColor } },
      width: container.clientWidth, height: 320,
      timeScale: { timeVisible: true },
    });
    chartInstance.current = chart;

    let history = [...detail.nav_history];
    if (chartPeriod !== "成立以来") {
      const periodConf = PERIODS.find((p) => p.key === chartPeriod);
      if (periodConf && periodConf.days > 0) history = history.slice(-periodConf.days);
    }
    const data = history.filter((d) => d.nav != null).map((d) => ({ time: d.date, value: d.nav }));
    const lineSeries = chart.addLineSeries({ color: isDark ? "#4ea1f3" : "#2962FF", lineWidth: 2 });
    lineSeries.setData(data);
    chart.timeScale().fitContent();

    const ro = new ResizeObserver(() => { if (container.clientWidth > 0) chart.applyOptions({ width: container.clientWidth }); });
    ro.observe(container);
    return () => { ro.disconnect(); chart.remove(); };
  }, [modalOpen, detail, chartPeriod, isDark, bgColor, textColor, gridColor]);

  const formatPct = (v: number | null | undefined) => {
    if (v == null) return "-";
    return `${v > 0 ? "+" : ""}${v.toFixed(2)}%`;
  };

  const pctColor = (v: number | null | undefined) => {
    if (v == null) return "var(--text-secondary)";
    if (v > 0) return "#ef4444";
    if (v < 0) return "#22c55e";
    return "var(--text-secondary)";
  };

  const renderCell = (col: FundColumn, fund: FundCard, idx: number) => {
    const cls = `fund-cell${col.align === "right" ? " is-right" : ""}`;
    if (col.key === "rank") {
      return (
        <div key={col.key} className={cls}>
          <span className={`rank-badge${idx < 3 ? " is-top" : ""}`}>{idx + 1}</span>
        </div>
      );
    }
    if (col.key === "name") {
      return (
        <div key={col.key} className={cls}>
          <div className="fund-name" title={fund.name}>{fund.name}</div>
          <div className="fund-code">{fund.code}</div>
        </div>
      );
    }
    if (col.key === "fee") {
      return <div key={col.key} className={`${cls} num`}>{fund.fee ?? "-"}</div>;
    }
    if (col.key === "nav") {
      return <div key={col.key} className={`${cls} num`}>{fund.nav != null ? fund.nav.toFixed(4) : "-"}</div>;
    }
    const v = toNumber((fund as unknown as Record<string, unknown>)[col.key]);
    return (
      <div key={col.key} className={`${cls} num`} style={{ color: pctColor(v) }}>
        <span className="heat" style={heatStyle(v, heatMax[col.key] ?? 0)}>{formatPct(v)}</span>
      </div>
    );
  };

  const tabOptions = CATEGORIES.map((c) => ({
    label: `${c.icon} ${c.label}`,
    value: c.key,
    disabled: !(recommendations[c.key] || []).length,
  }));

  return (
    <div style={{ flex: 1, display: "flex", flexDirection: "column", overflow: "hidden" }}>
      {/* Search Bar */}
      <div style={{
        display: "flex", alignItems: "center", gap: 8,
        padding: "10px 16px", borderBottom: "1px solid var(--border-color)",
      }}>
        <SearchOutlined style={{ color: "var(--text-muted)", fontSize: 16 }} />
        <input
          type="text" placeholder="搜索基金代码、名称或拼音..."
          value={keyword}
          onChange={(e) => handleInput(e.target.value)}
          style={{ flex: 1, border: "none", outline: "none", fontSize: 14, background: "transparent", color: "var(--text-primary)" }}
        />
      </div>

      {/* Content: search results, or the ranked leaderboard */}
      <div style={{ flex: 1, overflow: "auto" }}>
        {keyword ? (
          <>
            {searching ? (
              <div style={{ padding: 24 }}><Skeleton active paragraph={{ rows: 6 }} /></div>
            ) : results.length === 0 ? (
              <Empty description="未找到相关基金" style={{ marginTop: 60 }} />
            ) : (
              <div className="fund-search-list">
                {results.map((fund) => (
                  <div key={fund.code} className="fund-search-row" onClick={() => openDetail(fund)}>
                    <FundOutlined className="fund-search-icon" />
                    <div className="fund-search-main">
                      <div className="fund-name" title={fund.name}>{fund.name}</div>
                      <div className="fund-code">{fund.code} · {fund.fund_type}</div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </>
        ) : recLoading ? (
          <div style={{ display: "flex", justifyContent: "center", padding: 60 }}><Spin size="large" /></div>
        ) : !hasAnyData ? (
          <Empty description="暂无基金榜单数据，请稍后重试" style={{ marginTop: 60 }}>
            <Button icon={<ReloadOutlined />} onClick={loadRecommendations}>重试</Button>
          </Empty>
        ) : (
          <div style={{ padding: "10px 16px 20px" }}>
            <div className="fund-tabs-bar">
              <Segmented value={activeCategory} onChange={(v) => setActiveCategory(String(v))} options={tabOptions} />
            </div>

            {summary && (
              <div className="fund-summary">
                上榜 <b>{summary.count}</b> 只
                <span className="fund-summary-sep">·</span>
                平均近1年 <b style={{ color: pctColor(summary.avg) }}>{formatPct(summary.avg)}</b>
                {summary.best && (
                  <>
                    <span className="fund-summary-sep">·</span>
                    领涨 <b>{summary.best.name}</b>{" "}
                    <b style={{ color: pctColor(summary.best.return_1y) }}>{formatPct(summary.best.return_1y)}</b>
                  </>
                )}
              </div>
            )}

            <div ref={tableWrapRef} className="fund-table" role="table">
              <div className="fund-rank-head" style={{ gridTemplateColumns: gridTemplate }} role="row">
                {visibleColumns.map((col) => {
                  const active = !!col.sortable && col.key === sortKey;
                  return (
                    <div
                      key={col.key}
                      role="columnheader"
                      className={`fund-cell${col.align === "right" ? " is-right" : ""}${col.sortable ? " sortable" : ""}${active ? " is-active" : ""}`}
                      onClick={col.sortable ? () => handleSort(col.key) : undefined}
                      title={col.sortable ? `按${col.label}排序` : undefined}
                    >
                      {col.label}
                      {col.sortable && <span className="sort-arrow">{active ? (sortDir === "asc" ? "▲" : "▼") : "↕"}</span>}
                    </div>
                  );
                })}
              </div>

              <div className="apple-stagger">
                {sortedFunds.map((fund, idx) => (
                  <div
                    key={fund.code}
                    role="row"
                    className="fund-rank-row"
                    style={{ gridTemplateColumns: gridTemplate }}
                    onClick={() => openDetail(fund)}
                  >
                    {visibleColumns.map((col) => renderCell(col, fund, idx))}
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Detail Modal */}
      <Modal open={modalOpen} onCancel={() => { setModalOpen(false); setDetail(null); setHoldings(null); }} footer={null} width={720} title={null} styles={{ body: { padding: 0 } }}>
        {detailLoading ? (
          <div style={{ display: "flex", justifyContent: "center", padding: 60 }}><Spin size="large" /></div>
        ) : detail ? (
          <div>
            <div style={{ padding: "16px 20px", borderBottom: "1px solid var(--border-color)" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                <div>
                  <Text strong style={{ fontSize: 18, color: "var(--text-primary)" }}>{detail.name}</Text>
                  <Text style={{ fontSize: 13, color: "var(--text-muted)", marginLeft: 8 }}>{detail.code}</Text>
                </div>
                <div onClick={toggleWatchlist} style={{ cursor: "pointer", color: inWatchlist ? "var(--text-muted)" : "var(--text-primary)" }}>
                  {inWatchlist ? <CheckOutlined /> : <PlusOutlined />}
                  <Text style={{ fontSize: 12, marginLeft: 4, color: "var(--text-secondary)" }}>{inWatchlist ? "已加自选" : "加自选"}</Text>
                </div>
              </div>
              <div style={{ display: "flex", alignItems: "baseline", gap: 10, marginTop: 8 }}>
                <Text style={{ fontSize: 24, fontWeight: 700, color: "var(--text-primary)" }}>{detail.nav?.toFixed(4)}</Text>
                <Text style={{ fontSize: 14, color: pctColor(detail.daily_return) }}>
                  {detail.daily_return != null && (detail.daily_return > 0 ? <ArrowUpOutlined /> : <ArrowDownOutlined />)} {formatPct(detail.daily_return)}
                </Text>
                <Text style={{ fontSize: 11, color: "var(--text-muted)" }}>单位净值 ({detail.nav_date})</Text>
              </div>
              <div style={{ display: "flex", gap: 16, marginTop: 6, flexWrap: "wrap" }}>
                <Text style={{ fontSize: 11, color: "var(--text-muted)" }}>{detail.fund_type}</Text>
                <Text style={{ fontSize: 11, color: "var(--text-muted)" }}>{detail.company}</Text>
                {detail.manager && <Text style={{ fontSize: 11, color: "var(--text-muted)" }}>基金经理: {detail.manager}</Text>}
                {detail.setup_date && <Text style={{ fontSize: 11, color: "var(--text-muted)" }}>成立: {detail.setup_date}</Text>}
              </div>
            </div>
            <div style={{ padding: "12px 20px" }}>
              <Text strong style={{ fontSize: 13, color: "var(--text-primary)" }}>业绩表现</Text>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 6, marginTop: 8 }}>
                {PERIODS.map((p) => {
                  const val = detail.period_returns?.[p.key];
                  return (
                    <div key={p.key} style={{ padding: "8px 10px", borderRadius: 6, background: "var(--bg-secondary)", textAlign: "center" }}>
                      <Text style={{ fontSize: 11, color: "var(--text-muted)" }}>{p.key}</Text>
                      <div style={{ fontSize: 15, fontWeight: 600, color: pctColor(val), marginTop: 2 }}>{formatPct(val)}</div>
                    </div>
                  );
                })}
              </div>
            </div>
            <div style={{ padding: "0 20px 12px" }}>
              <div style={{ display: "flex", gap: 6, marginBottom: 8, flexWrap: "wrap" }}>
                {PERIODS.map((p) => (
                  <div key={p.key} onClick={() => setChartPeriod(p.key)}
                    style={{
                      padding: "4px 10px", borderRadius: 4, cursor: "pointer", fontSize: 12,
                      background: chartPeriod === p.key ? "var(--bg-hover)" : "transparent",
                      color: chartPeriod === p.key ? "var(--text-primary)" : "var(--text-muted)",
                      fontWeight: chartPeriod === p.key ? 600 : 400,
                      border: `1px solid ${chartPeriod === p.key ? "var(--border-color)" : "transparent"}`,
                    }}
                  >{p.label}</div>
                ))}
              </div>
              <div ref={chartRef} style={{ width: "100%", borderRadius: 6, overflow: "hidden" }} />
            </div>
            {/* Holdings */}
            {holdings && (holdings.stocks.length > 0 || holdings.industries.length > 0) && (
              <div style={{ padding: "12px 20px 16px", borderTop: "1px solid var(--border-color)" }}>
                <Text strong style={{ fontSize: 13, color: "var(--text-primary)" }}>最新持仓分布</Text>
                {holdings.quarter && (
                  <Text style={{ fontSize: 11, color: "var(--text-muted)", marginLeft: 8 }}>{holdings.quarter}</Text>
                )}
                {holdings.stocks.length > 0 && (
                  <>
                    <Text style={{ fontSize: 11, color: "var(--text-secondary)", display: "block", marginTop: 8, marginBottom: 4 }}>前十大重仓股</Text>
                    {holdings.stocks.map((s, i) => (
                      <div key={s.code} style={{ display: "flex", alignItems: "center", padding: "3px 0", gap: 8 }}>
                        <Text style={{ fontSize: 11, color: "var(--text-muted)", width: 20, textAlign: "right" }}>{i + 1}</Text>
                        <Text style={{ fontSize: 12, color: "var(--text-primary)", flex: 1 }}>{s.name}</Text>
                        <Text style={{ fontSize: 11, color: "var(--text-muted)", width: 60, textAlign: "right" }}>{s.code}</Text>
                        <div style={{ width: 80, height: 6, background: "var(--bg-secondary)", borderRadius: 3, overflow: "hidden" }}>
                          <div style={{ width: `${Math.min(s.pct * 8, 100)}%`, height: "100%", background: "#ef4444", borderRadius: 3 }} />
                        </div>
                        <Text style={{ fontSize: 11, color: "var(--text-secondary)", width: 42, textAlign: "right" }}>{s.pct.toFixed(2)}%</Text>
                      </div>
                    ))}
                  </>
                )}
                {holdings.industries.length > 0 && (
                  <>
                    <Text style={{ fontSize: 11, color: "var(--text-secondary)", display: "block", marginTop: 12, marginBottom: 4 }}>行业分布</Text>
                    {holdings.industries.slice(0, 6).map((ind) => (
                      <div key={ind.name} style={{ display: "flex", alignItems: "center", padding: "3px 0", gap: 8 }}>
                        <Text style={{ fontSize: 12, color: "var(--text-primary)", flex: 1 }}>{ind.name}</Text>
                        <div style={{ width: 100, height: 6, background: "var(--bg-secondary)", borderRadius: 3, overflow: "hidden" }}>
                          <div style={{ width: `${Math.min(ind.pct * 1.5, 100)}%`, height: "100%", background: "#2962FF", borderRadius: 3 }} />
                        </div>
                        <Text style={{ fontSize: 11, color: "var(--text-secondary)", width: 42, textAlign: "right" }}>{ind.pct.toFixed(2)}%</Text>
                      </div>
                    ))}
                  </>
                )}
              </div>
            )}
          </div>
        ) : (
          <div style={{ padding: 40, textAlign: "center" }}><Text style={{ color: "var(--text-muted)" }}>加载失败，请重试</Text></div>
        )}
      </Modal>
    </div>
  );
}
