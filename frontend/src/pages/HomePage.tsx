import { Typography, Spin, Input } from "antd";
import { ArrowUpOutlined, StopOutlined, RobotOutlined, UserOutlined } from "@ant-design/icons";
import { Button, Tag } from "antd";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import ThreadSidebar from "../components/ThreadSidebar";
import ChatStockCard from "../components/ChatStockCard";
import LiveMarketPanel from "../components/LiveMarketPanel";
import MarkdownView from "../components/MarkdownView";
import ResearchTrace from "../components/ResearchTrace";
import { useChat } from "../api/ChatContext";
import { useIsMobile } from "../hooks/useIsMobile";
import ResearchEntry, { type SelectStock } from "../components/ResearchEntry";

const { Text } = Typography;

export default function HomePage({ onSelect }: { onSelect: SelectStock }) {
  const {
    messages, input, setInput, loading, streamStatus, handleSend, stopGeneration, threadLoad, loadThread, newThread,
  } = useChat();
  const listRef = useRef<HTMLDivElement>(null);
  const followReply = useRef(true);
  useLayoutEffect(() => { followReply.current = true; }, [messages.length]);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (list && followReply.current) list.scrollTop = list.scrollHeight;
  }, [messages, streamStatus]);
  const isMobile = useIsMobile();
  // Desktop panels live in AppLayout so they remain accessible across modules.
  const [threadsOpen, setThreadsOpen] = useState(false);
  const [liveOpen, setLiveOpen] = useState(false);

  useEffect(() => {
    setThreadsOpen(false);
    setLiveOpen(false);
  }, [isMobile]);

  if (threadLoad) return <section className="thread-recovery">
    {threadLoad.error ? <>
      <p role="alert">{threadLoad.error}</p>
      <Button shape="round" type="primary" onClick={() => loadThread(threadLoad.id)}>重新加载对话</Button>
      <Button shape="round" type="text" onClick={newThread}>新建对话</Button>
    </> : <p role="status"><Spin size="small" /> 正在加载对话…</p>}
  </section>;
  if (!isMobile && !messages.length && !loading) return <ResearchEntry onSelect={onSelect} />;

  const toggleThreads = () => {
    const next = !threadsOpen;
    setThreadsOpen(next);
    if (next && isMobile) setLiveOpen(false);
  };

  const toggleLive = () => {
    const next = !liveOpen;
    setLiveOpen(next);
    if (next && isMobile) setThreadsOpen(false);
  };

  const suggestions = [
    "茅台现在怎么样？",
    "我的持仓风险如何？",
    "半导体板块怎么看？",
    "帮我看一下 300308 的买卖信号",
  ];

  const fmtTime = (iso?: string) => {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    return d.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  };

  return (
    <div style={{ flex: 1, display: "flex", overflow: "hidden", position: "relative" }}>
      {/* Left: Thread sidebar */}
      {isMobile && <ThreadSidebar collapsed={!threadsOpen} onToggle={toggleThreads} />}

      {/* Center: Chat conversation */}
      <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, overflow: "hidden" }}>
        {/* Chat messages — scrollable */}
        <div className="desk-messages" ref={listRef} onScroll={({ currentTarget: list }) => {
          followReply.current = list.scrollHeight - list.scrollTop - list.clientHeight < 48;
        }} style={{
          flex: 1, overflow: "auto", padding: "12px 24px",
          display: "flex", flexDirection: "column", gap: 12,
        }}>
          {messages.length === 0 && !loading && (
            <div style={{ textAlign: "center", color: "var(--text-muted)", fontSize: 13, marginTop: 40, lineHeight: "22px" }}>
              <div style={{ fontSize: 40, marginBottom: 12 }}>🤖</div>
              <div>我是知股，你的AI投研助手</div>
            <div style={{ marginTop: 8, fontSize: 11 }}>
              试着问我："茅台现在怎么样？" "我的持仓风险如何？" "半导体板块怎么看？"
            </div>
            <div style={{ marginTop: 16, display: "flex", flexDirection: "column", gap: 8, alignItems: "center" }}>
              {suggestions.map((s) => (
                <Button key={s} size="small" onClick={() => handleSend(s)} style={{ borderRadius: 16, maxWidth: 360 }}>
                  {s}
                </Button>
              ))}
            </div>
          </div>
          )}
          {messages.map((msg, index) => !msg.content && !msg.stock_data?.research_steps?.length && msg.role === "assistant" ? null : (
            <div
              key={msg.clientId ?? msg.id}
              className={msg.role === "user" ? "chat-bubble-user" : "chat-bubble-assistant"}
              style={{
                display: "flex", gap: 10,
                flexDirection: msg.role === "user" ? "row-reverse" : "row",
              }}
            >
              <div style={{
                width: 30, height: 30, borderRadius: "50%", flexShrink: 0,
                background: msg.role === "user" ? "#1677ff" : "#52c41a",
                display: "flex", alignItems: "center", justifyContent: "center",
              }}>
                {msg.role === "user"
                  ? <UserOutlined style={{ color: "#fff", fontSize: 14 }} />
                  : <RobotOutlined style={{ color: "#fff", fontSize: 14 }} />}
              </div>
              <div style={{ maxWidth: "95%", minWidth: 0 }}>
                {msg.role === "assistant" && (msg.stock_data as any)?.source === "realtime" && (
                  <div style={{ marginBottom: 4, display: "flex", gap: 6, alignItems: "center" }}>
                    <Tag color="orange" style={{ margin: 0 }}>⚠ 实时更新</Tag>
                    {(msg.stock_data as any)?.signal_update && (
                      <Text style={{ fontSize: 11, color: "var(--text-muted)" }}>
                        {((msg.stock_data as any).signal_update.old_rating || "观望")} → {(msg.stock_data as any).signal_update.new_rating}
                      </Text>
                    )}
                  </div>
                )}
                <div style={{
                  padding: "10px 16px", borderRadius: 12,
                  background: msg.role === "user" ? "var(--bubble-user-bg)" : "var(--bubble-ai-bg)",
                  border: msg.role === "user" ? "1px solid var(--bubble-user-border)" : "1px solid var(--bubble-ai-border)",
                  fontSize: 15, lineHeight: 1.65, color: "var(--bubble-ai-text)",
                  display: msg.role === "assistant" ? "block" : "inline-block", maxWidth: "100%",
                }}>
                  {msg.role === "assistant"
                    ? <>
                      <ResearchTrace id={"trace-" + (msg.clientId ?? msg.id)} steps={msg.stock_data?.research_steps}
                        active={loading && index === messages.length - 1} verification={msg.verification ?? msg.stock_data?.verification} />
                      {msg.content && <MarkdownView content={msg.content} variant="chat"
                        traceId={"trace-" + (msg.clientId ?? msg.id)} steps={msg.stock_data?.research_steps} />}
                    </>
                    : <Text style={{ color: "var(--bubble-user-text)" }}>{msg.content}</Text>}
                </div>
                <div style={{
                  fontSize: 10, color: "var(--text-muted)", marginTop: 2,
                  textAlign: msg.role === "user" ? "right" : "left",
                }}>
                  {fmtTime(msg.created_at)}
                  {msg.role === "assistant" && msg.verification?.checked && (
                    <Tag
                      color={msg.verification.verdict === "pass" ? "green" : "gold"}
                      style={{ margin: "0 0 0 6px", fontSize: 10, lineHeight: "15px", padding: "0 4px" }}
                    >
                      {msg.verification.verdict === "pass" ? "已通过反方验证"
                        : msg.verification.revised ? "AI 已修正回答" : "回答仍需复核"}
                    </Tag>
                  )}
                </div>
                {msg.role === "assistant" && msg.stock_data?.kline && msg.stock_data?.quote && (
                  <ChatStockCard
                    compact={!isMobile}
                    stockCode={msg.stock_data.stock_code || msg.stock_code}
                    stockName={msg.stock_data.stock_name || msg.stock_name}
                    market={msg.stock_data.market || "sz"}
                    quote={msg.stock_data.quote}
                    initialKline={msg.stock_data.kline}
                    initialIndicators={msg.stock_data.indicators || null}
                  />
                )}
              </div>
            </div>
          ))}
          {streamStatus && (
            <div role="status" style={{ display: "flex", gap: 10, alignItems: "center", color: "var(--text-muted)" }}>
              <Spin size="small" /> {streamStatus}
            </div>
          )}
        </div>

        {/* Input bar */}
        <div className="desk-composer" style={{
          padding: "10px 24px", borderTop: "1px solid var(--border-color)",
          background: "var(--bg-secondary)", flexShrink: 0,
          display: "flex", gap: 8, alignItems: "center",
        }}>
          <div className="reply-field">
            <Input.TextArea autoFocus={!isMobile && loading} autoSize={{ minRows: 1, maxRows: 5 }} value={input} onChange={e => setInput(e.target.value)}
              variant="borderless" placeholder="继续提问…" aria-label="继续提问"
              onKeyDown={e => {
                if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
                e.preventDefault();
                if (!loading) handleSend();
              }} />
            <Button shape="circle" aria-label={loading ? "停止生成" : "发送"} title={loading ? "停止生成" : "发送 · Enter"}
              disabled={!loading && !input.trim()} icon={loading ? <StopOutlined /> : <ArrowUpOutlined />}
              onClick={loading ? stopGeneration : () => handleSend()} />
          </div>
        </div>
      </div>

      {/* Right: live quotes + signals */}
      {isMobile && <LiveMarketPanel expanded={liveOpen} onToggle={toggleLive} />}

      {/* Phone: tap the dimmed area to dismiss whichever drawer is open */}
      {isMobile && (threadsOpen || liveOpen) && (
        <div
          className="drawer-backdrop"
          onClick={() => { setThreadsOpen(false); setLiveOpen(false); }}
        />
      )}
    </div>
  );
}
