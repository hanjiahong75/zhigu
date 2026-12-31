;
import type { StockQuote, KlineItem, HoldingInput, Portfolio, PortfolioRisk } from "../types";
import { apiAuth } from "./auth";

const GLOBAL_MARKETS = ["kr", "jp", "us", "hk"];
function isGlobalMarket(market: string) { return GLOBAL_MARKETS.includes(market); }

const API_BASE = "/api";
export const INDEX_CODES = new Set(["sh:000001", "sh:000300", "sh:000016", "sh:000688", "sz:399001", "sz:399006"]);

/** Tiny session-level TTL cache so revisiting a module doesn't refetch. */
const memCache = new Map<string, { ts: number; data: any }>();
async function cached<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T> {
  const hit = memCache.get(key);
  if (hit && Date.now() - hit.ts < ttl * 1000) return hit.data as T;
  const data = await fn();
  memCache.set(key, { ts: Date.now(), data });
  return data;
}

/** Watchlist subscribers — notified whenever it changes. */
const watchlistListeners = new Set<() => void>();
export function subscribeWatchlist(fn: () => void) {
  watchlistListeners.add(fn);
  return () => {
    watchlistListeners.delete(fn);
  };
}
function notifyWatchlistChanged() {
  watchlistListeners.forEach((fn) => fn());
}

export const PERIODS: Record<string, string> = {
  "1": "1分", "5": "5分", "15": "15分", "30": "30分", "60": "60分", "120": "120分",
  "101": "日K", "102": "周K", "103": "月K", "104": "季K", "106": "年K",
};

export async function searchStocks(keyword: string) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const resp = await fetch(`${API_BASE}/search?keyword=${encodeURIComponent(keyword)}`, {
      signal: controller.signal,
    });
    if (!resp.ok) throw new Error("搜索失败");
    return resp.json();
  } finally {
    clearTimeout(timeout);
  }
}

export async function getMarketIndices() {
  return cached("mkt", 30, async () => {
    const resp = await fetch(`${API_BASE}/indices`);
    const data = await resp.json();
    return data.indices || [];
  });
}

export async function getStockQuote(code: string, market = "sz", allowPreClose = false) {
  const base = isGlobalMarket(market) && !code.startsWith("100.") ? "/global/quote" : "/quote";
  const resp = await fetch(`${API_BASE}${base}?code=${encodeURIComponent(code)}&market=${market}${allowPreClose ? "&allow_pre_close=true" : ""}`);
  if (!resp.ok) throw new Error("Stock not found");
  return resp.json();
}

export async function getKlineData(code: string, market = "sz", days = 300, klt = "101") {
  const isIdx = code.includes(".");  // index codes like "100.NDX" -> use /kline (has index data)
  const base = (isGlobalMarket(market) && !isIdx) ? "/global/kline" : "/kline";
  return cached(`kl:${code}:${market}:${days}:${klt}`, 60, async () => {
    const resp = await fetch(`${API_BASE}${base}?code=${encodeURIComponent(code)}&market=${market}&days=${days}&klt=${klt}`);
    return resp.json();
  });
}

export async function getIndicators(code: string, market = "sz", days = 300, klt = "101") {
  const isIdx = code.includes(".");
  const base = (isGlobalMarket(market) && !isIdx) ? "/global/indicators" : "/indicators";
  return cached(`ind:${code}:${market}:${days}:${klt}`, 60, async () => {
    const resp = await fetch(`${API_BASE}${base}?code=${encodeURIComponent(code)}&market=${market}&days=${days}&klt=${klt}`);
    if (!resp.ok) throw new Error("Indicators not available");
    return resp.json();
  });
}

export async function getIntraday(code: string, date: string, klt = "1", market = "sz") {
  const params = new URLSearchParams({ code, date, klt, market });
  const resp = await fetch(`${API_BASE}/intraday?${params}`);
  if (!resp.ok) throw new Error("分时数据暂时不可用");
  return resp.json();
}

