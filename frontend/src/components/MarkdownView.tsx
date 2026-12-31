import { memo } from "react";
import type { Element, ElementContent, Root } from "hast";
import type { ResearchStep } from "../api/client";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeSanitize from "rehype-sanitize";
import "./MarkdownView.css";

interface Props {
  content: string;
  variant?: "chat" | "analysis";
  className?: string;
  traceId?: string;
  steps?: ResearchStep[];
}

const chatComponents: Components = {
  table: ({ node, ...props }) => <div className="chat-table"><table {...props} /></div>,
  button: ({ node, ...props }) => <button {...props} onClick={event => {
    const { name, value } = event.currentTarget;
    const trace = document.getElementById(name);
    if (!(trace instanceof HTMLDetailsElement)) return;
    trace.open = true;
    const item = trace.querySelectorAll("li")[Number(value)];
    item?.focus({ preventScroll: true });
    item?.scrollIntoView({ block: "center" });
  }} />,
};

const toolNames = new Map(Object.entries({
  search_stock: "股票检索", get_stock_quote: "实时行情", get_kline_data: "历史 K 线",
  get_technical_indicators: "技术指标", get_market_overview: "市场指数", get_watchlist: "自选股",
  get_portfolio: "持仓信息", get_portfolio_risk: "持仓风险", retrieve_stock_memories: "历史分析",
  search_stock_news: "个股新闻与公告", get_financial_data: "财务数据", get_industry_pe: "行业市盈率",
  search_global_stock: "海外股票检索", get_global_quote: "海外行情", get_global_kline: "海外 K 线",
  get_global_indicators: "海外技术指标", get_strategy_signal: "综合策略信号",
}));

// Translate citations only in rendered prose. Keep code, links and stored messages intact.
function sourceLabels({ steps, traceId }: Pick<Props, "steps" | "traceId">) {
  const canLocate = traceId && steps && (!steps.length || steps.some(step => step.tool));
  return function visit(parent: Root | Element) {
    for (let i = parent.children.length - 1; i >= 0; i--) {
      const node = parent.children[i];
      if (node.type === "element" && !["a", "code", "pre"].includes(node.tagName)) visit(node);
      if (node.type !== "text" || !node.value.includes("来源")) continue;
      const parts: ElementContent[] = [];
      let offset = 0;
      for (const match of node.value.matchAll(/\[来源\s*[:：]\s*([\w# ,，、]+)\]/g)) {
        const tools = match[1].trim().split(/[ ,，、]+/);
        if (!tools.some(token => toolNames.has(token.split("#")[0]) || token.includes("#"))) continue;
        parts.push({ type: "text", value: node.value.slice(offset, match.index) });
        for (const token of tools) {
          const name = token.split("#")[0];
          const title = toolNames.get(name) ?? name;
          const hits = steps?.flatMap((step, i) => step.tool === name &&
            (token === name || token === step.ref) ? [i] : []) ?? [];
          if (!canLocate || hits.length !== 1) {
            const reason = !canLocate ? "" : hits.length > 1 ? " · 多次查询，未指定记录"
              : token.includes("#") ? " · 编号不匹配" : " · 本轮无调用记录";
            parts.push({ type: "text", value: "〔来源：" + title + reason + "〕" });
            continue;
          }
          const index = hits[0];
          const step = steps![index];
          const note = { ok: "", empty: " · 暂无数据", error: " · 失败", conflict: " · 冲突",
            unchecked: " · 未校验", warning: " · 需留意" }[step.state];
          parts.push({ type: "element", tagName: "button", properties: {
            type: "button", className: ["trace-link"], name: traceId, value: String(index),
            title: "第 " + (index + 1) + " 项 · " + step.detail,
          }, children: [{ type: "text", value: "〔" + step.label + " · " + (index + 1) + note + "〕" }] });
        }
        offset = match.index + match[0].length;
      }
      if (offset) parent.children.splice(i, 1, ...parts, { type: "text", value: node.value.slice(offset) });
    }
  };
}

function MarkdownView({ content, variant = "chat", className, steps, traceId }: Props) {
  const isAnalysis = variant === "analysis";
  return (
    <div className={isAnalysis ? className : ["chat-markdown", className].filter(Boolean).join(" ")}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeSanitize, [sourceLabels, { steps, traceId }]]}
        components={isAnalysis ? {
          h1: (p) => <h1 style={{ fontSize: 20, margin: "12px 0 6px" }} {...p} />,
          h2: (p) => <h2 style={{ fontSize: 18, margin: "20px 0 10px" }} {...p} />,
          h3: (p) => (
            <h3
              style={{
                color: "#1677ff",
                fontSize: 16,
                margin: "16px 0 8px",
                borderBottom: "1px solid #e8f4ff",
                paddingBottom: 6,
              }}
              {...p}
            />
          ),
          p: (p) => <p style={{ margin: "6px 0" }} {...p} />,
          table: (p) => (
            <table
              style={{
                width: "100%",
                borderCollapse: "collapse",
                margin: "12px 0",
                fontSize: 13,
              }}
              {...p}
            />
          ),
          th: (p) => (
            <th
              style={{ border: "1px solid #e8f4ff", padding: 4, background: "#f5faff", textAlign: "left" }}
              {...p}
            />
          ),
          td: (p) => <td style={{ border: "1px solid #eee", padding: 4 }} {...p} />,
          ul: (p) => <ul style={{ margin: "6px 0", paddingLeft: 20 }} {...p} />,
          ol: (p) => <ol style={{ margin: "6px 0", paddingLeft: 20 }} {...p} />,
          li: (p) => <li style={{ margin: "2px 0" }} {...p} />,
          code: (p) => (
            <code
              style={{ background: "#f5f5f5", borderRadius: 4, padding: "1px 5px", fontSize: "0.92em" }}
              {...p}
            />
          ),
          pre: (p) => (
            <pre
              style={{ background: "#f5f5f5", borderRadius: 8, padding: 12, overflowX: "auto", fontSize: 12 }}
              {...p}
            />
          ),
          blockquote: (p) => (
            <blockquote
              style={{ margin: "6px 0", paddingLeft: 12, borderLeft: "3px solid #e8f4ff", color: "#666" }}
              {...p}
            />
          ),
        } : chatComponents}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}

export default memo(MarkdownView);
