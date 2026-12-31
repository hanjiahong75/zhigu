import { useId, type ReactNode } from "react";
import { Alert, Button, Spin } from "antd";
import { ArrowRightOutlined, CheckCircleOutlined, ReloadOutlined, UpOutlined } from "@ant-design/icons";
import type { ChatStreamStockData, ReportComparison, ReportEvidence, ReportPeriod, Verification } from "../api/client";
import ReportChanges from "./ReportChanges";
import MarkdownView from "./MarkdownView";
import ResearchTrace from "./ResearchTrace";
import "./research-report.css";

const periods = [["day", "日线"], ["week", "周线"], ["month", "月线"]] as const;
const headings = ["综合判断", "日线", "周线", "月线", "技术面", "基本面", "风险提示"];
const feedNames: Record<string, string> = { eastmoney: "东方财富", sina: "新浪财经" };
const amount = (value?: number | null) => value == null ? "—" : (value / 1e8).toFixed(2) + " 亿";
const asOf = (time: string) => new Date(time).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
const closePrice = new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 4 });

function Trend({ data }: { data?: ReportPeriod }) {
  const fill = useId();
  const values = data?.recent_5?.map(bar => bar.close);
  if (!values || values.length < 2 || !values.every(Number.isFinite)) return null;
  const low = Math.min(...values);
  const range = Math.max(...values) - low;
  const points = values.map((v, i) => [2 + i * 72 / (values.length - 1), range ? 24 - (v - low) / range * 20 : 14]);
  const label = "近 " + values.length + " 期收盘价 " + values.join("、");
  return <svg viewBox="0 0 76 30" width="92" height="36" role="img" aria-label={label}>
    <title>{label}</title>
    <defs><linearGradient id={fill} x2="0" y2="1">
      <stop stopColor="currentColor" stopOpacity=".21" /><stop offset="1" stopColor="currentColor" stopOpacity="0" />
    </linearGradient></defs>
    <polygon points={"2,30 " + points.join(" ") + " 74,30"} fill={"url(#" + fill + ")"} />
    <polyline fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" points={points.join(" ")} />
    <circle cx="74" cy={points[points.length - 1][1]} r="2" fill="currentColor" />
  </svg>;
}