export interface Financials {
  supported: boolean;
  source: string;
  periods: { date: string; revenue: number | null; net_profit: number | null; operating_cash_flow: number | null }[];
  valuation: { pe_ttm: number | null; pb: number | null; date: string | null };
}

export interface NewsItem {
  title: string;
  intro: string;
  source: string;
  published_at: string | null;
  url: string;
}

export interface NewsInterest {
  name: string;
  code: string;
  market: string;
  watchlist: boolean;
  holding: boolean;
  targeted: boolean;
}

export interface StockNews {
  supported: boolean;
  news: NewsItem[];
}

export type BriefRequest = { kind: "portfolio" } | { kind: "fund"; code: string } | ({ kind: "news" } & Omit<NewsItem, "url">);

export async function getStockInfo(section: "financials" | "stock-news", code: string, market: string): Promise<Financials | StockNews> {
  const params = new URLSearchParams({ code, market });
  return cached(section + "?" + params, 60, async () => {
    const response = await fetch(`${API_BASE}/${section}?${params}`);
    if (!response.ok) throw new Error("数据暂时不可用");
    return response.json();
  });
}

export async function getAnalysis(code: string, market = "sz", userMessage = "") {
  const params = `code=${encodeURIComponent(code)}&market=${market}&user_message=${encodeURIComponent(userMessage)}`;
  const resp = await apiAuth(`/analyze?${params}`);
  if (!resp.ok) {
    const err = await resp.json();
    throw new Error(err.detail || "Analysis failed");
  }
  return resp.json();
}

export async function getWatchlist(signal?: AbortSignal) {
  const resp = await apiAuth("/watchlist", { signal });
  if (!resp.ok) throw new Error("加载自选失败");
  return resp.json();
}

export function quoteKey({ code, market }: { code: string; market: string }) {
  return `${market}:${code}`;
}

export async function getWatchlistQuotes(items: { code: string; market: string }[]) {
  const codes = items.map(quoteKey);
  return cached(`wq:${codes.join(",")}`, 5, async () => {
    const params = codes.map(c => `codes=${encodeURIComponent(c)}`).join("&");
    const resp = await fetch(`${API_BASE}/watchlist/quotes?${params}`);
    if (!resp.ok) throw new Error("自选行情加载失败");
    const quotes = await resp.json();
    if (!Array.isArray(quotes) || (codes.length && !quotes.length)) throw new Error("暂无自选行情");
    return quotes;
  });
}

export async function addToWatchlist(code: string, name: string, market = "sz") {
  const resp = await apiAuth(`/watchlist?code=${encodeURIComponent(code)}&market=${encodeURIComponent(market)}&name=${encodeURIComponent(name)}`,
    { method: "POST" }
  );
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.detail || "添加自选失败");
  notifyWatchlistChanged();
  return data;
}

export async function removeFromWatchlist(code: string, market: string) {
  const resp = await apiAuth(`/watchlist?code=${encodeURIComponent(code)}&market=${encodeURIComponent(market)}`,
    { method: "DELETE" }
  );
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.detail || "移除自选失败");
  notifyWatchlistChanged();
  return data;
}

export async function getChatHistory(limit = 50) {
  const resp = await apiAuth(`/conversations?limit=${limit}`);
  return resp.json();
}

// --- Chat Panel APIs ---

