import { useEffect, useMemo, useRef, useState } from "react";
import { Segmented } from "antd";
import { ColorType, createChart } from "lightweight-charts";
import { useTheme } from "../api/ThemeContext";
import "./fundTrend.css";

type Fund = {
  code: string;
  name: string;
  nav_history: { date: string; nav: number; daily_return: number | null }[];
};

const ranges = { "近1月": 1, "近3月": 3, "近6月": 6, "近1年": 12, "近2年": 24, "近5年": 60, "全部": 0 };

function align(funds: Fund[], months: number, raw: boolean) {
  const calendars = funds.map(f => new Set(f.nav_history.map(r => r.date)));
  const common = funds[0]?.nav_history.map(r => r.date).filter(d => calendars.every(c => c.has(d))) ?? [];
  if (common.length < 2) return { error: "可对齐的净值日期不足两天，暂时无法绘图。" };
  const end = common[common.length - 1];
  const [y, m, d] = end.split("-").map(Number);
  const target = new Date(Date.UTC(y, m - months, 0));
  target.setUTCDate(Math.min(d, target.getUTCDate()));
  const cutoff = months ? target.toISOString().slice(0, 10) : common[0];
  const start = common.filter(t => t <= cutoff).pop() ?? common[0];
  if (start === end) return { error: "区间内没有足够的共同净值记录。" };
  const dates = new Set(common);
  let missing = false;
  const lines = funds.map(fund => {
    let factor = 1, peak = 1, drawdown = 0;
    const points = [];
    for (const { date, daily_return: rate, nav } of fund.nav_history) {
      if (date < start || date > end) continue;
      // 先复合各自全部交易日，再在共同日期采样。
      if (!raw && date !== start) {
        if (rate == null || !Number.isFinite(rate) || rate < -100) missing = true;
        else factor *= 1 + rate / 100;
      }
      if (!dates.has(date)) continue;
      peak = Math.max(peak, factor);
      drawdown = Math.max(drawdown, 1 - factor / peak);
      points.push({ time: date, value: raw ? nav : (factor - 1) * 100 });
    }
    return { points, drawdown, change: factor - 1 };
  });
  if (missing) return { error: "部分日期缺少有效日增长率，请缩短区间或单独查看单位净值。" };
  return { lines, start, end, short: start > cutoff };
}

export default function FundTrend({ funds }: { funds: Fund[] }) {
  const { isDark } = useTheme();
  const host = useRef<HTMLDivElement>(null);
  const [period, setPeriod] = useState<keyof typeof ranges>("近1年");
  const [view, setView] = useState("区间收益");
  const raw = funds.length === 1 && view === "单位净值";
  const result = useMemo(() => align(funds, ranges[period], raw), [funds, period, raw]);
  const colors = isDark ? ["#61adff", "#41cdb0", "#be97ff"] : ["#0673db", "#078879", "#8853cf"];
  useEffect(() => {
    const node = host.current;
    if (!node || !result.lines) return;
    const chart = createChart(node, {
      layout: { background: { type: ColorType.Solid, color: "transparent" }, textColor: isDark ? "#b3b6bf" : "#656978" },
      grid: { vertLines: { visible: false }, horzLines: { color: isDark ? "#34343c" : "#ededf1" } },
      rightPriceScale: { borderVisible: false }, timeScale: { borderVisible: false, minBarSpacing: 0.02 },
      localization: { locale: "zh-CN", dateFormat: "yyyy-MM-dd" },
      handleScale: false, handleScroll: false,
    });
    result.lines.forEach(({ points }, i) => {
      const settings = {
        lineWidth: 2, priceLineVisible: false, lastValueVisible: false,
        priceFormat: raw ? { type: "price" as const, precision: 4, minMove: .0001 } : { type: "percent" as const },
      } as const;
      const series = funds.length === 1
        ? chart.addAreaSeries({ ...settings, lineColor: colors[i], topColor: colors[i] + "35", bottomColor: colors[i] + "00" })
        : chart.addLineSeries({ ...settings, color: colors[i] });
      series.setData(points);
    });
    const resize = new ResizeObserver(() => {
      chart.resize(node.clientWidth, node.clientHeight);
      chart.timeScale().fitContent();
    });
    resize.observe(node);
    return () => { resize.disconnect(); chart.remove(); };
  }, [result, isDark, raw]);

  return <section className="ft-trend">
    <div className="ft-controls">
      {funds.length > 1 ? <strong>区间收益对比</strong> :
        <Segmented options={["区间收益", "单位净值"]} value={view} onChange={setView} />}
      <Segmented options={Object.keys(ranges)} value={period} onChange={v => setPeriod(v as keyof typeof ranges)} />
    </div>
    {result.lines ? <>
      {!raw && result.lines.map((line, i) => <div className="ft-stat" key={funds[i].code}>
        <strong style={{ color: colors[i] }}>{funds[i].name || funds[i].code}</strong>
        <span>收益 {(line.change * 100).toFixed(2)}%</span>
        <span>最大回撤 {(line.drawdown * 100).toFixed(2)}%</span>
      </div>)}
      <div ref={host} className="ft-chart" />
      <small>{result.short && "历史不足，按可用区间展示 · "}{result.start} 至 {result.end}
        {!raw && " · 日增长率复合，按共同净值日统计"}</small>
    </> : <p>{result.error}</p>}
  </section>;
}
