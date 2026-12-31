import { Input, Button, Modal, type InputRef } from "antd";
import { useEffect, useRef } from "react";
import {
  PlusOutlined, PushpinOutlined, PushpinFilled, HistoryOutlined,
  EditOutlined, DeleteOutlined, CloseOutlined, EllipsisOutlined, MenuUnfoldOutlined,
} from "@ant-design/icons";
import { useNavigate } from "react-router-dom";
import { useChat, type Thread } from "../api/ChatContext";
import { useIsMobile } from "../hooks/useIsMobile";

const menuItemStyle: React.CSSProperties = {
  padding: "8px 12px", cursor: "pointer", fontSize: 14, display: "flex", width: "100%", border: 0,
  alignItems: "center", color: "var(--text-primary)",
};

// Liquid-glass morph helpers (panel outline in objectBoundingBox space: 0..1)
const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
const lp = (a: number, b: number, t: number) => a + (b - a) * t;
function morphPath(p: number): string {
  // Unfold anchor is the top-left corner; the bottom/right edge trails behind
  const A: [number, number] = [0, 0];
  const TLs: [number, number] = [0, 0];
  const TRs: [number, number] = [1, 0];
  const BRs: [number, number] = [1, 1];
  const BLs: [number, number] = [0, 1];
  const lag = p * p;
  const TL: [number, number] = [lp(TLs[0], A[0], p), lp(TLs[1], A[1], p)];
  const TR: [number, number] = [lp(TRs[0], A[0], p), lp(TRs[1], A[1], p)];
  const BR: [number, number] = [lp(BRs[0], A[0], lag), lp(BRs[1], A[1], lag)];
  const BL: [number, number] = [lp(BLs[0], A[0], p), lp(BLs[1], A[1], p)];
  const c1: [number, number] = [lp(lp(TRs[0], BRs[0], 0.34), A[0], p * 0.9), lp(lp(TRs[1], BRs[1], 0.34), A[1], p * 0.9)];
  const c2: [number, number] = [lp(lp(TRs[0], BRs[0], 0.66), A[0], p * 0.9), lp(lp(TRs[1], BRs[1], 0.66), A[1], p * 0.9)];
  return `M ${TL[0]} ${TL[1]} L ${TR[0]} ${TR[1]} C ${c1[0]} ${c1[1]}, ${c2[0]} ${c2[1]}, ${BR[0]} ${BR[1]} L ${BL[0]} ${BL[1]} L ${TL[0]} ${TL[1]} Z`;
}

interface Props {
  /** Desktop: inline column. Phone: overlay drawer. */
  collapsed: boolean;
  onToggle: () => void;
}

