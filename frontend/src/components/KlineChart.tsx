import { useEffect, useRef, useState, useCallback } from "react";
import { Empty, Skeleton } from "antd";
import {
  createChart, ColorType, CrosshairMode, LineStyle,
  type Time, type MouseEventParams,
} from "lightweight-charts";
import type { KlineItem, IndicatorsData } from "../types";
import { getIntraday, PERIODS } from "../api/client";

interface Props {
  compact?: boolean;
  busy?: boolean;
  isDark?: boolean;
  data: KlineItem[];
  stockName: string;
  stockCode: string;
  market?: string;
  indicators?: IndicatorsData | null;
  klt: string;
  onPeriodChange: (klt: string) => void;
  onLoadMore?: () => void;
  prevClose?: number | null;
}

const MA_COLORS = ["#ff6b6b", "#ffa726", "#42a5f5", "#ab47bc"];
const MA_KEYS = ["ma5", "ma10", "ma20", "ma60"] as const;
const BOLL_COLORS = { upper: "#4fc3f7", mid: "#ffa726", lower: "#4fc3f7" };
const MACD_COLORS = { dif: "#42a5f5", dea: "#ffa726", up: "#ef444466", down: "#22c55e66" };
const RSI_COLORS = ["#ef4444", "#f59e0b", "#3b82f6"];

interface Visibility { ma: boolean; boll: boolean; volume: boolean; macd: boolean; rsi: boolean; }
interface TooltipInfo { x: number; y: number; item: KlineItem; changePct: number; prevClose: number; }

interface IntradayBar { time: string; price: number; volume: number; avg_price: number | null; source?: string; }
interface IntradayState {
  bars: IntradayBar[]; date: string; loading: boolean; synthetic?: boolean; error?: string;
  /** Set when today is a market holiday and the most recent session is shown instead. */
  fallback_date?: string;
}

/** Convert date string to Time for lightweight-charts.
 *  Daily format "YYYY-MM-DD" stays as string; intraday "YYYY-MM-DD HH:MM" becomes Unix timestamp. */
function toTime(dateStr: string): Time {
  if (dateStr.includes(" ")) {
    const [date, time] = dateStr.split(" ");
    const [y, m, d] = date.split("-").map(Number);
    const [hh, mm] = time.split(":").map(Number);
    return Date.UTC(y, m - 1, d, hh, mm, 0) / 1000 as Time;
  }
  return dateStr as Time;
}

// dropdownStyle moved inside component

