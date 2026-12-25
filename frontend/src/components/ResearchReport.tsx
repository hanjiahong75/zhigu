import { Alert, Button, Spin } from "antd";
import { ArrowRightOutlined, CheckCircleOutlined, ReloadOutlined, UpOutlined } from "@ant-design/icons";
import type { ChatStreamStockData, ReportEvidence, ReportPeriod, Verification } from "../api/client";
import MarkdownView from "./MarkdownView";
import "./research-report.css";

const periods = [["day", "日线"], ["week", "周线"], ["month", "月线"]] as const;
const headings = ["综合判断", "日线", "周线", "月线", "技术面", "基本面", "风险提示"];
const amount = (value?: number | null) => value == null ? "—" : (value / 1e8).toFixed(2) + " 亿";
const asOf = (time: string) => new Date(time).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });

function Trend({ data }: { data?: ReportPeriod }) {
  const values = data?.recent_5?.map(bar => bar.close);
  if (!values || values.length < 2 || !values.every(Number.isFinite) || data?.data_quality?.verdict === "冲突") return null;
  const low = Math.min(...values);
  const range = Math.max(...values) - low;
  const points = values.map((v, i) => [2 + i * 72 / (values.length - 1), range ? 24 - (v - low) / range * 20 : 14]);
  return <svg viewBox="0 0 76 28" width="76" height="28" role="img" aria-label={"近五期收盘价 " + values.join("、")}>
    <polyline fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" points={points.join(" ")} />
    <circle cx="74" cy={points[points.length - 1][1]} r="2" fill="currentColor" />
  </svg>;
}

function ReportBody({ text, data }: { text: string; data?: ReportEvidence }) {
  const sections = text.trim().split(/^##[ \t]+/m);
  const intro = sections.shift();
  const titles = sections.map(part => part.split("\n", 1)[0].trim());
  // Keep all prose intact if the model changes the format, including after a revision.
  if (sections.length < 4 || titles.some((t, i) => t !== headings[i])) {
    return <MarkdownView content={text} />;
  }
  const bodies = sections.map(part => part.split("\n").slice(1).join("\n").trim());
  const tech = data?.daily_indicators;
  const year = data?.financials.periods.slice(-1)[0];
  return <>
    {intro && <MarkdownView content={intro} />}
    <div className="report-lead"><MarkdownView content={bodies[0]} /></div>
    <div className="period-readings">
      {periods.map(([key, title], i) => {
        const period = data?.[key];
        return <section key={key}>
          <div className="period-title"><h3>{title}</h3><Trend data={period} /></div>
          {period && <small>{period.last_date ? "截至 " + period.last_date : "暂无行情"}
            {period.data_quality?.verdict === "冲突" && <em>来源冲突</em>}
          </small>}
          <MarkdownView content={period && !period.last_date ? "该周期缺少行情，暂不判断走势。"
            : period?.data_quality?.verdict === "冲突" ? "收盘数据存在分歧，暂不判断走势。" : bodies[i + 1]} />
        </section>;
      })}
    </div>
    {bodies.slice(4).map((body, i) => <section key={titles[i + 4]} className={i === 2 ? "report-risk" : "report-topic"}>
      <h3>{titles[i + 4]}</h3>
      {i === 0 && tech && Object.keys(tech).length > 0 && <div className="report-values">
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

function Evidence({ snapshot }: { snapshot: ChatStreamStockData }) {
  const { quote, evidence: data } = snapshot;
  const bar = snapshot.kline?.slice(-1)[0];
  const finance = data?.financials;
  const value = finance?.valuation;
  const conflicts = periods.filter(([key]) => data?.[key].data_quality?.verdict === "冲突");
  const quoteDay = quote?.as_of && new Date(quote.as_of).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
  return <div className="report-evidence">
    {conflicts.length > 0 && <p>{conflicts.map(([, name]) => name).join("、")}数据源存在冲突，相关结论需复核。</p>}
    {quoteDay && bar && quoteDay !== bar.date && <p>报价日期为 {quoteDay}，日线截至 {bar.date}，两者并非同一交易日。</p>}
    <details>
      <summary>数据来源与校验</summary>
      {quote && <p>报价 · {quote.source || "来源未提供"} · {quote.as_of ? asOf(quote.as_of) + " 北京时间" : "时间未提供"}</p>}
      {data && periods.map(([key, name]) => {
        const { last_date, source, data_quality: quality } = data[key];
        return <p key={key}>{name} · {last_date ? [source, last_date, quality?.verdict || "未校验", quality?.reason].filter(Boolean).join(" · ") : "暂无行情"}</p>;
      })}
      {bar && <p>日线行情 · {bar.date}　开 {bar.open}　高 {bar.high}　低 {bar.low}　收 {bar.close}</p>}
      {finance && <p>年报 · {finance.supported ? [finance.source, ...finance.periods.map(item => item.date)].join(" · ") : "该标的不适用"}
        {finance.supported && !finance.periods.length && " · 暂无数据"}</p>}
      {value?.date && <p>估值 · {finance?.source} · {value.date}　市盈率 TTM {value.pe_ttm ?? "—"}　市净率 MRQ {value.pb ?? "—"}</p>}
    </details>
  </div>;
}

interface Props {
  title: string;
  stock: string;
  answer: string;
  status: string;
  failure: string;
  snapshot: ChatStreamStockData | null;
  verification?: Verification;
  onAction?: () => void;
  onToggle?: () => void;
  onFollow?: () => void;
}

export default function ResearchReport({ title, stock, answer, status, failure, snapshot, verification, onAction, onToggle, onFollow }: Props) {
  const checked = verification?.checked && verification.verdict === "pass";
  return <>
    <header>
      <div className="report-title"><h2><span>AI</span> {title}</h2><span>{stock}</span></div>
      {onAction && <div>
        <Button type="text" icon={!status && <ReloadOutlined />} onClick={onAction}>{status ? "停止生成" : "重新分析"}</Button>
        <Button type="text" icon={<UpOutlined />} aria-label="收起报告" onClick={onToggle} />
      </div>}
    </header>
    {answer && <ReportBody text={answer} data={snapshot?.evidence} />}
    {status && <div role="status"><Spin size="small" /> {status}</div>}
    {failure && <Alert type="warning" showIcon message={failure} />}
    {!status && !failure && <>
      {snapshot && <Evidence snapshot={snapshot} />}
      <footer>
        <span title={verification?.reason}>
          {!verification ? "无核对记录" : checked ? <><CheckCircleOutlined /> AI 已核对回答</> : verification.revised ? "AI 已修正回答"
            : verification?.checked ? "回答仍需复核" : "AI 未完成核对"}
        </span>
        {onFollow && <Button type="primary" shape="round" onClick={onFollow}>继续追问 <ArrowRightOutlined /></Button>}
      </footer>
    </>}
  </>;
}
