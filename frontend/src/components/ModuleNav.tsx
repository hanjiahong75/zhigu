import type { ReactNode } from "react";
import { NavLink, useNavigate } from "react-router-dom";
import { CommentOutlined, HistoryOutlined, EyeOutlined, LineChartOutlined,
  StarOutlined, PieChartOutlined, WalletOutlined, ReadOutlined, FormOutlined, SearchOutlined } from "@ant-design/icons";
import { useChat } from "../api/ChatContext";

const items = [
  { path: "/home", label: "AI 助手", icon: <CommentOutlined /> },
  { path: "/market", label: "行情", icon: <LineChartOutlined /> },
  { path: "/watchlist", label: "自选", icon: <StarOutlined /> },
  { path: "/funds", label: "基金", icon: <PieChartOutlined /> },
  { path: "/holdings", label: "持仓", icon: <WalletOutlined /> },
  { path: "/news", label: "资讯", icon: <ReadOutlined /> },
];

interface Props {
  panel: "history" | "live" | null;
  unread: boolean;
  onHistory: () => void;
  onLive: () => void;
  onSearch: () => void;
  children: ReactNode;
}

export default function ModuleNav({ panel, onHistory, onLive, onSearch, unread, children }: Props) {
  const { threads, newThread, loadThread, setInput, loading } = useChat();
  const navigate = useNavigate();
  const recent = threads.reduce<typeof threads[number] | null>((last, item) =>
    !last || item.updated_at > last.updated_at ? item : last, null);

  return (
    <aside className="desk-rail">
      <div className="rail-top">
        <NavLink to="/home" className="rail-brand" title="知股">
          <svg viewBox="0 0 32 32" aria-hidden="true" fill="currentColor">
            <path d="M2 23 9 11a3 3 0 0 1 5 3l-6.9 12A3 3 0 0 1 2 23Zm9 0L21.6 4.5a3 3 0 0 1 5.2 3L16 26a3 3 0 1 1-5-3Zm9.7 0 4.3-7.5a3 3 0 1 1 5.2 3L26 26a3 3 0 1 1-5.3-3Z" />
          </svg>知股
        </NavLink>
        <button type="button" title="新建对话" aria-label="新建对话" disabled={loading}
          onClick={() => { newThread(); setInput(""); navigate("/home"); }}><FormOutlined /></button>
      </div>
      <button type="button" className="rail-search" title="搜索股票" aria-label="搜索股票" aria-haspopup="dialog"
        aria-keyshortcuts="Control+k Meta+k" onClick={onSearch}>
        <SearchOutlined /><span>搜索股票</span><kbd>{navigator.platform.includes("Mac") ? "⌘ K" : "Ctrl K"}</kbd>
      </button>
      <nav aria-label="主要功能">
        {items.map(item => <NavLink key={item.path} className="rail-link" title={item.label} to={item.path}>
          {item.icon}{item.label}
        </NavLink>)}
      </nav>
      <div className="rail-group">
        <button type="button" className="rail-link" title="历史" onClick={onHistory} aria-expanded={panel === "history"}>
          <HistoryOutlined />历史
        </button>
        <button type="button" className="rail-link" title="盯盘" onClick={onLive} aria-expanded={panel === "live"}>
          <EyeOutlined />盯盘{unread && <i className="rail-dot" aria-label="有新盯盘建议" />}
        </button>
      </div>
      {recent && <div className="rail-group rail-recent">
        <span>继续研究</span>
        <button type="button" disabled={loading} title={recent.title}
          onClick={() => { loadThread(recent.id); navigate("/home"); }}>{recent.title || "最近对话"}</button>
      </div>}
      <div className="rail-bottom">{children}</div>
    </aside>
  );
}
