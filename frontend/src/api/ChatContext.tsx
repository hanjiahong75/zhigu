import { useAuth } from "./auth";
import { createContext, useContext, useState, useEffect, useRef, type ReactNode } from "react";
import { App } from "antd";
import {
  sendChatMessageStream, getChatThreads, getChatThreadMessages,
  updateChatThread, deleteChatThread,
} from "./client";
import type { ChatStreamStockData, Verification } from "./client";

interface ChatMsg {
  id: number;
  clientId?: number;
  role: string;
  content: string;
  stock_code: string;
  stock_name: string;
  stock_data?: ChatStreamStockData | null;
  verification?: Verification;
  created_at: string;
}

export interface Thread {
  id: string;
  title: string;
  pinned?: boolean;
  updated_at: string;
  last_message: string;
}

interface ContextMenuState {
  visible: boolean;
  x: number;
  y: number;
  threadId: string;
}

interface ChatContextType {
  messages: ChatMsg[];
  input: string;
  setInput: (v: string) => void;
  loading: boolean;
  threadId: string;
  setThreadId: (v: string) => void;
  threads: Thread[];
  contextMenu: ContextMenuState;
  setContextMenu: (v: ContextMenuState) => void;
  renameModal: { visible: boolean; threadId: string; title: string };
  setRenameModal: (v: { visible: boolean; threadId: string; title: string }) => void;
  searchRefresh: number;
  setSearchRefresh: (v: number | ((n: number) => number)) => void;
  loadThreads: () => Promise<void>;
  threadLoad: { id: string; error?: string } | null;
  loadThread: (tid: string) => Promise<void>;
  newThread: () => void;
  handlePin: () => Promise<void>;
  handleRename: () => void;
  confirmRename: () => Promise<void>;
  handleDelete: () => Promise<void>;
  handleSend: (value?: string) => Promise<void>;
  streamStatus: string;
  stopGeneration: () => void;
  contextMenuRef: React.RefObject<HTMLDivElement | null>;
}

const ChatContext = createContext<ChatContextType>(null!);

