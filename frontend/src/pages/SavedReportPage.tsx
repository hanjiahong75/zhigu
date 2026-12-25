import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { Alert, Button, Skeleton } from "antd";
import { LeftOutlined, LineChartOutlined } from "@ant-design/icons";
import { getSavedReport, type SavedReport } from "../api/client";
import { useChat } from "../api/ChatContext";
import ResearchReport from "../components/ResearchReport";
import type { SelectStock } from "../components/StockSearch";

export default function SavedReportPage({ onSelect }: { onSelect: SelectStock }) {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const { loadThread, loading } = useChat();
  const [report, setReport] = useState<SavedReport>();
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    getSavedReport(id, controller.signal).then(setReport).catch(err => {
      if (!controller.signal.aborted) setError(err instanceof TypeError ? "网络连接失败，请稍后重试。" : err.message);
    });
    return () => controller.abort();
  }, [id]);

  const { stock_code: code, stock_name: name, market } = report?.stock_data ?? {};
  return <div className="stock-scroll">
    <article className="stock-study saved-report">
      <header>
        <button className="study-back" type="button" onClick={() => navigate("/home", { replace: true })}>
          <LeftOutlined /> 返回首页
        </button>
        {code && market && <Button shape="round" icon={<LineChartOutlined />}
          onClick={() => onSelect(code, name || code, market)}>查看最新行情</Button>}
      </header>
      {error ? <Alert type="warning" showIcon message={error} /> : !report ? <Skeleton active /> :
        <section className="study-report" aria-label="已保存的投研报告">
          <time dateTime={report.created_at}>生成于 {new Date(report.created_at).toLocaleString("zh-CN", {
            timeZone: "Asia/Shanghai", hour12: false,
          })} 北京时间</time>
          <ResearchReport title="投研报告" stock={[name, market?.toUpperCase(), code].filter(Boolean).join(" · ")}
            answer={report.content} status="" failure="" snapshot={report.stock_data}
            verification={report.verification}
            onFollow={!loading ? () => { loadThread(report.thread_id); navigate("/home"); } : undefined} />
        </section>}
    </article>
  </div>;
}