function ReportBody({ text, data, children }: { text: string; data?: ReportEvidence; children: ReactNode }) {
  const sections = text.trim().split(/^##[ \t]+/m);
  const intro = sections.shift();
  const titles = sections.map(part => part.split("\n", 1)[0].trim());
  // Keep all prose intact if the model changes the format, including after a revision.
  const expected = data?.mode === "data_only" ? [...headings.slice(0, 4), "风险提示"] : headings;
  if (sections.length < 4 || titles.some((t, i) => t !== expected[i])) {
    return <>{children}{text && <MarkdownView content={text} />}</>;
  }
  const bodies = sections.map(part => part.split("\n").slice(1).join("\n").trim());
  const tech = data?.daily_indicators;
  const year = data?.financials?.periods?.slice(-1)[0];
  return <>
    {intro && <MarkdownView content={intro} />}
    <div className="report-lead" role="group" aria-label="综合判断"><MarkdownView content={bodies[0]} /></div>
    {children}
    <div className="period-readings">
      {periods.map(([key, title], i) => {
        const period = data?.[key];
        const conflict = period?.data_quality?.verdict === "冲突";
        return <section key={key}>
          <div className="period-title">
            <h3>{title}</h3>
            {period && <small>{period.last_date ? "截至 " + period.last_date : "暂无行情"}</small>}
          </div>
          {conflict ? <em>来源冲突</em> : period?.last_date && period.latest_close != null && Number.isFinite(period.latest_close) &&
            <div className="period-close">
              <span>收盘 <b>{closePrice.format(period.latest_close)}</b></span>
              <Trend data={period} />
            </div>}
          <MarkdownView content={period && !period.last_date ? "该周期缺少行情，暂不判断走势。"
            : conflict ? "收盘数据存在分歧，暂不判断走势。" : bodies[i + 1]} />
        </section>;
      })}
    </div>
    {bodies.slice(4).map((body, i) => <section key={titles[i + 4]} className={titles[i + 4] === "风险提示" ? "report-risk" : "report-topic"}>
      <h3>{titles[i + 4]}</h3>
      {titles[i + 4] === "技术面" && tech && Object.keys(tech).length > 0 && <div className="report-values">
        {Object.entries(tech).map(([name, value]) => <span key={name}>{name.toUpperCase()} <b>{value?.toFixed(2) ?? "—"}</b></span>)}
      </div>}
      {i === 1 && year && <div className="report-values">
        <span>{year.date.slice(0, 4)} 年报</span><span>营收 <b>{amount(year.revenue)}</b></span>
        <span>归母净利 <b>{amount(year.net_profit)}</b></span><span>经营现金流 <b>{amount(year.operating_cash_flow)}</b></span>
      </div>}
      <MarkdownView content={body} />
    </section>)}
  </>;
}

function PeriodEvidence({ name, period }: { name: string; period: ReportPeriod }) {
  const { last_date, source, latest_close, recent_5, data_quality: quality } = period;
  const conflict = quality?.verdict === "冲突";
  const tolerance = quality?.tolerance_pct;
  const samples = quality?.sources ?? [];
  const includesReport = samples.some(item => feedNames[item.name] === source && item.last_date === last_date && item.close === latest_close);
  return <div className="evidence-row">
    <strong>{name}</strong>
    <div>
      {!last_date ? "暂无行情" : !includesReport && <div>报告采用 {source || "未标明来源"} · {last_date} · 收盘 <b>{latest_close ?? "—"}</b></div>}
      <div className="evidence-prices">{samples.map(item => <span key={item.name}>
        {feedNames[item.name] || item.name} · {item.last_date} · 收盘 <b>{item.close}</b>
      </span>)}</div>
      {!conflict && recent_5?.length === 5 && <div>{source}近五期收盘　{recent_5.map(item => item.close).join(" → ")}</div>}
      {quality?.reason && <div>{quality.reason}</div>}
      {quality?.checked && quality.max_deviation_pct != null && <div>
        相对东财偏差 <b>{quality.max_deviation_pct}%</b>
        {tolerance != null && <> · 容差 {tolerance}% · 超过 {Number((tolerance * 4).toFixed(6))}% 判为冲突</>}
      </div>}
    </div>
    {last_date && <strong className={conflict ? "evidence-conflict" : undefined}>{quality?.verdict || "未校验"}</strong>}
  </div>;
}

function Evidence({ snapshot, conflict }: { snapshot: ChatStreamStockData; conflict: boolean }) {
  const { quote, evidence: data } = snapshot;
  const bar = snapshot.kline?.slice(-1)[0];
  const finance = data?.financials;
  const value = finance?.valuation;
  const quoteDay = quote?.as_of && new Date(quote.as_of).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
  return <div className="report-evidence">
    {quoteDay && bar && quoteDay !== bar.date && <p>报价日期为 {quoteDay}，日线截至 {bar.date}，两者并非同一交易日。</p>}
    <details open={conflict}>
      <summary>数据来源与校验{data && <span>{periods.map(([key, name]) =>
        name + (data[key]?.last_date ? data[key].data_quality?.verdict || "未校验" : "缺失")).join(" · ")}</span>}</summary>
      {data && <p>仅比对各周期最新一根 K 线的收盘价。以下为生成时的快照，盘中数值可能变化。</p>}
      {quote && <p>报价 · {quote.source || "来源未提供"} · {quote.as_of ? asOf(quote.as_of) + " 北京时间" : "时间未提供"}</p>}
      {data && periods.map(([key, name]) => <PeriodEvidence key={key} name={name} period={data[key] ?? {}} />)}
      {bar && bar.open != null && <p>日线行情 · {bar.date}　开 {bar.open}　高 {bar.high}　低 {bar.low}　收 {bar.close}</p>}
      {finance && <p>年报 · {finance.supported ? [finance.source, ...(finance.periods ?? []).map(item => item.date)].join(" · ") : "该标的不适用"}
        {finance.supported && !finance.periods?.length && " · 暂无数据"}</p>}
      {value?.date && <p>估值 · {finance?.source} · {value.date}　市盈率 TTM {value.pe_ttm ?? "—"}　市净率 MRQ {value.pb ?? "—"}</p>}
    </details>
  </div>;
}

interface Props {
  title: string;
  stock: string;
  symbol: string;
  createdAt?: string;
  answer: string;
  status: string;
  failure: string;
  snapshot: ChatStreamStockData | null;
  verification?: Verification;
  comparison?: ReportComparison | null;
  onAction?: () => void;
  onToggle?: () => void;
  onFollow?: () => void;
}

export default function ResearchReport({ title, stock, symbol, createdAt, answer, status, failure, snapshot, verification, comparison, onAction, onToggle, onFollow }: Props) {
  const checked = verification?.checked && verification.verdict === "pass";
  const data = snapshot?.evidence;
  const conflict = periods.some(([key]) => data?.[key]?.data_quality?.verdict === "冲突");
  const dataOnly = data?.mode === "data_only";
  // Keep the opened trace mounted when streamed Markdown gains its period headings.
  const tools = <div key="tools" className="report-tools">
    {!status && !failure && comparison && <ReportChanges comparison={comparison} />}
    <ResearchTrace steps={snapshot?.research_steps} verification={verification} active={!!status} />
  </div>;
  return <>
    <header>
      <div>
        <div className="report-meta">
          <strong>{dataOnly ? "行情核对报告" : "AI " + title}</strong>
          {createdAt && <time dateTime={createdAt}>生成于 {asOf(createdAt)} 北京时间</time>}
        </div>
        <div className="study-identity"><h2>{stock}</h2>{symbol && <span>{symbol}</span>}</div>
      </div>
      {onAction && <div>
        <Button type="text" icon={!status && <ReloadOutlined />} onClick={onAction}>{status ? "停止生成" : "重新分析"}</Button>
        <Button type="text" icon={<UpOutlined />} aria-label="收起报告" onClick={onToggle} />
      </div>}
    </header>
    {answer && conflict && !dataOnly
      ? <>{tools}<details className="report-original"><summary>历史报告存在来源冲突，展开查看未经复核的原文</summary><MarkdownView content={answer} /></details></>
      : <ReportBody text={answer} data={data}>{tools}</ReportBody>}
    {status && <div role="status"><Spin size="small" /> {status}</div>}
    {failure && <Alert type="warning" showIcon message={failure} />}
    {!status && !failure && <>
      {comparison === null && <ReportChanges comparison={null} />}
      {snapshot && <Evidence snapshot={snapshot} conflict={conflict} />}
      <footer>
        <span title={verification?.reason}>
          {dataOnly ? "来源冲突，未调用 AI" : conflict ? "历史结论需复核" : !verification ? "无核对记录" : checked ? <><CheckCircleOutlined /> AI 已核对回答</> : verification.revised ? "AI 已修正回答"
            : verification?.checked ? "回答仍需复核" : "AI 未完成核对"}
        </span>
        {onFollow && <Button type="primary" shape="round" onClick={onFollow}>继续追问 <ArrowRightOutlined /></Button>}
      </footer>
    </>}
  </>;
}