export function ChatProvider({ children }: { children: ReactNode }) {
  const { modal, message: msg } = App.useApp();
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [threadId, setThreadId] = useState("");
  const [threads, setThreads] = useState<Thread[]>([]);
  const [contextMenu, setContextMenu] = useState<ContextMenuState>({ visible: false, x: 0, y: 0, threadId: "" });
  const [renameModal, setRenameModal] = useState<{ visible: boolean; threadId: string; title: string }>({ visible: false, threadId: "", title: "" });
  const [searchRefresh, setSearchRefresh] = useState(0);
  const [streamStatus, setStreamStatus] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  const historyRequest = useRef(0);
  const [threadLoad, setThreadLoad] = useState<ChatContextType["threadLoad"]>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);

  const { user } = useAuth();
  useEffect(() => {
    if (user) loadThreads();
    return () => abortRef.current?.abort();
  }, [user?.id]);
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (contextMenuRef.current && !contextMenuRef.current.contains(e.target as Node)) {
        setContextMenu((p) => ({ ...p, visible: false }));
      }
    };
    document.addEventListener("click", handler);
    return () => document.removeEventListener("click", handler);
  }, []);

  const loadThreads = async () => {
    try { const data = await getChatThreads(); setThreads(data); } catch { /* silent */ }
  };

  const loadThread = async (tid: string) => {
    const request = ++historyRequest.current;
    setThreadLoad({ id: tid });
    setThreadId("");
    setMessages([]);
    try {
      const msgs = await getChatThreadMessages(tid);
      if (request !== historyRequest.current) return;
      setThreadId(tid);
      setMessages(msgs);
      setThreadLoad(null);
    } catch (error) {
      if (request !== historyRequest.current) return;
      setThreadLoad({
        id: tid,
        error: error instanceof Error && error.name === "Error" ? error.message : "对话加载失败，请检查连接后重试。",
      });
    }
  };

  const newThread = () => {
    historyRequest.current++;
    setThreadLoad(null);
    setThreadId("");
    setMessages([]);
  };

  // Advice used to be appended here as fake assistant messages ("⚠ 实时更新").
  // It now lives on the live signal board (LiveMarketPanel, via useSignalStream), so the
  // conversation only ever contains things the user actually asked for.

  const handlePin = async () => {
    const t = threads.find((th) => th.id === contextMenu.threadId);
    if (!t) return;
    try { await updateChatThread(contextMenu.threadId, { pinned: !t.pinned }); loadThreads(); } catch { msg.error("操作失败"); }
    setContextMenu((p) => ({ ...p, visible: false }));
  };

  const handleRename = () => {
    const t = threads.find((th) => th.id === contextMenu.threadId);
    setRenameModal({ visible: true, threadId: contextMenu.threadId, title: t?.title || "" });
    setContextMenu((p) => ({ ...p, visible: false }));
  };

  const confirmRename = async () => {
    try { await updateChatThread(renameModal.threadId, { title: renameModal.title }); loadThreads(); } catch { msg.error("重命名失败"); }
    setRenameModal({ visible: false, threadId: "", title: "" });
  };

  const handleDelete = async () => {
    modal.confirm({
      title: "删除对话", content: "删除后无法恢复，确定删除？",
      okText: "删除", okType: "danger", cancelText: "取消",
      onOk: async () => {
        try {
          await deleteChatThread(contextMenu.threadId);
          if (threadId === contextMenu.threadId) newThread();
          loadThreads();
        } catch { msg.error("删除失败"); }
      },
    });
    setContextMenu((p) => ({ ...p, visible: false }));
  };

  const handleSend = async (value?: string) => {
    const text = (value || input).trim();
    if (!text || loading) return;
    if (threadLoad) {
      msg.info("请先加载原对话或新建对话。");
      return;
    }
    const request = ++historyRequest.current;
    setInput("");
    setLoading(true);
    const tempId = Date.now();
    setMessages((prev) => [...prev, { id: tempId, role: "user", content: text, stock_code: "", stock_name: "", created_at: new Date().toISOString() }]);
    const assistantId = tempId + 1;
    setMessages((prev) => [...prev, { id: assistantId, clientId: assistantId, role: "assistant", content: "", stock_code: "", stock_name: "", stock_data: null, created_at: new Date().toISOString() }]);

    const controller = new AbortController();
    abortRef.current = controller;
    setStreamStatus("正在思考…");

    const interrupt = (reason: string) => {
      setMessages((prev) => prev.map((m) =>
        m.id === assistantId ? { ...m, content: m.content ? m.content + "\n\n（" + reason + "）" : reason } : m
      ));
    };

    try {
      await sendChatMessageStream(text, threadId, {
        onMeta: (meta) => {
          if (meta.thread_id && !threadId) {
            if (request === historyRequest.current) setThreadId(meta.thread_id);
            loadThreads();
          }
        },
        onStatus: setStreamStatus,
        onResearchStep: (step) => {
          setMessages(prev => prev.map(m => m.id === assistantId
            ? { ...m, stock_data: { ...m.stock_data, research_steps: [...(m.stock_data?.research_steps ?? []), step] } }
            : m));
        },
        onDelta: (content) => {
          setStreamStatus("正在生成…");
          setMessages((prev) => prev.map((m) =>
            m.id === assistantId ? { ...m, content: m.content + content } : m
          ));
        },
        onStockData: (sd) => {
          setMessages((prev) => prev.map((m) =>
            m.id === assistantId
              ? { ...m, stock_data: sd, stock_code: sd?.stock_code || m.stock_code, stock_name: sd?.stock_name || m.stock_name }
              : m
          ));
        },
        onDone: (info) => {
          setMessages((prev) => prev.map((m) =>
            m.id === assistantId
              ? { ...m, id: info.message_id ?? m.id, content: info.content ?? m.content, verification: info.verification }
              : m
          ));
        },
        onError: interrupt,
      }, controller.signal);
    } catch {
      // The server may have accepted the question even before the first event arrived.
      interrupt(controller.signal.aborted ? "已停止生成" : "连接中断，请稍后重试。");
    } finally {
      setLoading(false);
      setStreamStatus("");
      abortRef.current = null;
    }
  };

  const stopGeneration = () => {
    abortRef.current?.abort();
  };

  return (
    <ChatContext.Provider value={{
      messages, input, setInput, loading, threadId, setThreadId, threads,
      contextMenu, setContextMenu, renameModal, setRenameModal,
      searchRefresh, setSearchRefresh,
      loadThreads, threadLoad, loadThread, newThread,
      handlePin, handleRename, confirmRename, handleDelete,
      handleSend, streamStatus, stopGeneration, contextMenuRef,
    }}>
      {children}
    </ChatContext.Provider>
  );
}

export function useChat() {
  return useContext(ChatContext);
}

