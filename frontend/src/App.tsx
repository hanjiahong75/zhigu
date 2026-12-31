import { useState, useEffect } from "react";
import { useRef } from "react";
import { useNavigate } from "react-router-dom";
import { BrowserRouter, Routes, Route, Navigate, useLocation } from "react-router-dom";
import { ConfigProvider, theme, Layout, Typography, Badge, App as AntApp, Button, Dropdown, Popover, Segmented, Switch } from "antd";
import { UserOutlined, SettingOutlined, BellOutlined, DownOutlined, LogoutOutlined, PlusOutlined, SearchOutlined } from "@ant-design/icons";
import zhCN from "antd/locale/zh_CN";
import MarketBar from "./components/MarketBar";
import ModuleNav from "./components/ModuleNav";
import ThreadSidebar from "./components/ThreadSidebar";
import LiveMarketPanel from "./components/LiveMarketPanel";
import BottomNav from "./components/BottomNav";
import StockDetailModal from "./components/StockDetailModal";
import StockSearch, { QuickStockSearch } from "./components/StockSearch";
import LoginPage from "./pages/LoginPage";
import HomePage from "./pages/HomePage";
import SavedReportPage from "./pages/SavedReportPage";
import RegisterPage from "./pages/RegisterPage";
import SettingsPage from "./pages/SettingsPage";
import UserCenterPage from "./pages/UserCenterPage";
import NewsPage from "./pages/NewsPage";
import MarketPage from "./pages/MarketPage";
import WatchlistPage from "./pages/WatchlistPage";
import FundPage from "./pages/FundPage";
import HoldingsPage from "./pages/HoldingsPage";
import { AuthProvider, useAuth } from "./api/auth";
import { ThemeProvider, useTheme } from "./api/ThemeContext";
import { ChatProvider, useChat } from "./api/ChatContext";
import type { StockQuote } from "./types";
import { getWatchlist, getWatchlistQuotes, INDEX_CODES } from "./api/client";
import { useIsMobile } from "./hooks/useIsMobile";
import "./animations.css";

const { Header, Content } = Layout;
const { Title } = Typography;
const ALERT_THRESHOLD = 3;
const ALERT_COOLDOWN_MS = 30 * 60 * 1000;
const ALERT_ESCALATE_PP = 3;
const ALERT_MAX = 50;

interface AlertItem {
  code: string;
  market: string;
  name: string;
  price: number;
  change_pct: number;
  ts: number;
}

/* Pages that show the shared search bar */
const SEARCH_PAGES: Record<string, string> = {
  "/news": "智能资讯中心", "/market": "全球行情", "/watchlist": "我的自选", "/funds": "基金研究中心", "/holdings": "我的持仓",
};