export default function ThreadSidebar({ collapsed, onToggle }: Props) {
  const {
    threads, threadId, contextMenu, setContextMenu, renameModal, setRenameModal,
    loadThread, newThread, setInput, loading, handlePin, handleRename,
    confirmRename, handleDelete, contextMenuRef,
  } = useChat();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const lidRef = useRef<SVGPathElement | null>(null);
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const moreButton = useRef<HTMLElement | null>(null);
  const renameInput = useRef<InputRef>(null);
  useEffect(() => {
    if (!renameModal.visible) return;
    const frame = requestAnimationFrame(() => renameInput.current?.focus({ cursor: "all" }));
    return () => cancelAnimationFrame(frame);
  }, [renameModal.visible]);
  const openMenu = (event: React.MouseEvent, id: string) => {
    event.preventDefault();
    event.stopPropagation();
    const pointer = event.type === "contextmenu";
    if (!pointer && contextMenu.visible && contextMenu.threadId === id) {
      setContextMenu({ ...contextMenu, visible: false });
      return;
    }
    const button = event.currentTarget as HTMLElement;
    moreButton.current = pointer ? button.querySelector("button[aria-expanded]") : button;
    const rect = button.getBoundingClientRect();
    setContextMenu({ visible: true, threadId: id,
      x: Math.max(6, Math.min(window.innerWidth - 152, pointer ? event.clientX : rect.right - 144)),
      y: Math.max(6, Math.min(window.innerHeight - 152, pointer ? event.clientY : rect.bottom + 4)) });
  };
  useEffect(() => {
    if (!contextMenu.visible) return;
    contextMenuRef.current?.querySelector("button")?.focus();
    const dismiss = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || document.querySelector("dialog[open]")) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      setContextMenu({ ...contextMenu, visible: false });
      moreButton.current?.focus();
    };
    window.addEventListener("keydown", dismiss, true);
    return () => window.removeEventListener("keydown", dismiss, true);
  }, [contextMenu, contextMenuRef, setContextMenu]);

  useEffect(() => {
    const pathEl = lidRef.current;
    const panel = panelRef.current;
    if (!pathEl || !panel) return;
    // Phone: the panel is an overlay drawer — it slides in/out via CSS transform
    if (isMobile) {
      pathEl.setAttribute("d", morphPath(0));
      panel.style.filter = "";
      return;
    }
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      pathEl.setAttribute("d", morphPath(collapsed ? 1 : 0));
      panel.style.filter = "";
      return;
    }
    const dur = 620;
    const start = performance.now();
    let raf = 0;
    const step = (now: number) => {
      const t = Math.min((now - start) / dur, 1);
      // Both directions ease out on "how far the fold has travelled", so collapsing
      // and unfolding feel identical instead of one rushing and the other lagging.
      const p = collapsed ? easeOutCubic(t) : 1 - easeOutCubic(t);
      pathEl.setAttribute("d", morphPath(p));
      panel.style.filter = `blur(${Math.round(p * 10)}px)`;
      if (t < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [collapsed, isMobile]);

  const pinnedThreads = threads.filter((t: Thread) => t.pinned);
  const unpinnedThreads = threads.filter((t: Thread) => !t.pinned);

  // Phone: overlay drawer anchored to the left edge; desktop: inline collapsing column
  const panelStyle: React.CSSProperties = isMobile
    ? {
        position: "absolute", top: 0, bottom: 0, left: 0, zIndex: 21,
        width: "min(85vw, 340px)",
        transform: collapsed ? "translateX(-100%)" : "translateX(0)",
        display: "flex", flexDirection: "column", overflow: "hidden",
        boxShadow: collapsed ? "none" : "0 0 24px rgba(0, 0, 0, 0.35)",
      }
    : {
        width: collapsed ? 0 : 180, borderRight: "1px solid var(--border-color)",
        display: "flex", flexDirection: "column",
        overflow: "hidden", flexShrink: 0,
        clipPath: "url(#threadLiquidClip)",
      };

  const renderThread = (t: Thread) => (
    <div
      key={t.id}
      onContextMenu={e => openMenu(e, t.id)}
      className="thread-item"
      style={{
        background: t.id === threadId ? "var(--thread-active-bg)" : "transparent",
        border: "1px solid transparent",
        display: "flex", alignItems: "center", gap: 4,
      }}
    >
      {t.pinned && <PushpinFilled style={{ color: "var(--bubble-user-text)", fontSize: 10, flexShrink: 0 }} />}
      <button className="history-open" type="button" disabled={loading} aria-current={t.id === threadId || undefined}
        onClick={() => { loadThread(t.id); navigate("/home"); if (!isMobile) onToggle(); }}>
        <span>{t.title || "新对话"}</span>
        <small>{t.last_message?.slice(0, 30)}</small>
      </button>
      <Button type="text" aria-label={"更多操作 · " + (t.title || "新对话")} icon={<EllipsisOutlined />}
        aria-expanded={contextMenu.visible && contextMenu.threadId === t.id}
        onClick={e => openMenu(e, t.id)} />
    </div>
  );

  return (
    <>
      {/* Sidebar */}
      <button
        className={"thread-toggle" + (collapsed ? "" : " hide")}
        onClick={onToggle}
        title="展开对话记录"
      >
        <MenuUnfoldOutlined />
      </button>
      <svg width="0" height="0" style={{ position: "absolute" }} aria-hidden="true">
        <defs>
          <clipPath id="threadLiquidClip" clipPathUnits="objectBoundingBox">
            <path
              id="threadLiquidPath"
              ref={lidRef}
              d="M 0 0 L 1 0 L 1 1 L 0 1 L 0 0 Z"
            />
          </clipPath>
        </defs>
      </svg>
      <div
        ref={panelRef}
        className="glass-panel thread-sidebar"
        style={panelStyle}>
        {/* Header */}
        <header className="history-head">
          <h2><HistoryOutlined /> 对话记录</h2>
          <Button type="text" title="收起历史" aria-label="收起历史" icon={<CloseOutlined />} onClick={onToggle} />
        </header>

        <div className="history-new">
          <Button type="primary" shape="round" block icon={<PlusOutlined />} disabled={loading} onClick={() => {
            newThread();
            setInput("");
            if (!isMobile) { navigate("/home"); onToggle(); }
          }}>
            新建对话
          </Button>
        </div>

        {/* Thread list — hidden entirely when collapsed */}
        <div style={{ flex: 1, overflow: "auto", padding: "4px" }}>
          {pinnedThreads.map(renderThread)}
          {!threads.length && <p style={{ textAlign: "center", color: "var(--text-muted)" }}>暂无对话记录</p>}
          {pinnedThreads.length > 0 && unpinnedThreads.length > 0 && (
            <div style={{
              borderTop: "1px solid var(--border-color)", margin: "4px 0",
              fontSize: 10, color: "var(--text-muted)", padding: "2px 8px",
            }}>
              常规对话
            </div>
          )}
          {unpinnedThreads.map(renderThread)}
        </div>
      </div>

      {/* Context menu */}
      {contextMenu.visible && (
        <div ref={contextMenuRef} className="history-options" style={{
          position: "fixed", left: contextMenu.x, top: contextMenu.y,
          background: "var(--bg-secondary)", border: "1px solid var(--border-color)",
          borderRadius: 8, boxShadow: "0 4px 12px rgba(0,0,0,0.2)",
          zIndex: 1000, minWidth: 140, padding: "4px 0",
        }}>
          {(() => {
            const t = threads.find((th: Thread) => th.id === contextMenu.threadId);
            return (
              <button type="button" onClick={handlePin} style={menuItemStyle}>
                {t?.pinned ? <PushpinFilled style={{ color: "var(--bubble-user-text)" }} /> : <PushpinOutlined />}
                <span style={{ marginLeft: 8 }}>{t?.pinned ? "取消置顶" : "置顶"}</span>
              </button>
            );
          })()}
          <button type="button" onClick={handleRename} style={menuItemStyle}>
            <EditOutlined />
            <span style={{ marginLeft: 8 }}>重命名</span>
          </button>
          <div style={{ borderTop: "1px solid var(--border-color)", margin: "4px 0" }} />
          <button type="button" onClick={handleDelete} style={{ ...menuItemStyle, color: "#ef4444" }}>
            <DeleteOutlined />
            <span style={{ marginLeft: 8 }}>删除</span>
          </button>
        </div>
      )}

      {/* Rename modal */}
      <Modal
        title="重命名对话"
        open={renameModal.visible}
        afterClose={() => moreButton.current?.focus()}
        onOk={confirmRename}
        okButtonProps={{ disabled: !renameModal.title.trim() }}
        onCancel={() => setRenameModal({ visible: false, threadId: "", title: "" })}
        okText="确定"
        cancelText="取消"
      >
        <Input
          ref={renameInput}
          onPressEnter={e => {
            if (!e.nativeEvent.isComposing && e.keyCode !== 229 && renameModal.title.trim()) confirmRename();
          }}
          value={renameModal.title}
          onChange={(e) => setRenameModal({ ...renameModal, title: e.target.value })}
          placeholder="输入新名称"
        />
      </Modal>
    </>
  );
}
