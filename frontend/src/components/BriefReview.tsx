import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Button } from "antd";
import { StopOutlined } from "@ant-design/icons";
import { sendChatMessageStream, type BriefRequest } from "../api/client";
import { useChat } from "../api/ChatContext";
import MarkdownView from "./MarkdownView";
import "./briefReview.css";

export default function BriefReview({ report }: { report: BriefRequest }) {
  const news = report.kind === "news";
  const fund = report.kind === "fund";
  const hint = fund ? "仅诊断 " + report.code + " 的公开净值与持仓，每次调用一次 DeepSeek。"
    : news ? "仅根据标题和摘要解读，每次调用一次 DeepSeek。"
    : "每次解读调用一次 DeepSeek，仅发送名称、分类、占比及统计指标。";
  const { loadThreads, loadThread, loading } = useChat();
  const navigate = useNavigate();
  const request = useRef<AbortController | null>(null);
  const [status, setStatus] = useState("");
  const [answer, setAnswer] = useState("");
  const [error, setError] = useState("");
  const [conversation, setConversation] = useState("");
  useEffect(() => () => request.current?.abort(), []);

  async function review() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setStatus(fund ? "正在读取基金资料…" : news ? "正在阅读资讯…" : "正在汇总持仓…");
    setAnswer("");
    setError("");
    setConversation("");
    try {
      const title = fund ? "基金诊断 · " + report.code : news ? "解读资讯 · " + report.title : "解读我的持仓风险";
      await sendChatMessageStream(title, "", {
        onStatus: setStatus,
        onDelta: chunk => { setStatus("正在解读…"); setAnswer(prev => prev + chunk); },
        onError: setError,
        onDone: info => {
          if (!info.content) return setError("未收到完整解读，请稍后重试。");
          setAnswer(info.content);
          setConversation(info.thread_id || "");
          loadThreads();
        },
      }, controller.signal, report);
    } catch {
      setError(controller.signal.aborted ? "已停止生成。" : "解读中断，请稍后重试。");
    } finally {
      request.current = null;
      setStatus("");
    }
  }

  return <div className="brief-review">
    <div className="brief-actions">
      <span role="status">{status || (conversation ? "已保存至对话历史" : hint)}</span>
      {conversation && <Button type="link" disabled={loading} onClick={() => {
        loadThread(conversation);
        navigate("/home");
      }}>继续追问</Button>}
      {status ? <Button onClick={event => { if (event.detail < 2) request.current?.abort(); }} icon={<StopOutlined />}>停止生成</Button>
        : <Button type={conversation ? "default" : "primary"} onClick={event => { if (event.detail < 2) review(); }}>{conversation ? "重新解读" : fund ? "AI 诊断" : "AI 解读"}</Button>}
    </div>
    {answer && <MarkdownView content={answer} className="brief-answer" />}
    {error && <p role="alert">{error}</p>}
  </div>;
}