export default function KlineChart({ data, stockName, stockCode, market, indicators, klt, onPeriodChange, onLoadMore, isDark, prevClose: prevCloseProp, compact, busy }: Props) {
  const mainRef = useRef<HTMLDivElement>(null);
  const bgColor = isDark ? (compact ? "#151518" : "#1a1a1a") : "#ffffff";
  const textColor = compact ? (isDark ? "#adaeb6" : "#666873") : (isDark ? "#d9d9d9" : "#333333");
  const gridColor = isDark ? (compact ? "#303137" : "#333333") : "#edeff3";
  const maColors = compact ? ["#e99718", "#3484ee", "#975eee", "#0da7b4"] : MA_COLORS;
  const up = compact ? (isDark ? "#ff6673" : "#e84554") : "#ef4444";
  const down = compact ? (isDark ? "#36c69b" : "#0a9e79") : "#22c55e";
  const dropdownStyle: React.CSSProperties = {
    padding: "2px 8px", fontSize: 12, borderRadius: 6, border: "1px solid #d9d9d9",
    background: bgColor, cursor: "pointer", outline: "none", color: textColor,
    height: 28, minWidth: 70,
  };
  const macdRef = useRef<HTMLDivElement>(null);
  const rsiRef = useRef<HTMLDivElement>(null);
  const chartsRef = useRef<ReturnType<typeof createChart>[]>([]);
  const mainChartRef = useRef<ReturnType<typeof createChart> | null>(null);
  const candleSeriesRef = useRef<any>(null);
  const volumeSeriesRef = useRef<any>(null);
  const prevDataRef = useRef<KlineItem[]>([]);
  const dataLenRef = useRef(0);
  const onLoadMoreRef = useRef(onLoadMore);
  onLoadMoreRef.current = onLoadMore;
  dataLenRef.current = data.length;
  const [vis, setVis] = useState<Visibility>({ ma: true, boll: !compact, volume: true, macd: !compact, rsi: !compact });
  const [tooltip, setTooltip] = useState<TooltipInfo | null>(null);
  const [intraday, setIntraday] = useState<IntradayState | null>(null);
  const [showIntraday, setShowIntraday] = useState(false);
  const [todayIntraday, setTodayIntraday] = useState<IntradayState | null>(null);
  const [cursor, setCursor] = useState<number | null>(null);
  const viewport = useRef<{ id: string; from: number; to: number } | null>(null);

  const toggle = (key: keyof Visibility) => setVis((v) => ({ ...v, [key]: !v[key] }));
  const btnStyle = (active: boolean, color: string) => ({
    padding: "1px 8px", fontSize: 11, borderRadius: 10, cursor: "pointer",
    border: `1px solid ${active ? color : "#e0e0e0"}`,
    background: active ? color : bgColor, color: active ? "#fff" : textColor,
    transition: "all 0.15s", lineHeight: "20px", userSelect: "none" as const,
  });

  const isIntraday = (k: string) => ["1","5","15","30","60","120"].includes(k);

  const handleClick = useCallback(async (param: MouseEventParams) => {
    if (param.logical == null || !param.point) { setTooltip(null); setIntraday(null); return; }
    const item = data[param.logical];
    if (!item) { setTooltip(null); setIntraday(null); return; }
    const _idx = param.logical;
    const _prevClose = _idx > 0 ? data[_idx - 1].close : item.open;
    const _changePct = _prevClose > 0 ? ((item.close - _prevClose) / _prevClose) * 100 : 0;
    const x = Math.max(0, Math.min(param.point.x + 12, (mainRef.current?.clientWidth ?? 700) - 196));
    setTooltip({ x, y: Math.max(param.point.y - 10, 60), item, changePct: _changePct, prevClose: _prevClose });

    // Fetch intraday data for non-intraday klt values
    if (isIntraday(klt)) { setIntraday(null); return; }
    const targetDate = item.date.length > 10 ? item.date.slice(0, 10) : item.date;
    setIntraday({ bars: [], date: targetDate, loading: true });
    const finish = (result: IntradayState) => setIntraday(current => current?.date === targetDate ? result : current);
    try {
      const result = await getIntraday(stockCode, targetDate, "1", market);
      if (result.bars && result.bars.length > 0) {
        finish({ bars: result.bars, date: targetDate, loading: false, synthetic: result.synthetic });
      } else {
        finish({ bars: [], date: targetDate, loading: false, error: "该日无分时数据" });
      }
    } catch (e: any) {
      finish({ bars: [], date: targetDate, loading: false, error: e.message || "加载失败" });
    }
  }, [data, stockCode, market, klt]);

  const fetchTodayIntraday = useCallback(async () => {
    const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
    setTodayIntraday(prev => prev?.bars.length ? prev : { bars: [], date: today, loading: true });
    try {
      const result = await getIntraday(stockCode, "", "1", market);
      if (result.bars && result.bars.length > 0) {
        setTodayIntraday({ bars: result.bars, date: result.date || today, loading: false, synthetic: result.synthetic, fallback_date: result.fallback_date || "" });
      } else {
        setTodayIntraday({ bars: [], date: today, loading: false, error: "今日暂无分时数据" });
      }
    } catch (e: any) {
      setTodayIntraday({ bars: [], date: today, loading: false, error: e.message || "加载失败" });
    }
  }, [stockCode, market]);

  // Auto-refresh intraday during trading hours (UTC+8: 9:30-11:30, 13:00-15:00)
  useEffect(() => {
    setTooltip(null);
    setIntraday(null);
    setCursor(null);
    if (!showIntraday) return;
    fetchTodayIntraday();
    const timer = setInterval(() => {
      const now = new Date();
      const minutes = now.getHours() * 60 + now.getMinutes();
      const isTrading = (minutes >= 570 && minutes <= 690) || (minutes >= 780 && minutes <= 900);
      if (isTrading) fetchTodayIntraday();
    }, 30000);
    return () => clearInterval(timer);
  }, [showIntraday, fetchTodayIntraday, klt]);

  // Identifies the rendered dataset by its boundaries, not just its length, so a refresh
  // that brings a new trading day rebuilds the chart instead of leaving a stale candle
  // stranded on the right edge.
  const dataSig = data.length === 0
    ? "empty"
    : `${data[0].date}|${data[data.length - 1].date}|${data.length}`;

  const mainH = isIntraday(klt) ? 400 : 300;
  const subH = 100;

  useEffect(() => {
    if (!mainRef.current || data.length === 0) return;
    chartsRef.current.forEach((c) => c.remove());
    chartsRef.current = [];

    const viewId = [market, stockCode, klt, data[data.length - 1].date].join(":");
    const grid = { vertLines: { visible: !compact, color: gridColor }, horzLines: { color: gridColor } };
    const leftScale = { visible: true, borderVisible: !compact, borderColor: "#e8e8e8", minimumWidth: compact ? 64 : 0, entireTextOnly: !!compact };
    const mainChart = createChart(mainRef.current, {
      layout: { background: { type: ColorType.Solid, color: bgColor }, textColor },
      width: mainRef.current.clientWidth, height: mainRef.current.clientHeight || mainH,
      grid,
      crosshair: { mode: CrosshairMode.Normal },
      timeScale: {
        borderColor: compact ? gridColor : "#e8e8e8",
        timeVisible: isIntraday(klt),
        secondsVisible: false,
        fixLeftEdge: !!compact,
        lockVisibleTimeRangeOnResize: !!compact,
        barSpacing: compact ? 12 : isIntraday(klt) ? 3 : undefined,
        rightOffset: compact ? 2 : 0,
      },
      leftPriceScale: { ...leftScale, scaleMargins: { top: .08, bottom: compact && vis.volume ? .21 : .1 } },
      rightPriceScale: { visible: false },
    });

    mainChart.subscribeClick(handleClick);
    if (compact) mainChart.subscribeCrosshairMove(({ logical, time }) => setCursor(time ? logical ?? null : null));

    const candleSeries = mainChart.addCandlestickSeries({
      upColor: up, downColor: down, borderDownColor: down, borderUpColor: up,
      wickDownColor: down, wickUpColor: up,
      priceScaleId: "left",
    });
    candleSeries.setData(data.map((d: KlineItem) => ({
      time: toTime(d.date),
      open: d.open, high: d.high, low: d.low, close: d.close,
    })));
    candleSeriesRef.current = candleSeries;

    volumeSeriesRef.current = null;
    if (vis.volume) {
      const volSeries = mainChart.addHistogramSeries({
        color: "#d1d5db", priceFormat: { type: "volume" }, priceScaleId: "volume",
        lastValueVisible: false, priceLineVisible: false,
      });
      mainChart.priceScale("volume").applyOptions({ scaleMargins: { top: 0.85, bottom: 0 } });
      volSeries.setData(data.map((d: KlineItem) => ({
        time: toTime(d.date), value: d.volume,
        color: (d.close >= d.open ? up : down) + "60",
      })));
      volumeSeriesRef.current = volSeries;
    }

    if (vis.ma && indicators?.ma && !isIntraday(klt)) {
      MA_KEYS.forEach((key, idx) => {
        const vals = indicators.ma[key]; if (!vals) return;
        const ld = data.map((d: KlineItem, i: number) => vals[i] != null ? { time: toTime(d.date), value: vals[i]! } : null).filter(Boolean) as any[];
        if (ld.length > 0) { const s = mainChart.addLineSeries({ color: maColors[idx], lineWidth: 1, priceLineVisible: false, lastValueVisible: false, priceScaleId: "left" }); s.setData(ld); }
      });
    }

    if (vis.boll && indicators?.bollinger && !isIntraday(klt)) {
      const { upper, mid, lower } = indicators.bollinger;
      [upper, mid, lower].forEach((vals, idx) => {
        const colors = [BOLL_COLORS.upper, BOLL_COLORS.mid, BOLL_COLORS.lower];
        const ld = data.map((d: KlineItem, i: number) => vals[i] != null ? { time: toTime(d.date), value: vals[i]! } : null).filter(Boolean) as any[];
        if (ld.length > 0) { const s = mainChart.addLineSeries({ color: colors[idx], lineWidth: 1, lineStyle: idx === 1 ? LineStyle.Solid : LineStyle.Dashed, priceLineVisible: false, lastValueVisible: false, priceScaleId: "left" }); s.setData(ld); }
      });
    }

    chartsRef.current.push(mainChart);
    mainChartRef.current = mainChart;

    let macdChart: ReturnType<typeof createChart> | null = null;
    if (vis.macd && macdRef.current && !isIntraday(klt)) {
      macdChart = createChart(macdRef.current, {
        layout: { background: { type: ColorType.Solid, color: bgColor }, textColor },
        width: macdRef.current.clientWidth, height: subH,
        grid,
        crosshair: { mode: CrosshairMode.Normal },
        timeScale: { borderColor: "#e8e8e8", visible: false },
        leftPriceScale: leftScale,
        rightPriceScale: { visible: false },
      });
      if (indicators?.macd) {
        const { dif, dea, macd } = indicators.macd;
        const d1 = data.map((d: KlineItem, i: number) => ({ time: toTime(d.date), ...(dif[i] != null ? { value: dif[i]! } : {}) })) as any[];
        const d2 = data.map((d: KlineItem, i: number) => ({ time: toTime(d.date), ...(dea[i] != null ? { value: dea[i]! } : {}) })) as any[];
        const d3 = data.map((d: KlineItem, i: number) => ({ time: toTime(d.date), ...(macd[i] != null ? { value: macd[i]!, color: macd[i]! >= 0 ? MACD_COLORS.up : MACD_COLORS.down } : {}) })) as any[];
        if (d1.length) { const s = macdChart.addLineSeries({ color: MACD_COLORS.dif, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, priceScaleId: "left" }); s.setData(d1); }
        if (d2.length) { const s = macdChart.addLineSeries({ color: MACD_COLORS.dea, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, priceScaleId: "left" }); s.setData(d2); }
        if (d3.length) { const s = macdChart.addHistogramSeries({ priceLineVisible: false, lastValueVisible: false, priceScaleId: "left" }); s.setData(d3); }
      }
      chartsRef.current.push(macdChart);
    }

    let rsiChart: ReturnType<typeof createChart> | null = null;
    if (vis.rsi && rsiRef.current && !isIntraday(klt)) {
      rsiChart = createChart(rsiRef.current, {
        layout: { background: { type: ColorType.Solid, color: bgColor }, textColor },
        width: rsiRef.current.clientWidth, height: subH,
        grid,
        crosshair: { mode: CrosshairMode.Normal },
        timeScale: { borderColor: "#e8e8e8", timeVisible: true },
        leftPriceScale: leftScale,
        rightPriceScale: { visible: false },
      });
      if (indicators?.rsi) {
        (["rsi6","rsi14","rsi24"] as const).forEach((key, idx) => {
          const vals = indicators.rsi[key]; if (!vals) return;
          const ld = data.map((d: KlineItem, i: number) => ({ time: toTime(d.date), ...(vals[i] != null ? { value: vals[i]! } : {}) })) as any[];
          if (ld.length > 0) { const s = rsiChart!.addLineSeries({ color: RSI_COLORS[idx], lineWidth: 1, priceLineVisible: false, lastValueVisible: false, priceScaleId: "left" }); s.setData(ld); }
        });
        [70,30].forEach((level) => {
          const s = rsiChart!.addLineSeries({ color: "#ddd", lineWidth: 1, lineStyle: LineStyle.Dotted, priceLineVisible: false, lastValueVisible: false, priceScaleId: "left" });
          s.setData(data.map((d: KlineItem) => ({ time: toTime(d.date), value: level })));
        });
      }
      chartsRef.current.push(rsiChart);
    }

    const subCharts = [macdChart, rsiChart].filter(Boolean) as ReturnType<typeof createChart>[];
    // Sync sub-charts by logical (bar-index) range so they align with the main K-line,
    // and clamp so the user can't drag past the newest bar into empty space.
    const maxIndex = Math.max(0, dataLenRef.current - 1);
    let lastRangeRef = { from: Math.max(0, maxIndex - 40), to: maxIndex };
    mainChart.timeScale().subscribeVisibleLogicalRangeChange((range: any) => {
      if (!range || !subCharts.length) return;
      const from = range.from;
      const to = range.to;
      const atRightEdge = typeof to === "number" && to > maxIndex + 0.001;
      const atLeftEdge = typeof from === "number" && from < -0.001;
      if (!compact && (atRightEdge || atLeftEdge)) {
        // At either edge: revert to the last valid range (no zoom, no drift).
        mainChart.timeScale().setVisibleLogicalRange(lastRangeRef);
        return;
      }
      lastRangeRef = { from, to };
      subCharts.forEach((c) => c.timeScale().setVisibleLogicalRange(range));
    });

    // Detect scroll to far left for loading earlier data
    let loadMoreCooldown = false;
    mainChart.timeScale().subscribeVisibleLogicalRangeChange((range: any) => {
      if (!range || !onLoadMoreRef.current) return;
      // When user scrolls within 10 bars of the earliest loaded data
      if (range.from <= 10 && !loadMoreCooldown) {
        loadMoreCooldown = true;
        onLoadMoreRef.current();
        // Reset cooldown after a short delay so the next scroll can trigger again
        setTimeout(() => { loadMoreCooldown = false; }, 1500);
      }
    });
    // Offsets from the newest bar survive prepending history, overlay and theme changes.
    const totalBars = data.length;
    if (compact && viewport.current?.id === viewId) {
      const { from, to } = viewport.current;
      mainChart.timeScale().setVisibleLogicalRange({ from: totalBars + from, to: totalBars + to });
    } else if (compact) {
      const count = Math.max(32, Math.min(90, Math.floor(mainRef.current.clientWidth / 13)));
      mainChart.timeScale().setVisibleLogicalRange({ from: Math.max(0, totalBars - count), to: totalBars + 1 });
    } else if (totalBars > 40) {
      mainChart.timeScale().setVisibleLogicalRange({ from: totalBars - 40, to: totalBars - 1 });
    } else {
      mainChart.timeScale().fitContent();
    }

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = entry.contentRect.width;
        if (w > 0) {
          mainChart.resize(w, compact ? entry.contentRect.height : mainH);
          subCharts.forEach((c) => c.applyOptions({ width: w }));
        }
      }
    });
    if (mainRef.current) ro.observe(mainRef.current);
    return () => {
      ro.disconnect();
      const range = mainChart.timeScale().getVisibleLogicalRange();
      if (compact && range) viewport.current = { id: viewId, from: range.from - totalBars, to: range.to - totalBars };
      chartsRef.current.forEach((c) => c.remove());
      chartsRef.current = [];
      mainChartRef.current = null;
      candleSeriesRef.current = null;
      volumeSeriesRef.current = null;
    };
  }, [dataSig, klt, vis, isDark, showIntraday]);  // recreate on klt/vis/dark/intraday toggle or a new dataset

  // Update chart data in-place when the bars change without moving the dataset boundaries
  // (e.g. today's close ticks, or older bars get appended).
  useEffect(() => {
    const candleSeries = candleSeriesRef.current;
    if (!mainChartRef.current || !candleSeries) return;
    const lastDate = data.length ? data[data.length - 1].date : "";

    candleSeries.setData(data.map((d: KlineItem) => ({
      time: toTime(d.date),
      open: d.open, high: d.high, low: d.low, close: d.close,
    })));

    const volSeries = volumeSeriesRef.current;
    if (volSeries) {
      volSeries.setData(data.map((d: KlineItem) => ({
        time: toTime(d.date),
        value: d.volume,
        color: (d.close >= d.open ? up : down) + "60",
      })));
    }

    // A newer trading day just arrived: re-anchor on the newest bar so the right-most
    // candle keeps matching the live quote.
    const prevLast = prevDataRef.current[prevDataRef.current.length - 1]?.date;
    if (!compact && lastDate && lastDate !== prevLast) {
      const total = data.length;
      if (total > 40) mainChartRef.current.timeScale().setVisibleLogicalRange({ from: total - 40, to: total - 1 });
      else mainChartRef.current.timeScale().fitContent();
    }

    prevDataRef.current = data;
  }, [data]);

  if (!compact && data.length === 0) {
    return <div style={{ height: 300, display: "flex", alignItems: "center", justifyContent: "center", background: bgColor, borderRadius: 8, color: textColor, marginBottom: 16 }}>暂无K线数据</div>;
  }

  const item = tooltip?.item;
  const changePct = tooltip?.changePct ?? 0;
  const prevClose = tooltip?.prevClose ?? (item?.open ?? 1);
  const primaryPeriods = ["101", "102", "103"];
  const latest = data[data.length - 1];
  const minute = todayIntraday?.bars[todayIntraday.bars.length - 1];
  const caption = showIntraday
    ? minute && [minute.source, "分时截至 " + minute.time].filter(Boolean).join(" · ")
    : latest && [latest.source, PERIODS[klt] + (isIntraday(klt) ? " 周期结束 " : " 截至 ") + latest.date].filter(Boolean).join(" · ");
  const chartBorder = compact ? "none" : "1px solid #f0f0f0";
  const available = {
    ma: !!indicators?.ma && !isIntraday(klt), boll: !!indicators?.bollinger && !isIntraday(klt),
    volume: true, macd: !!indicators?.macd && !isIntraday(klt), rsi: !!indicators?.rsi && !isIntraday(klt),
  };
  const barIndex = cursor != null && data[cursor] ? cursor : data.length - 1;
  const bar = data[barIndex];
  const extraPeriod = showIntraday || primaryPeriods.includes(klt) ? "" : klt;

  return (
    <div style={{ marginBottom: 16, position: "relative" }}>
      {compact && caption && <div className="chart-caption">{caption}</div>}
      {compact ? <div className="chart-tools">
        <div className="chart-periods" role="group" aria-label="行情周期">
          <button type="button" aria-pressed={showIntraday} onClick={() => setShowIntraday(true)}>分时</button>
          {primaryPeriods.map(key => <button type="button" key={key} aria-pressed={!showIntraday && key === klt}
            onClick={() => { setShowIntraday(false); onPeriodChange(key); }}>{PERIODS[key]}</button>)}
          <select aria-label="更多 K 线周期" value={extraPeriod} className={extraPeriod ? "active" : ""}
            onChange={e => { setShowIntraday(false); onPeriodChange(e.target.value); }}>
            <option value="" disabled>更多</option>
            {Object.entries(PERIODS).filter(([key]) => !primaryPeriods.includes(key)).map(([key, label]) =>
              <option key={key} value={key}>{label}</option>)}
          </select>
        </div>
        {!showIntraday && <div role="group" aria-label="图表指标">
          {(["ma", "boll", "volume", "macd", "rsi"] as const).map(key =>
            <button type="button" key={key} aria-pressed={available[key] && vis[key]} disabled={!available[key]}
              onClick={() => toggle(key)}>{key === "volume" ? "成交量" : key.toUpperCase()}</button>)}
        </div>}
      </div> : <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 8, flexWrap: "wrap" }}>
        <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>{stockName} - {showIntraday ? "分时图" : "K线图"}</h3>
        <select
          aria-label="K 线周期"
          value={klt}
          onChange={(e) => onPeriodChange(e.target.value)}
          style={dropdownStyle}
        >
          {Object.entries(PERIODS).map(([k, v]) => (
            <option key={k} value={k}>{v}</option>
          ))}
        </select>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          <span style={btnStyle(showIntraday, "#1677ff")} onClick={() => { setShowIntraday(!showIntraday); }}>今日分时</span>
          {!showIntraday && (
            <>
              <span style={{ color: "#ddd", fontSize: 11, lineHeight: "22px" }}>|</span>
              <span style={btnStyle(vis.ma, MA_COLORS[2])} onClick={() => toggle("ma")}>MA</span>
              <span style={btnStyle(vis.boll, BOLL_COLORS.upper)} onClick={() => toggle("boll")}>BOLL</span>
              <span style={btnStyle(vis.volume, "#9e9e9e")} onClick={() => toggle("volume")}>量</span>
              <span style={{ color: "#ddd", fontSize: 11, lineHeight: "22px" }}>|</span>
              <span style={btnStyle(vis.macd, MACD_COLORS.dif)} onClick={() => toggle("macd")}>MACD</span>
              <span style={btnStyle(vis.rsi, RSI_COLORS[0])} onClick={() => toggle("rsi")}>RSI</span>
            </>
          )}
        </div>
      </div>}

      {compact && !showIntraday && bar && <div className="chart-legend">
        <div>
          <b>{bar.date}</b>
          <span>开 <b>{bar.open.toFixed(2)}</b></span>
          <span>高 <b>{bar.high.toFixed(2)}</b></span>
          <span>低 <b>{bar.low.toFixed(2)}</b></span>
          <span>收 <b>{bar.close.toFixed(2)}</b></span>
        </div>
        {vis.ma && available.ma && <div>{MA_KEYS.map((key, i) =>
          <span key={key}><i style={{ background: maColors[i] }} />{key.toUpperCase()}
            <b>{indicators?.ma[key]?.[barIndex]?.toFixed(2) ?? "—"}</b>
          </span>)}</div>}
      </div>}

      {showIntraday ? (
        <div className={compact ? "chart-intraday" : undefined} style={{ borderRadius: 8, overflow: "hidden", border: chartBorder }}>
          {todayIntraday?.loading ? (
            <div className={compact ? "study-plot" : undefined} style={{ height: compact ? undefined : 260, display: "grid", placeItems: "center", color: textColor }}>正在加载分时…</div>
          ) : todayIntraday?.error ? (
            <div style={{ height: 100, display: "flex", alignItems: "center", justifyContent: "center", color: "#bbb" }}>{todayIntraday.error}</div>
          ) : todayIntraday?.bars && todayIntraday.bars.length > 0 ? (
            <>
              {todayIntraday.fallback_date && (
                <div style={{ padding: "4px 12px", background: "#fff7e6", borderBottom: "1px solid #ffd591", fontSize: 12, color: "#ad6800", textAlign: "center" }}>
                  暂无今日分时，显示最近可用交易日 <b>{todayIntraday.fallback_date}</b>
                </div>
              )}
              <IntradayLineChart bars={todayIntraday.bars} prevClose={prevCloseProp ?? 0} isDark={isDark} compact={compact} />
            </>
          ) : (
            <div style={{ height: 100, display: "flex", alignItems: "center", justifyContent: "center", color: "#bbb" }}>暂无数据</div>
          )}
        </div>
      ) : !bar ? (
        <div className="study-plot chart-placeholder">
          {busy ? <Skeleton active paragraph={{ rows: 5 }} /> : <Empty description="该周期暂无行情，可切换其他周期" />}
        </div>
      ) : (
        <div style={{ borderRadius: 8, overflow: "hidden", border: chartBorder, position: "relative" }}>
          <div ref={mainRef} className={compact ? "study-plot" : undefined} style={compact ? undefined : { minHeight: mainH }} />
          <div style={{ position: "relative" }}>
            <div ref={macdRef} style={{ height: vis.macd && (!compact || available.macd) ? subH : 0, overflow: "hidden" }} />
            {vis.macd && (!compact || available.macd) && (
              <div className="pane-label">
                <span className="pane-label-title">MACD</span>
                <span className="pane-label-dot" style={{ background: MACD_COLORS.dif }} />
                <span>DIF</span>
                <span className="pane-label-dot" style={{ background: MACD_COLORS.dea }} />
                <span>DEA</span>
              </div>
            )}
          </div>
          <div style={{ position: "relative" }}>
            <div ref={rsiRef} style={{ height: vis.rsi && (!compact || available.rsi) ? subH : 0, overflow: "hidden" }} />
            {vis.rsi && (!compact || available.rsi) && (
              <div className="pane-label">
                <span className="pane-label-title">RSI</span>
                {["6", "14", "24"].map((p, i) => (
                  <span key={p} style={{ display: "flex", alignItems: "center", gap: 3 }}>
                    <span className="pane-label-dot" style={{ background: RSI_COLORS[i] }} />
                    <span>{p}</span>
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {tooltip && item && (
        <div style={{
          position: "absolute", left: tooltip.x, top: Math.max(tooltip.y - 90, 10),
          background: bgColor, border: `1px solid ${isDark ? "#444" : "#e0e0e0"}`, borderRadius: 8,
          padding: "10px 14px", boxShadow: "0 4px 16px rgba(0,0,0,0.1)",
          fontSize: 12, lineHeight: "20px", zIndex: 100, minWidth: 160,
        }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
            <span style={{ fontWeight: 600, fontSize: 13, color: textColor }}>
              {item.date}
            </span>
            <span
              onClick={() => { setTooltip(null); setIntraday(null); }}
              style={{ cursor: "pointer", fontSize: 16, color: "#aaa", lineHeight: 1, paddingLeft: 8 }}
              title="关闭"
            >x</span>
          </div>
          <div>开盘: <b>{item.open.toFixed(2)}</b></div>
          <div>最高: <b style={{ color: "#ef4444" }}>{item.high.toFixed(2)}</b></div>
          <div>最低: <b style={{ color: "#22c55e" }}>{item.low.toFixed(2)}</b></div>
          <div>收盘: <b>{item.close.toFixed(2)}</b></div>
          <div>涨幅: <b style={{ color: changePct >= 0 ? "#ef4444" : "#22c55e" }}>{changePct >= 0 ? "+" : ""}{changePct.toFixed(2)}%</b></div>
          <div>成交量: <b>{(item.volume / 10000).toFixed(0)}万手</b></div>
          <div>成交额: <b>{item.amount == null ? "—" : (item.amount / 1e8).toFixed(2) + "亿"}</b></div>
        </div>
      )}

      {intraday && (
        <div style={{
          marginTop: 12, padding: "12px 16px",
          background: bgColor, borderRadius: 8,
          border: "1px solid #e8e8e8", boxShadow: "0 2px 12px rgba(0,0,0,0.06)",
        }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
            <span style={{ fontSize: 14, fontWeight: 600 }}>
              {stockName} · {intraday.date} 分时图
              {intraday.synthetic && <span style={{ fontSize: 10, color: "#faad14", marginLeft: 8, fontWeight: 400 }}>（由日线合成）</span>}
            </span>
            <span onClick={() => setIntraday(null)} style={{ cursor: "pointer", fontSize: 18, color: "#aaa", lineHeight: 1 }}>×</span>
          </div>
          {intraday.loading ? (
            <div style={{ height: 260, display: "flex", alignItems: "center", justifyContent: "center", color: "#bbb" }}>加载中...</div>
          ) : intraday.error ? (
            <div style={{ height: 100, display: "flex", alignItems: "center", justifyContent: "center", color: "#bbb", fontSize: 13 }}>
              {intraday.error}
            </div>
          ) : intraday.bars.length > 0 ? (
            <IntradayLineChart bars={intraday.bars} prevClose={prevClose} isDark={isDark} />
          ) : (
            <div style={{ height: 100, display: "flex", alignItems: "center", justifyContent: "center", color: "#bbb" }}>暂无数据</div>
          )}
        </div>
      )}
    </div>
  );
}

function IntradayLineChart({ bars, prevClose, isDark, compact }: { bars: IntradayBar[]; prevClose: number; isDark?: boolean; compact?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);

  const bgColor = isDark ? (compact ? "#151518" : "#1a1a1a") : "#ffffff";
  const textColor = isDark ? "#adaeb6" : "#666873";
  const gridColor = isDark ? "#303137" : "#edeff3";

  useEffect(() => {
    if (!ref.current || bars.length === 0) return;
    try {
    const chart = createChart(ref.current, {
      layout: { background: { type: ColorType.Solid, color: bgColor }, textColor },
      width: ref.current.clientWidth, height: ref.current.clientHeight || 260,
      grid: { vertLines: { visible: false }, horzLines: { color: gridColor } },
      crosshair: { mode: CrosshairMode.Normal },
      timeScale: { borderColor: gridColor, timeVisible: true, secondsVisible: false, barSpacing: bars.length > 50 ? 2 : 4 },
      leftPriceScale: { visible: true, borderVisible: !compact, borderColor: gridColor },
      rightPriceScale: { visible: true, borderVisible: !compact, borderColor: gridColor },
    });

    // Convert "YYYY-MM-DD HH:MM" string to Unix timestamp (seconds) for lightweight-charts intraday
    const toTimestamp = (t: string) => {
      const [date, time] = t.split(" ");
      const [y, m, d] = date.split("-").map(Number);
      const [hh, mm] = time.split(":").map(Number);
      return Date.UTC(y, m - 1, d, hh, mm, 0) / 1000;
    };
    const priceData = bars.map((b: IntradayBar) => ({ time: toTimestamp(b.time) as Time, value: b.price }));
    const refPrice = prevClose > 0 ? prevClose : (bars[0]?.price || 0);

    // Symmetric range around prevClose so both axes center on 0% / 昨收.
    let lo = Infinity;
    let hi = -Infinity;
    bars.forEach((b) => { lo = Math.min(lo, b.price); hi = Math.max(hi, b.price); });
    if (refPrice > 0) {
      let dev = Math.max(Math.abs(hi - refPrice), Math.abs(refPrice - lo));
      if (dev <= 0) dev = hi - lo || 1;
      lo = refPrice - dev;
      hi = refPrice + dev;
    } else {
      lo = lo === Infinity ? 0 : lo;
      hi = hi === -Infinity ? 1 : hi;
    }
    const autoscale = () => ({ priceRange: { minValue: lo, maxValue: hi } });

    const areaSeries = chart.addAreaSeries({
      lineColor: "#1677ff", topColor: "rgba(22,119,255,0.2)", bottomColor: "rgba(22,119,255,0.02)",
      lineWidth: 2, priceLineVisible: false, lastValueVisible: true,
      priceScaleId: "left", autoscaleInfoProvider: autoscale,
    });
    areaSeries.setData(priceData);

    if (refPrice > 0 && bars.length > 1) {
      const refLine = chart.addLineSeries({
        color: "#ffa726", lineWidth: 1, lineStyle: LineStyle.Dashed,
        priceLineVisible: false, lastValueVisible: false, priceScaleId: "left",
      });
      refLine.setData([
        { time: toTimestamp(bars[0].time) as Time, value: refPrice },
        { time: toTimestamp(bars[bars.length - 1].time) as Time, value: refPrice },
      ]);
    }

    // Right axis: percentage vs prevClose (transparent companion series).
    if (refPrice > 0) {
      const pctFormatter = (price: number) => {
        const pct = ((price - refPrice) / refPrice) * 100;
        return `${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%`;
      };
      const pctSeries = chart.addLineSeries({
        color: "transparent", lineWidth: 1, priceLineVisible: false,
        lastValueVisible: false, crosshairMarkerVisible: false,
        priceScaleId: "right", autoscaleInfoProvider: autoscale,
        priceFormat: { type: "custom", formatter: pctFormatter, minMove: 0.01 },
      });
      pctSeries.setData(priceData);
    }

    const volSeries = chart.addHistogramSeries({
      color: "rgba(22,119,255,0.12)", priceFormat: { type: "volume" }, priceScaleId: "vol",
      lastValueVisible: false, priceLineVisible: false,
    });
    chart.priceScale("vol").applyOptions({ scaleMargins: { top: 0.9, bottom: 0 } });
    volSeries.setData(bars.map((b: IntradayBar) => ({
      time: toTimestamp(b.time) as Time, value: b.volume,
      color: b.price >= refPrice ? "rgba(239,68,68,0.2)" : "rgba(34,197,94,0.2)",
    })));

    chart.timeScale().fitContent();
    const ro = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width && height) chart.resize(width, height);
    });
    if (ref.current) ro.observe(ref.current);
    return () => { ro.disconnect(); chart.remove(); };
    } catch (err) { console.error("IntradayLineChart error:", err); }
  }, [bars, prevClose, isDark, compact]);

  return <div ref={ref} className={compact ? "study-plot" : undefined} style={{ width: "100%", minHeight: 260, borderRadius: 8, overflow: "hidden" }} />;
}
