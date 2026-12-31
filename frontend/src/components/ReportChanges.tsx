import { DownOutlined, SwapOutlined } from "@ant-design/icons";
import { Link } from "react-router-dom";
import type { ReportComparison } from "../api/client";
import MarkdownView from "./MarkdownView";

const time = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", dateStyle: "medium", timeStyle: "short", hour12: false,
});
const amount = new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
const number = (v: number | null) => v == null ? "—" : amount.format(v);

export default function ReportChanges({ comparison }: { comparison: ReportComparison | null }) {
  if (!comparison) return <p className="change-baseline">暂无更早的同标的报告，下次分析将与本次对照。</p>;
  const { previous, current, metrics, changes, new_risks: risks, note } = comparison;
  const comparable = metrics.filter(row => row.delta != null);
  const count = comparable.filter(row => row.delta !== 0).length;
  const summary = count ? count + " 项指标变化" : comparable.length ? "可比指标持平" : "日线暂不可比";

  return <details className="report-changes">
    <summary>
      <SwapOutlined /><strong>与上次相比</strong>
      <span>{summary}</span>
      {risks.length > 0 && <b>新增 {risks.length} 项风险提示</b>}
      <DownOutlined />
    </summary>
    <div className="change-content">
      {risks.length > 0 && <div className="change-alert"><strong>新增技术风险</strong>　{risks.join("，")}。</div>}
      {changes.map(item => <div key={item}>{item}</div>)}
      <div className="change-pair">
        {[previous, current].map((entry, i) => <section key={i}>
          <strong>{i ? "本次" : "上次"}</strong>
          <time dateTime={entry.at}>{time.format(new Date(entry.at))}</time>
          <MarkdownView content={entry.conclusion || "未能单独提取综合判断，请查看报告原文。"} />
          {entry.risk && <div className="change-risk"><small>报告风险提示</small><MarkdownView content={entry.risk} /></div>}
        </section>)}
      </div>
      {metrics.length > 0 && <table aria-label="两次报告的日线指标">
        <thead><tr><th>日线指标</th><th>上次</th><th>本次</th><th>差值</th></tr></thead>
        <tbody>{metrics.map(row => <tr key={row.label}>
          <th scope="row">{row.label}</th><td>{number(row.before)}</td><td>{number(row.after)}</td>
          <td>{row.delta != null && row.delta > 0 ? "+" : ""}{number(row.delta)}</td>
        </tr>)}</tbody>
      </table>}
      <p>{[previous, current].map(e => [e.source, e.date].filter(Boolean).join(" · ") || "无日线日期").join(" → ")}　{note}</p>
      <p>按两次快照比较 MA5 与 MA20 的位置、MACD 柱正负及 RSI14 的 30 / 70 边界。缺值不判定，时间为北京时间。</p>
      <Link to={"/home/reports/" + comparison.previous_id}>查看上次完整报告 →</Link>
    </div>
  </details>;
}