export async function sendChatMessage(message: string, threadId = "") {
  const resp = await apiAuth(`/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message, thread_id: threadId }),
  });
  if (!resp.ok) {
    const err = await resp.json();
    throw new Error(err.detail || "Chat failed");
  }
  return resp.json();
}

export async function getChatThreads() {
  const resp = await apiAuth(`/chat/threads`);
  if (!resp.ok) return [];
  return resp.json();
}

export interface ReportPeriod {
  last_date?: string;
  source?: string;
  latest_close?: number;
  recent_5?: { date: string; close: number }[];
  data_quality?: {
    checked: boolean;
    verdict: string;
    reason?: string;
    sources?: { name: string; last_date: string; close: number }[];
    max_deviation_pct?: number;
    tolerance_pct?: number;
  };
}

export interface ReportEvidence {
  mode?: "data_only";
  day: ReportPeriod;
  week: ReportPeriod;
  month: ReportPeriod;
  daily_indicators: { ma5?: number | null; ma20?: number | null; macd?: number | null; rsi14?: number | null };
  financials: Financials;
}

export interface Verification {
  checked: boolean;
  verdict?: "pass" | "revise";
  revised?: boolean;
  reason?: string;
}

export interface ResearchStep {
  label: string;
  state: "ok" | "empty" | "warning" | "unchecked" | "conflict" | "error";
  detail: string;
  tool?: string;
  ref?: string;
  recheck?: boolean;
}

export interface ChatStreamStockData {
  stock_code?: string;
  stock_name?: string;
  market?: string;
  quote?: StockQuote | null;
  kline?: KlineItem[] | null;
  indicators?: any;
  source?: string;
  evidence?: ReportEvidence;
  research_steps?: ResearchStep[];
  verification?: Verification;
  signal_update?: { old_rating?: string; new_rating?: string; reason?: string; ts?: number } | null;
}

interface ResearchStock {
  code: string;
  name: string;
  market: string;
}

export interface RecentResearch {
  stocks: (ResearchStock & { viewed_at: string })[];
  reports: (ResearchStock & { report_id: number; created_at: string })[];
}

interface ReportExcerpt {
  at: string;
  date?: string | null;
  source?: string | null;
  conclusion?: string | null;
  risk?: string | null;
}

export interface ReportComparison {
  previous_id: number;
  previous: ReportExcerpt;
  current: ReportExcerpt;
  metrics: { label: string; before: number | null; after: number | null; delta: number | null }[];
  new_risks: string[];
  changes: string[];
  note: string;
}

export interface SavedReport {
  id: number;
  thread_id: string;
  content: string;
  created_at: string;
  stock_data: ChatStreamStockData;
  verification?: Verification;
  comparison?: ReportComparison | null;
}

export async function recordStockView(stock: ResearchStock) {
  const resp = await apiAuth("/research/recent", { method: "POST", body: JSON.stringify(stock) });
  if (!resp.ok) throw new Error("未能同步浏览记录");
}

export async function getRecentResearch(signal: AbortSignal): Promise<RecentResearch> {
  const resp = await apiAuth("/research/recent", { signal });
  if (!resp.ok) throw new Error("近期研究暂时不可用");
  return resp.json();
}

export async function getSavedReport(id: string, signal: AbortSignal): Promise<SavedReport> {
  const resp = await apiAuth("/research/reports/" + encodeURIComponent(id), { signal });
  if (resp.status === 404) throw new Error("近期研究中找不到这份报告，请返回首页查看最新报告或从历史对话中查找。");
  if (!resp.ok) throw new Error("报告暂时无法打开，请稍后重试。");
  return resp.json();
}

export interface ChatStreamHandlers {
  onMeta?: (meta: { thread_id?: string; stock_code?: string; stock_name?: string; market?: string }) => void;
  onStatus?: (message: string) => void;
  onResearchStep?: (step: ResearchStep) => void;
  onDelta?: (content: string) => void;
  onStockData?: (data: ChatStreamStockData | null) => void;
  onDone?: (info: { message_id?: number; thread_id?: string; content?: string; verification?: Verification;
    comparison?: ReportComparison | null }) => void;
  onError?: (message: string) => void;
}

/** Send a chat message and consume the SSE stream from /api/chat/stream (M4). */
export async function sendChatMessageStream(
  message: string,
  threadId = "",
  handlers: ChatStreamHandlers = {},
  signal?: AbortSignal,
  report?: { code: string; market: "sh" | "sz" } | BriefRequest,
) {
  const resp = await apiAuth("/chat/stream", {
    method: "POST",
    body: JSON.stringify({ message, thread_id: threadId, report }),
    signal,
  });
  if (!resp.ok) {
    const err = await resp.json().catch(() => null);
    throw new Error(err?.detail || "Chat failed");
  }
  if (!resp.body) throw new Error("No stream body");

  const reader = resp.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let finished = false;
  for (;;) {
    const { value, done } = await reader.read();
    buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const raw of lines) {
      const line = raw.trim();
      if (!line.startsWith("data: ")) continue;
      const payload = line.slice(6);
      if (payload === "[DONE]") continue;
      try {
        const msg = JSON.parse(payload);
        if (msg.type === "done" || msg.type === "error") finished = true;
        if (msg.type === "meta") handlers.onMeta?.(msg);
        else if (msg.type === "status") handlers.onStatus?.(msg.message);
        else if (msg.type === "research_step") handlers.onResearchStep?.(msg.step);
        else if (msg.type === "delta") handlers.onDelta?.(msg.content ?? "");
        else if (msg.type === "stock_data") handlers.onStockData?.(msg.stock_data);
        else if (msg.type === "done") handlers.onDone?.({
          message_id: msg.message_id,
          thread_id: msg.thread_id,
          content: msg.content,
          verification: msg.verification,
          comparison: msg.comparison,
        });
        else if (msg.type === "error") handlers.onError?.(msg.message);
      } catch {
        // ignore malformed frames
      }
    }
    if (done) break;
  }
  if (!finished) throw new Error("回答生成中断，请稍后重试。");
}

export async function getStockSignal(code: string, market = "sz") {
  return cached(`sig:${code}:${market}`, 30, async () => {
    const resp = await fetch(`${API_BASE}/signal?code=${encodeURIComponent(code)}&market=${encodeURIComponent(market)}`);
    if (!resp.ok) throw new Error("Signal failed");
    return resp.json();
  });
}

export interface ThreadWatch {
  id: number;
  thread_id: string;
  code: string;
  name: string;
  market: string;
  last_rating?: string;
  last_price?: number;
  last_signal_ts?: number;
  // live signal board state (advice lives on the watch row, not in the chat timeline)
  last_score?: number;
  last_confidence?: number;
  last_advice?: string;
  last_advice_ts?: number;
  last_advice_trigger?: string;
}

export interface ConclusionItem {
  id: number;
  code: string;
  name: string;
  market: string;
  rating: string;
  score: number;
  confidence: number;
  summary: string;
  reason: string;
  components: Array<{ name: string; score: number; detail: string }>;
  trigger: string;
  source: string;
  created_at: string;
}

export async function getThreadWatches(threadId: string) {
  const resp = await apiAuth(`/chat/threads/${encodeURIComponent(threadId)}/watches`);
  if (!resp.ok) throw new Error("加载盯盘失败");
  return resp.json() as Promise<ThreadWatch[]>;
}

export async function addThreadWatch(threadId: string, code: string, market = "sz", name = "") {
  const resp = await apiAuth(`/chat/threads/${encodeURIComponent(threadId)}/watches`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, market, name }),
  });
  if (!resp.ok) {
    const err = await resp.json().catch(() => null);
    throw new Error(err?.detail || "添加盯盘失败");
  }
  return resp.json();
}

export async function removeThreadWatch(threadId: string, code: string, market: string) {
  const resp = await apiAuth(`/chat/threads/${encodeURIComponent(threadId)}/watches?code=${encodeURIComponent(code)}&market=${encodeURIComponent(market)}`, {
    method: "DELETE",
  });
  if (!resp.ok) throw new Error("移除盯盘失败");
  return resp.json();
}

export async function refreshThreadWatch(threadId: string, code: string, market: string) {
  const resp = await apiAuth(`/chat/threads/${encodeURIComponent(threadId)}/watches/refresh`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, market }),
  });
  if (!resp.ok) throw new Error("刷新建议失败");
  return resp.json();
}

/** Conclusion version history for one stock (L3: traceable view changes). */
export async function getConclusions(code: string, market: string, limit = 20) {
  const resp = await apiAuth(`/conclusions?code=${encodeURIComponent(code)}&market=${encodeURIComponent(market)}&limit=${limit}`);
  if (!resp.ok) return { code, items: [] as ConclusionItem[] };
  return resp.json() as Promise<{ code: string; items: ConclusionItem[] }>;
}

/** Latest two conclusions side by side, with which factors flipped. */
export async function getConclusionDiff(code: string, market: string) {
  const resp = await apiAuth(`/conclusions/diff?code=${encodeURIComponent(code)}&market=${encodeURIComponent(market)}`);
  if (!resp.ok) throw new Error("获取结论版本失败");
  return resp.json();
}

export async function getChatThreadMessages(threadId: string) {
  const resp = await apiAuth(`/chat/threads/${threadId}`);
  if (resp.status === 404) throw new Error("找不到这段对话，可能已被删除。");
  if (!resp.ok) throw new Error("对话暂时无法加载，请稍后重试。");
  return resp.json();
}

export async function updateChatThread(threadId: string, data: { title?: string; pinned?: boolean }) {
  const params = new URLSearchParams();
  if (data.title !== undefined) params.set("title", data.title);
  if (data.pinned !== undefined) params.set("pinned", String(data.pinned));
  const resp = await apiAuth(`/chat/threads/${threadId}?${params.toString()}`, { method: "PATCH" });
  if (!resp.ok) throw new Error("Update failed");
  return resp.json();
}

export async function deleteChatThread(threadId: string) {
  const resp = await apiAuth(`/chat/threads/${threadId}`, { method: "DELETE" });
  if (!resp.ok) throw new Error("Delete failed");
  return resp.json();
}

// --- Portfolio APIs ---

export async function getPortfolio(): Promise<Portfolio> {
  const resp = await apiAuth("/portfolio");
  if (!resp.ok) throw new Error("获取持仓失败");
  return resp.json();
}

export async function uploadPortfolioImage(file: File): Promise<{ items: HoldingInput[] }> {
  const formData = new FormData();
  formData.append("file", file);
  const resp = await apiAuth(`/portfolio/upload`, {
    method: "POST",
    body: formData,
  });
  if (!resp.ok) {
    const err = await resp.json().catch(() => null);
    throw new Error(err?.detail || "截图识别失败，请稍后重试");
  }
  return resp.json();
}

export async function updatePortfolioItems(items: HoldingInput[]) {
  const resp = await apiAuth("/portfolio/items", { method: "PUT", body: JSON.stringify({ items }) });
  if (!resp.ok) {
    const error = await resp.json().catch(() => null);
    throw new Error(typeof error?.detail === "string" ? error.detail : "请核对持仓代码、数量和金额后重试");
  }
}

export async function removePortfolioItem(id: number) {
  const resp = await apiAuth("/portfolio/items/" + id, { method: "DELETE" });
  if (!resp.ok) throw new Error("移除失败，请刷新后重试");
}

export async function getStockIndustry(code: string): Promise<string> {
  const resp = await fetch(API_BASE + "/stock-industry?code=" + encodeURIComponent(code));
  if (!resp.ok) throw new Error("行业查询失败");
  return (await resp.json()).sector;
}

export async function watchHolding(id: number): Promise<{ thread_id: string; added: boolean }> {
  const resp = await apiAuth("/portfolio/items/" + id + "/watch", { method: "POST" });
  if (!resp.ok) {
    const err = await resp.json().catch(() => null);
    throw new Error(err?.detail || "加入盯盘失败");
  }
  return resp.json();
}

export async function getPortfolioRisk(signal?: AbortSignal): Promise<PortfolioRisk> {
  const resp = await apiAuth("/portfolio/risk", { signal });
  if (!resp.ok) throw new Error("获取历史风险失败");
  return resp.json();
}

export async function getPortfolioDiagnosis() {
  const resp = await apiAuth(`/portfolio/diagnosis`);
  if (!resp.ok) return { concentration: null, items: [], summary: "" };
  return resp.json();
}

export async function deletePortfolio() {
  const resp = await apiAuth(`/portfolio`, { method: "DELETE" });
  if (!resp.ok) throw new Error("Delete failed");
  return resp.json();
}

export async function getNews(page: number, signal?: AbortSignal): Promise<{ news: NewsItem[]; has_more: boolean }> {
  const resp = await fetch(API_BASE + "/news?page=" + page + "&limit=20", { signal });
  if (!resp.ok) throw new Error("市场资讯暂时不可用");
  return resp.json();
}

export async function getNewsInterests(signal?: AbortSignal): Promise<NewsInterest[]> {
  const resp = await apiAuth("/news/interests", { signal, cache: "no-store" });
  if (!resp.ok) throw new Error("暂时无法读取自选和持仓");
  return resp.json();
}

export interface FundItem { code: string; name: string; fund_type: string }
export interface FundRank extends FundItem {
  nav_date: string;
  nav: number | null;
  daily_return: number | null;
  return_1m: number | null;
  return_3m: number | null;
  return_6m: number | null;
  return_ytd: number | null;
  return_1y: number | null;
  fee: string | null;
}
export interface FundDetail extends FundItem {
  manager: string;
  nav: number;
  nav_date: string;
  daily_return: number | null;
  source: string;
  nav_history: { date: string; nav: number; daily_return: number | null }[];
  period_returns: Record<string, number | null>;
}
export interface FundHoldings {
  quarter: string;
  industry_date: string;
  stocks: { code: string; market: string; name: string; pct: number }[];
  industries: { name: string; pct: number }[];
  source: string;
  warning: string;
}

async function fundData<T>(path: string): Promise<T> {
  const resp = await fetch(API_BASE + "/funds/" + path);
  if (!resp.ok) {
    const error = await resp.json().catch(() => null);
    throw new Error(typeof error?.detail === "string" ? error.detail : "基金数据暂不可用");
  }
  return resp.json();
}

export function searchFunds(keyword: string) {
  return cached("fs:" + keyword, 300, () => fundData<FundItem[]>("search?keyword=" + encodeURIComponent(keyword)));
}

export function getFundNav(code: string) {
  return cached("fn:" + code, 300, () => fundData<FundDetail>("nav?code=" + encodeURIComponent(code)));
}

export function getFundRecommendations() {
  return cached("frec", 300, () => fundData<Record<string, FundRank[]>>("recommend"));
}

export function getFundHoldings(code: string) {
  return cached("fh:" + code, 300, () => fundData<FundHoldings>("holdings?code=" + encodeURIComponent(code)));
}

export async function getGlobalIndices() {
  return cached("gmkt", 30, async () => {
    const resp = await fetch(`${API_BASE}/global-indices`);
    if (!resp.ok) return [];
    return resp.json();
  });
}

// --- User Profile APIs ---

export async function getUserProfile(signal?: AbortSignal) {
  const resp = await apiAuth("/user/profile", { signal });
  if (!resp.ok) throw new Error("投资偏好加载失败");
  return resp.json();
}

export async function getAlerts() {
  const resp = await apiAuth(`/alerts`);
  if (!resp.ok) return { alerts: [], updated_at: null };
  return resp.json();
}

export async function updateUserProfile(data: {
  investment_style?: string;
  risk_preference?: string;
  focus_industries?: string;
  focus_stocks?: string;
}) {
  const resp = await apiAuth(`/user/profile`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!resp.ok) throw new Error('投资偏好保存失败');
  return resp.json();
}

// --- Global Market APIs ---

export async function searchGlobalStocks(keyword: string, market = "hk") {
  const resp = await fetch(`${API_BASE}/global/search?keyword=${encodeURIComponent(keyword)}&market=${market}`);
  if (!resp.ok) return { results: [] };
  return resp.json();
}

export async function getGlobalQuote(code: string, market = "hk") {
  const resp = await fetch(`${API_BASE}/global/quote?code=${encodeURIComponent(code)}&market=${market}`);
  if (!resp.ok) throw new Error("Quote not found");
  return resp.json();
}

export async function getGlobalKline(code: string, market = "hk", days = 120) {
  const resp = await fetch(`${API_BASE}/global/kline?code=${encodeURIComponent(code)}&market=${market}&days=${days}`);
  if (!resp.ok) return { kline: [] };
  return resp.json();
}

export async function getGlobalIndicators(code: string, market = "hk") {
  const resp = await fetch(`${API_BASE}/global/indicators?code=${encodeURIComponent(code)}&market=${market}`);
}