function AppLayout() {
  const { user, logout } = useAuth();
  const { isDark } = useTheme();
  const { setInput, searchRefresh, contextMenu, setContextMenu } = useChat();
  const navigate = useNavigate();
  const location = useLocation();
  const [alerts, setAlerts] = useState<AlertItem[]>([]);
  const [alertOpen, setAlertOpen] = useState(false);
  const [alertThreshold, setAlertThreshold] = useState<number>(() => Number(localStorage.getItem(`zhigu_alert_threshold:${user?.id}`)) || ALERT_THRESHOLD);
  const [includeIndex, setIncludeIndex] = useState<boolean>(() => localStorage.getItem(`zhigu_alert_index:${user?.id}`) === "1");
  const lastReportRef = useRef<Map<string, { abs: number; up: boolean; ts: number }>>(new Map());
  const [detailStock, setDetailStock] = useState<{ code: string; name: string; market: string } | null>(null);
  const isMobile = useIsMobile();
  const [panel, setPanel] = useState<"history" | "live" | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const openSearch = () => setSearchOpen(true);
  const historyPanel = useRef<HTMLDivElement>(null);
  const livePanel = useRef<HTMLDivElement>(null);
  const [unread, setUnread] = useState(false);
  const closePanel = () => setPanel(null);
  useEffect(() => {
    if (!isMobile && panel !== "history" && contextMenu.visible) {
      setContextMenu({ ...contextMenu, visible: false });
    }
  }, [isMobile, panel, contextMenu, setContextMenu]);
  useEffect(() => { setPanel(null); setSearchOpen(false); }, [location.key, isMobile]);
  useEffect(() => {
    if (isMobile) return;
    const keys = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || document.querySelector('.ant-modal-wrap [role="dialog"]')?.getClientRects().length) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k" && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        openSearch();
      }
      if (e.key === "Escape" && !searchOpen && !alertOpen && !contextMenu.visible &&
          !(e.target instanceof Element && e.target.closest('.ant-dropdown, .ant-popover, .ant-select-open'))) closePanel();
    };
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, [isMobile, searchOpen, alertOpen, contextMenu]);
  useEffect(() => {
    if (!panel) return;
    const trigger = document.activeElement;
    const node = panel === "history" ? historyPanel.current : livePanel.current;
    node?.focus({ preventScroll: true });
    return () => {
      if (trigger instanceof HTMLElement && (node?.contains(document.activeElement) || document.activeElement === document.body)) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, [panel]);

  const query = new URLSearchParams(location.search);
  const stock = !isMobile && location.pathname === "/market" && query.get("code");
  const pageTitle = !stock && SEARCH_PAGES[location.pathname];

  useEffect(() => {
    const poll = async () => {
      try {
        const items = (await getWatchlist()).filter((item: { market: string }) => item.market !== "fund");
        if (items.length === 0) return;
        const quotes = await getWatchlistQuotes(items);
        const now = Date.now();
        const added: AlertItem[] = [];
        quotes.forEach((q: StockQuote) => {
          const { code, market } = q;
          if (!market) return;
          const symbol = market + ":" + code;
          const isIndex = INDEX_CODES.has(symbol) || code.includes(".");
          if (isIndex && !includeIndex) return;
          const abs = Math.abs(q.change_pct || 0);
          if (abs < alertThreshold) return;
          const prev = lastReportRef.current.get(symbol);
          const up = (q.change_pct || 0) > 0;
          const escalated = !!prev && abs - prev.abs >= ALERT_ESCALATE_PP;
          const reversed = !!prev && up !== prev.up;
          const cooled = !!prev && (now - prev.ts < ALERT_COOLDOWN_MS) && !escalated && !reversed;
          if (cooled) return;
          lastReportRef.current.set(symbol, { abs, up, ts: now });
          added.push({ code, market, name: q.name, price: q.price, change_pct: q.change_pct, ts: now });
        });
        if (added.length > 0) setAlerts((prevList) => [...added, ...prevList].slice(0, ALERT_MAX));
      } catch { /* silent */ }
    };
    poll();
    const timer = setInterval(poll, 30000);
    return () => clearInterval(timer);
  }, [searchRefresh, alertThreshold, includeIndex]);

  const userMenuItems = [
    { key: "settings", icon: <SettingOutlined />, label: "设置" },
    { key: "logout", icon: <LogoutOutlined />, label: "退出登录", danger: true },
  ];

  const handleUserMenu = ({ key }: { key: string }) => {
    if (key === "logout") logout();
    else navigate("/settings");
  };

  const handleSearchSelect = (code: string, name: string, market: string) => {
    if (market === "fund") navigate("/funds?" + new URLSearchParams({ code }));
    else if (isMobile) setDetailStock({ code, name, market });
    else navigate("/market?" + new URLSearchParams({ code, name, market }));
  };

  const handleAskAI = (code: string, name: string) => {
    setInput(name + "(" + code + ") 怎么样？");
    navigate("/home");
  };

  const handleSelectIndex = (code: string, name: string, market: string) => {
    // Use provided market from global indices, or infer from A-share codes
    const mkt = market || (code.startsWith("3") ? "sz" : "sh");
    handleSearchSelect(code.replace(/^[01]\.(?=\d{6}$)/, ""), name, mkt);
  };

  const openAlertStock = (a: AlertItem) => {
    handleSearchSelect(a.code, a.name, a.market);
    setAlertOpen(false);
  };

  const changeAlertThreshold = (v: number | string) => {
    setAlertThreshold(Number(v));
    localStorage.setItem(`zhigu_alert_threshold:${user?.id}`, String(v));
  };

  const changeIncludeIndex = (v: boolean) => {
    setIncludeIndex(v);
    localStorage.setItem(`zhigu_alert_index:${user?.id}`, v ? "1" : "0");
  };

  const alertContent = (
    <div style={{ width: 340 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
        <span style={{ fontWeight: 600, fontSize: 13 }}>异动详情</span>
        <Segmented
          size="small"
          value={alertThreshold}
          onChange={changeAlertThreshold}
          options={[{ label: "3%", value: 3 }, { label: "5%", value: 5 }, { label: "8%", value: 8 }]}
        />
      </div>
      <div style={{ marginBottom: 8, display: "flex", alignItems: "center", gap: 6 }}>
        <Switch size="small" checked={includeIndex} onChange={changeIncludeIndex} />
        <span style={{ fontSize: 12, color: "var(--text-muted)" }}>含指数（上证/恒生等）</span>
      </div>
      {alerts.length === 0 ? (
        <div style={{ color: "var(--text-muted)", fontSize: 12, padding: "8px 0" }}>暂无预警</div>
      ) : (
        <div style={{ maxHeight: 260, overflow: "auto" }}>
          {alerts.map((a, i) => (
            <div
              key={i}
              onClick={() => openAlertStock(a)}
              style={{
                padding: "8px 6px", borderBottom: "1px solid var(--border-color)", cursor: "pointer",
                display: "flex", justifyContent: "space-between", alignItems: "center",
              }}
            >
              <span style={{ fontSize: 12 }}>{a.name} <span style={{ color: "var(--text-muted)" }}>{a.code}</span></span>
              <span style={{ fontSize: 12, color: a.change_pct >= 0 ? "#ef4444" : "#22c55e" }}>
                {a.change_pct >= 0 ? "+" : ""}{a.change_pct.toFixed(2)}% · {a.price.toFixed(2)} ·{" "}
                {new Date(a.ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}
              </span>
            </div>
          ))}
        </div>
      )}
      <div style={{ marginTop: 8, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <span style={{ fontSize: 11, color: "var(--text-muted)" }}>共 {alerts.length} 条 · 同股30分钟冷却</span>
        <Button size="small" type="text" onClick={() => setAlerts([])}>清空</Button>
      </div>
    </div>
  );


  return (
    <Layout className={isMobile ? "" : "zg-desktop"} style={{ height: "100vh", overflow: "hidden", background: "var(--bg-primary)" }}>
      {isMobile && <Header className="glass-nav" style={{
        display: "flex", alignItems: "center", padding: "0 24px", height: 56,
      }}>
        <Title level={4} style={{ margin: 0, cursor: "pointer", color: "var(--text-primary)" }}
          onClick={() => navigate("/home")}>知股</Title>
        <span style={{ marginLeft: 8, color: "var(--text-muted)", fontSize: 13 }}>AI投研助手</span>
        <div style={{ flex: 1 }} />
        {alerts.length > 0 && (
          <Popover content={alertContent} trigger="click" open={alertOpen} onOpenChange={setAlertOpen} placement="bottomRight">
            <Badge count={alerts.length} size="small" style={{ marginRight: 16 }}>
              <span style={{ color: "#ef4444", fontSize: 12, cursor: "pointer" }}>异动预警</span>
            </Badge>
          </Popover>
        )}
        <div style={{ width: 8 }} />
        <Dropdown menu={{ items: userMenuItems, onClick: handleUserMenu }} placement="bottomRight">
          <Button type="text" icon={<UserOutlined />} style={{ marginLeft: 8 }}>
            {user?.nickname || user?.username || "用户"}
          </Button>
        </Dropdown>
      </Header>}

      <Content style={{
        flex: 1, display: "flex", flexDirection: isMobile ? "column" : "row",
        overflow: "hidden", position: "relative",
      }}>
        {isMobile && <div className="bg-aurora" aria-hidden="true">
          <div className="auth-blob auth-blob-1" />
          <div className="auth-blob auth-blob-2" />
          <div className="auth-blob auth-blob-3" />
        </div>}
        {/* Module navigation: left rail on desktop, bottom tab bar on phones */}
        {!isMobile && searchOpen && <QuickStockSearch onSelect={handleSearchSelect} onClose={() => setSearchOpen(false)} />}
        {!isMobile && <ModuleNav panel={panel} unread={unread} onSearch={openSearch}
          onHistory={() => setPanel(panel === "history" ? null : "history")}
          onLive={() => { setUnread(false); setPanel(panel === "live" ? null : "live"); }}>
          <Popover content={alertContent} trigger="click" open={alertOpen} onOpenChange={setAlertOpen} placement="rightBottom">
            <button type="button" className="rail-link" title="异动预警"><BellOutlined />异动预警<Badge count={alerts.length} size="small" /></button>
          </Popover>
          <Dropdown menu={{ items: userMenuItems, onClick: handleUserMenu }} trigger={["click"]} placement="topLeft">
            <button type="button" className="rail-link rail-account" title="账户设置" aria-label="账户设置"><UserOutlined /><span>{user?.nickname || user?.username || "账户"}</span><DownOutlined /></button>
          </Dropdown>
        </ModuleNav>}
        {/* Content area */}
        <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, overflow: "hidden", position: "relative", zIndex: 1 }}>
          {pageTitle && (
            <div className={isMobile ? "glass-nav" : "desk-search"} style={{
              padding: "10px 24px", flexShrink: 0,
              // keep the search dropdown above the page content (backdrop-filter
              // makes this bar its own stacking context)
              position: "relative", zIndex: 100,
            }}>
              {!isMobile && <h1>{pageTitle}</h1>}
              {isMobile ? <StockSearch key={location.pathname} onSelect={handleSearchSelect} /> :
                location.pathname === "/watchlist" ? <Button shape="round" type="primary" icon={<PlusOutlined />} onClick={openSearch}>添加自选</Button> :
                location.pathname === "/market" && <Button shape="round" icon={<SearchOutlined />} onClick={openSearch}>查找股票</Button>}
              {!isMobile && location.pathname === "/market" && <div className="desk-indices"><MarketBar /></div>}
            </div>
          )}

          {/* Page content area (flex: 1, overflow auto) — animated on route change */}
          <div
            key={location.pathname + (location.pathname === "/funds" ? query.get("code") || "" : location.search)}
            className="apple-fade-in desk-content"
            style={{ flex: 1, display: "flex", flexDirection: "column", overflow: "hidden" }}
          >
            {stock ? <StockDetailModal inline open stockCode={stock} stockName={query.get("name") || stock}
              market={query.get("market") || "sz"} onClose={() => location.key === "default" ? navigate("/market") : navigate(-1)}
              onAskAI={handleAskAI} />
            : <Routes location={location}>
              <Route path="/home" element={<HomePage onSelect={handleSearchSelect} />} />
              <Route path="/home/reports/:id" element={<SavedReportPage onSelect={handleSearchSelect} />} />
              <Route path="/news" element={<NewsPage />} />
              <Route path="/market" element={<MarketPage onSelectIndex={handleSelectIndex} />} />
              <Route path="/watchlist" element={<WatchlistPage onSearch={isMobile ? undefined : openSearch} onSelectStock={handleSearchSelect} alertThreshold={alertThreshold} includeIndex={includeIndex} />} />
              <Route path="/funds" element={<FundPage />} />
              <Route path="/holdings" element={<HoldingsPage
                onOpenWatch={isMobile ? undefined : () => { setUnread(false); setPanel("live"); }} />} />
              <Route path="/settings" element={<div className="desk-settings"><SettingsPage /></div>} />
              <Route path="/user" element={<div className="desk-settings"><UserCenterPage /></div>} />
              <Route path="*" element={<Navigate to="/home" replace />} />
            </Routes>}
          </div>

          {isMobile && <StockDetailModal
            open={!!detailStock}
            stockCode={detailStock?.code || ""}
            stockName={detailStock?.name || ""}
            market={detailStock?.market || "sz"}
            onClose={() => setDetailStock(null)}
            onAskAI={handleAskAI}
          />}
        </div>
        {!isMobile && <>
          {panel && <button type="button" className="desk-scrim" aria-label="关闭面板" onClick={closePanel} />}
          {panel === "history" && <div ref={historyPanel} className="desk-panel" role="region" aria-label="对话历史" tabIndex={-1}>
            <ThreadSidebar collapsed={false} onToggle={closePanel} /></div>}
          <div ref={livePanel} className="desk-panel" role="region" aria-label="智能盯盘" tabIndex={-1} hidden={panel !== "live"}>
            <LiveMarketPanel expanded={panel === "live"} onToggle={closePanel} onUnread={setUnread}
              onAsk={() => { closePanel(); navigate("/home"); }} />
          </div>
        </>}
        {isMobile && <BottomNav />}
      </Content>
    </Layout>
  );
}

function AppRoutes() {
  const isMobile = useIsMobile();
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/register" element={<RegisterPage />} />
      {isMobile && <Route path="/settings" element={<RequireAuth><SettingsPage /></RequireAuth>} />}
      {isMobile && <Route path="/user" element={<RequireAuth><UserCenterPage /></RequireAuth>} />}
      <Route path="/*" element={<RequireAuth><AppLayout /></RequireAuth>} />
    </Routes>
  );
}

function RequireAuth({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) return <div style={{ minHeight: "100vh", background: "var(--bg-primary)" }} />;
  if (!user) return <Navigate to="/login" replace />;
  return <>{children}</>;
}

function ThemedApp() {
  const { user } = useAuth();
  const { isDark } = useTheme();
  return (
    <ConfigProvider
      theme={{
        algorithm: isDark ? theme.darkAlgorithm : theme.defaultAlgorithm,
        token: { colorPrimary: "#1677ff", borderRadius: 8 },
      }}
      locale={zhCN}
    >
      <AntApp key={user?.id ?? "guest"}>
        <ChatProvider>
          <AppRoutes />
        </ChatProvider>
      </AntApp>
    </ConfigProvider>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <ThemeProvider>
        <BrowserRouter>
          <ThemedApp />
        </BrowserRouter>
      </ThemeProvider>
    </AuthProvider>
  );
}
