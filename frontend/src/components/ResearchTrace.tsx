import { DownOutlined, NodeIndexOutlined } from "@ant-design/icons";
import type { ResearchStep, Verification } from "../api/client";
import "./research-trace.css";

const labels = {
  ok: "已获取", empty: "暂无数据", warning: "需留意", unchecked: "未校验", conflict: "来源冲突", error: "查询失败",
};
const beijing = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", dateStyle: "medium", timeStyle: "medium", hour12: false,
});

function displayDetail(text: string) {
  return text.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)/g,
    value => beijing.format(new Date(value)) + " 北京时间");
}

interface Props {
  steps?: ResearchStep[];
  verification?: Verification;
  active?: boolean;
  id?: string;
}

export default function ResearchTrace({ steps, verification, active, id }: Props) {
  if (!steps?.length) return null;
  const issues = steps.filter(s => s.state !== "ok").length;
  const review = verification?.revised ? "AI 已修改回答，未进行二次核对"
    : verification?.checked ? verification.verdict === "pass" ? "AI 已核对回答，仍需自行核实" : "AI 提出疑点，回答仍需复核"
    : verification?.reason;
  return <details className="research-trace" id={id}>
    <summary>
      <NodeIndexOutlined />
      <strong>投研过程</strong>
      <span>{steps.length} 项{active && " · " + steps[steps.length - 1].label}</span>
      {issues > 0 && <span className="trace-attention">{issues} 项需留意</span>}
      <DownOutlined />
    </summary>
    <ol>
      {steps.map((step, index) => <li key={index} tabIndex={-1} data-state={step.state} data-tool={step.tool}>
        <span className="trace-index">{index + 1}</span>
        <strong>{step.recheck && "复查 · "}{step.label}</strong>
        {step.detail !== labels[step.state] && <span className="trace-detail">{displayDetail(step.detail)}</span>}
        <span className="trace-state">{labels[step.state]}</span>
      </li>)}
    </ol>
    {!active && review && <div className="trace-review">{review}</div>}
  </details>;
}
