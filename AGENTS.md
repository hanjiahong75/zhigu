# AGENTS.md — 知股 (ZhiGu) AI 投研助手

## 项目概览

前后端分离的 A 股智能投研助手。FastAPI 后端 + React 前端，DeepSeek 大模型驱动，
ChromaDB 向量记忆。已实现：Function Calling Agent 自主决策（17 个工具）、RAG 长期记忆、
**实时信号看板 + 后台自主盯盘**，以及 L3 能力（自我纠错闭环 / 跨源数据校验 / 结论版本 diff /
自主触发深度分析）。当前仅 Web 单端。

## 架构

```
Web 端 (localhost:5174)                    backend (localhost:8000)
React 19 + Vite 6 + antd 5                 FastAPI + SQLAlchemy + SQLite(WAL)
lightweight-charts 4 (非 ECharts)                │
      │                                          │
      ├── /api/chat · /api/chat/stream ── Agent(17 tools, ≤5 轮, 每轮 60s)
      ├── /api/quote · /kline · /indicators · /signal · /intraday
      ├── /api/watchlist · /quotes/stream · /alerts
      ├── /api/portfolio · /portfolio/risk · /portfolio/upload
      ├── /api/funds/{search,nav,recommend,holdings} · /global/*
      ├── /api/news · /indices · /global-indices
      ├── /api/auth/* · /user/profile · /chat/threads/*/watches
      └── /api/signals/stream · /conclusions · /kline/verify
                                                 │
      后台常驻（main.py lifespan 启动）             │
      ├── quote_poller   行情轮询（默认 10s）       │
      └── SignalMonitor  因子分重算（默认 30s）      │
                         → 判断该不该出建议          │
                         → 短评 或 自主跑完整 Agent   │
                         → 写 conclusion_versions    │
                         → SSE 推给信号看板（不进对话）│
                                                 │
                            DeepSeek API (云端) · ChromaDB (backend/chroma_db)
                            东方财富 / 新浪 / akshare（行情、基金、财务、新闻源）
```

**单一客户端**：仅 Web 端。原微信（OpenClaw 网关 `/v1/chat/completions`）与 Taro
小程序端已于本次变更中整体移除，系统不再有第二套对外契约。

## 目录结构

```
backend/
  app/
    main.py            FastAPI 入口；lifespan 里校验 JWT_SECRET_KEY 并启动后台服务
    config.py          全部配置（端口/CORS、超时、ChromaDB、轮询间隔）
    api/routes.py      53 个 /api 端点，全在一个文件
    models/
      database.py      SQLite 引擎（已开 WAL）+ get_db() + SessionLocal() + init_db()
      stock.py         11 个 ORM 模型（见下）
    prompts/
      __init__.py      detect_engine() / load_prompt()，按关键词选分析引擎
      *.md             5 个引擎模板：financials / valuation / radar /
                       portfolio_diagnosis / combined
    utils/
      time.py          iso_utc() / as_utc()：统一 UTC 存储 + 带偏移输出
    services/          17 个服务模块，见「服务地图」
  run.py               uvicorn 启动入口（reload=True，会派生 3 层进程）
  monitor.py           独立盯盘守护进程（python monitor.py），写 JSON 告警文件
  tests/               test_signal_service.py、test_live_board.py、
                       test_time_utils.py（unittest，无 pytest）
  .env                 密钥（不入 git）
  .env.example         环境变量模板
  requirements.txt

frontend/src/
  App.tsx              路由 + 布局（RequireAuth 包裹主应用）
  api/
    client.ts          所有 fetch 封装 + 内存 TTL 缓存（cached()）
    auth.tsx           JWT 鉴权上下文
    ChatContext.tsx    聊天状态 + SSE 消费
    ThemeContext.tsx   light/dark/system，把 data-theme 写到 <html>
    useQuoteStream.ts  行情 SSE
  pages/               home · market · news · watchlist · funds · holdings
                       · settings · login · register · user-center
  components/          ChatPanel · ThreadSidebar · KlineChart · ChatStockCard
                       · StockDetailModal · PortfolioPanel · ModuleNav
                       · BottomNav · LiveMarketPanel · MarkdownView 等
  hooks/useIsMobile.ts
  App.css              玻璃拟态外壳、导航栏、组件类
  animations.css       主题 CSS 变量 + 共享组件类（.thread-item / .card-hover 等）
```

## 服务地图（backend/app/services/）

| 文件 | 职责 |
|------|------|
| `agent_tools.py` | **17 个 Function Calling 工具定义 + `execute_tool()` 分发** |
| `chat_service.py` | `chat_full` / `chat_agent` / `chat_agent_stream`（原微信专用死代码 `chat_full_stream` 已移除） |
| `stock_data.py` | A股行情/K线/新闻/基金（akshare + 东方财富 + 新浪），含基金推荐 |
| `global_data.py` | 港股/美股/日经等海外行情、K线、指标 |
| `global_symbols.py` | 无原生搜索接口的市场，热门代码映射 |
| `technical.py` | 纯 Python 技术指标（MA/EMA/MACD/RSI/布林带，无 talib） |
| `signal_service.py` | `compute_signal()` 综合买卖信号与评级（Agent 与盯盘共用） |
| `memory.py` | ChromaDB 向量存储/检索 |
| `retrieval.py` | ChromaDB 语义检索 + SQLite 摘要，构建上下文 |
| `summarizer.py` | 滚动投资日志摘要（每 N 次分析触发一次 LLM 摘要） |
| `portfolio_service.py` | 持仓 OCR/AI 识别 + 行情更新 + 风险与诊断 |
| `quote_poller.py` | **后台**行情轮询，供行情 SSE 推送 |
| `watch_service.py` | 盯盘注册 + 建议策略（`decide_action`/`build_advice`/`store_conclusion`）+ 结论版本 diff |
| `signal_monitor.py` | **后台**信号循环 + 广播 hub；拨动建议生成与深度分析（`SignalMonitor`/`SignalHub`） |
| `auth_service.py` | JWT 签发/校验、密码哈希、用户 CRUD |
| `user_profile_service.py` | 投资偏好画像与上下文构建 |
| `ai_analysis.py` | DeepSeek 单次分析（legacy，主要走 chat_service） |
| `cache_utils.py` | 线程安全的内存 TTL 缓存（`memo_ttl` 装饰器） |

## 数据模型（models/stock.py，11 个）

`WatchlistItem`(watchlist) · `AnalysisCache`(analysis_cache) ·
`InvestmentSummary`(investment_summaries) · `ChatThread`(chat_threads) ·
`ChatMessage`(chat_messages) · `ChatThreadWatch`(chat_thread_watches) ·
`Portfolio`(portfolios) · `PortfolioItem`(portfolio_items) ·
`User`(users) · `UserProfile`(user_profiles) ·
`ConclusionVersion`(conclusion_versions，只追加不修改，供结论版本 diff)

## Agent 工具体系

`agent_tools.py` 注册 **17 个全部只读**的工具（无任何写操作/交易能力）：

| 工具名 | 功能 | 实际调用 |
|--------|------|---------|
| `search_stock` | 搜索 A 股 | `stock_data.search_stocks()` |
| `get_stock_quote` | 实时行情 | `stock_data.get_realtime_quote()` |
| `get_kline_data` | K 线数据 | `stock_data.get_kline_data()` |
| `get_technical_indicators` | 技术指标 | `technical.calc_all_indicators()` |
| `get_market_overview` | 市场指数 | `stock_data.get_market_indices()` |
| `get_watchlist` | 自选股 | DB `WatchlistItem` |
| `get_portfolio` | 持仓 | `portfolio_service.get_portfolio_with_prices()` |
| `get_portfolio_risk` | 风险指标 | `portfolio_service.calc_portfolio_risk()` |
| `retrieve_stock_memories` | 历史记忆 | `memory` / `retrieval` |
| `search_stock_news` | 个股新闻 | `agent_tools._search_stock_news_impl()` |
| `get_financial_data` | 财务摘要 | **内联** `akshare.stock_financial_abstract()` |
| `get_industry_pe` | 行业估值 | **内联** akshare 行业数据 |
| `search_global_stock` | 海外搜索 | `global_data.search_global_stocks()` |
| `get_global_quote` | 海外行情 | `global_data.get_global_quote()` |
| `get_global_kline` | 海外 K 线 | `global_data.get_global_kline()` |
| `get_global_indicators` | 海外指标 | `global_data.get_global_indicators()` |
| `get_strategy_signal` | 策略信号 | `signal_service.compute_signal()` |

- `MAX_AGENT_ITERATIONS = 5`，`AGENT_TIMEOUT_SECONDS = 60`
- `MAX_ANSWER_TOKENS = 4000`，`MAX_RESPONSE_UTF8_BYTES = 32000`（截断兜底）
- `get_kline_data` 的输出额外带 `data_quality`（跨源一致性结论，见「L3 能力」）；模型被告知
  `verdict="冲突"` 时必须声明数据冲突、不得强行下结论
- 注意：`get_financial_data` / `get_industry_pe` 直接在 `agent_tools.py` 内联调 akshare，
  没走 service 层——新增工具建议放回对应 service，别继续膨胀这个文件。

## 后台自主回路（改动前务必理解）

`main.py` 的 lifespan 启动 `QuotePoller` 与 `SignalMonitor`。`SignalMonitor._tick()` 在**无人提问**时：

1. 取 `ChatThreadWatch ∪ WatchlistItem` 的代码集合 → 重算因子分（`compute_signal`，
   `memo_ttl(30)`）→ 广播 `signals` 帧
2. 交易时段内逐条盯盘调用 `decide_action()` 判断该不该出建议 →
   `build_advice()`（1~2 句短评）或 `_run_deep()`（**自主跑一轮完整 Agent**）→
   `store_conclusion()` 写 `conclusion_versions` 并更新 watch 行 → 广播 `advice` 帧

**关键约定：主动建议不进对话时间线。** 它只存在于
① `ChatThreadWatch.last_advice*` 字段 ② `conclusion_versions` 表
③ `/api/signals/stream` 推给右侧 `LiveMarketPanel`。
对话里只应有用户主动提问产生的内容。旧的"写 `ChatMessage` + 推 thread SSE"路径
（`ThreadEventBroker` / `WatchMonitor` / `/api/chat/threads/{id}/stream`）已整体删除，
**不要重新引入**。

因此：改 `compute_signal` 返回结构、`ChatThreadWatch` 字段或帧格式，会同时影响
Agent 工具与看板两条链路，两边都要回归。

## L3 能力（改动前务必理解）

| 能力 | 位置 | 要点 |
|---|---|---|
| **自我纠错闭环** | `chat_service._self_check` / `_revise_once` | 草稿成稿后跑一次"反方审查"（1 次 LLM 调用），返回 `{verdict, issues[], revised_reply}`；判定 revise 时允许**最多 1 轮**工具重取数并改写。结果经 `:__meta__.verification` 透传到前端徽章 |
| **跨源校验** | `stock_data.verify_kline_consistency` | 东财直取 vs 新浪独立比对最新一根（`KLINE_TOLERANCE_PCT`）；**必须用不回退的 `_fetch_em_latest`**，否则回退后自己跟自己比必然"一致"。次源缺失→降级为"未校验"，绝不阻断 |
| **自主深度分析** | `signal_monitor._run_deep` | 仅在"进入强评级"或"得分跳变 ≥ `DEEP_ANALYSIS_SCORE_JUMP`"时触发；限流 `DEEP_ANALYSIS_MIN_INTERVAL_SECONDS`/标的 + 全局信号量 1 + 交易时段门禁 |
| **结论版本 diff** | `watch_service.diff_conclusions` | 每次建议/深度研判都追加一条 `ConclusionVersion`（含五因子快照），可对比"上次→本次"评级、得分与翻转因子 |

`_self_check` 的跳过条件（都要保留，否则每次问候都白花一次 LLM 调用）：未调用工具、
`SELF_CHECK_ENABLED=0`、草稿短于 `SELF_CHECK_MIN_CHARS`。

## 关键约定

### 后端

- **HTTP 客户端**: 统一 `curl_cffi.requests`（导入为 `from curl_cffi import requests`），不要引入 httpx/aiohttp
- **DB 会话**: 路由用 `Depends(get_db)`；Service 层手动 `SessionLocal()` + try/finally
- **单一 Router**: `router = APIRouter(prefix='/api')`。原 `wechat_router`（无前缀，供 OpenClaw 调用）已随微信接入移除
- **国际化**: 所有用户提示、system prompt、错误消息用中文
- **API Key**: `os.getenv("DEEPSEEK_API_KEY")`，config.py 提供模块级变量
- **Agent 模式**: `/api/chat` 与 `/api/chat/stream` 默认走 Agent（Function Calling），无需切换
- **流式协议**: SSE `data: {json}\n\n`，结束 `data: [DONE]\n\n`，元数据 `:__meta__{json}`
- **缓存**: 复用 `cache_utils.memo_ttl(seconds)`，别自己造缓存
- **JSON 安全**: 数值字段必须 `pd.notna()` 兜底。裸 `NaN` 会被序列化成非法 JSON 的
  `NaN` 字面量，前端 `JSON.parse` 直接抛错、整页白屏
- **主动建议不进对话**: 见「后台自主回路」。改盯盘/建议时不要往 `chat_messages` 写东西
- **后台调 Agent 必须离线程**: `chat_agent` 是 `async def` 但内部全是**阻塞** `requests`，
  直接在事件循环里 await 会冻结所有 SSE 流。后台调用统一走
  `asyncio.to_thread(lambda: asyncio.run(chat_agent(...)))`（见 `signal_monitor._run_agent_sync`）

### 前端

- **K 线库**: `lightweight-charts` 4.x（**不是 ECharts**），类型签名见 `types/index.ts`
- **组件库**: Ant Design 5.x + @ant-design/icons
- **状态管理**: 无全局库，React useState/useEffect + Context
- **API 调用**: 全部封装在 `api/client.ts`，组件不直接写 fetch
- **样式**: 优先用主题 CSS 变量（`--bg-secondary` / `--text-muted` / `--border-color` /
  `--thread-hover-bg` / `--card-shadow`，定义在 `animations.css`），深色模式自动适配
- **可复用类**: `.card-hover`、`.apple-stagger`（最多 10 个子元素错峰入场）、`.page-enter`

### 通用

- **编码**: 所有文件 UTF-8；PowerShell 终端乱码是显示问题，不是文件编码问题
- **环境变量**: python-dotenv 加载 `backend/.env`，模板 `backend/.env.example`
- **根目录遗留文件**: `main.py`、`_frontend_phase1.py`、`_gen_stock.py`、`concept_db.py`、
  `test_sina.py` 等为历史遗留，不要修改也不要删

## 启动命令

```bash
# 后端（必须用项目 venv 的绝对路径，PowerShell 下 .venv\Scripts\python.exe
# 会被当成模块名而报 "无法加载模块 .venv"）
cd backend
& "D:\知股app - 前后端分离版本\.venv\Scripts\python.exe" run.py

# 前端（端口是 5174，不是 5173）
cd frontend
npm run dev

# 独立盯盘守护（可选，与后端内置 SignalMonitor 独立）
cd backend
python monitor.py
```

- 后端 `run.py` 用 `reload=True`，会派生 **3 层进程**（pwsh → reloader → server worker）。
  重启时要杀整棵树，只杀 reloader 会留下孤儿。
- **缺少 `JWT_SECRET_KEY` 时后端直接拒绝启动**（`main.py` 显式 raise）：
  `python -c "import secrets;print(secrets.token_urlsafe(48))"`

## 关键配置（config.py）

| 项 | 默认值 |
|----|--------|
| `CORS_ORIGINS` | `localhost/127.0.0.1/zhigu.local` 的 **5174** 端口 |
| `QUOTE_POLL_INTERVAL_SECONDS` | 10（`QUOTE_POLL_CHUNK_SIZE` 50） |
| `SIGNAL_LOOP_INTERVAL_SECONDS` | 30（因子分重算节奏；`compute_signal` 本身缓存 30s） |
| `RATING_STABLE_SECONDS` | 300（评级需稳定这么久才允许出建议，防抖动刷屏） |
| `SELF_CHECK_ENABLED` / `SELF_CHECK_MIN_CHARS` | `1` / 120（反方验证开关与最短草稿） |
| `DEEP_ANALYSIS_ENABLED` / `DEEP_ANALYSIS_MIN_INTERVAL_SECONDS` | `1` / 1800 |
| `DEEP_ANALYSIS_SCORE_JUMP` | 0.3（得分跳变阈值，触发深度分析） |
| `KLINE_TOLERANCE_PCT` | 0.5（跨源一致性容差，4 倍内算"轻微偏差"） |
| `SUMMARY_INTERVAL` | 10（每 10 次分析触发一次摘要） |
| `CHROMA_DB_PATH` / `CHROMA_COLLECTION` | `backend/chroma_db` / `stock_analyses` |
| `EMBEDDING_MODEL` | `paraphrase-multilingual-MiniLM-L12-v2` |

`requirements.txt` 里 `easyocr` 是**注释掉的可选项**（依赖 torch，数 GB）；未安装时
持仓截图识别自动降级，不报错。

## 常见陷阱

- **不要引入 httpx/aiohttp**: 项目统一 `curl_cffi.requests`
- **不要在 Service 层使用 `Depends(get_db)`**: 那是路由专用
- **不要删除根目录遗留文件**（`main.py`、`_frontend_phase1.py` 等）
- **`execute_tool()` 返回 JSON 字符串**（`json.dumps`），不是 dict；会作为 tool message content 发给 LLM
- **lightweight-charts ≠ ECharts**: 前端 K 线用的是 lightweight-charts
- **`.venv\Scripts\python.exe` 在 PowerShell 下需写成绝对路径或 `&`**，否则报模块名错误
- **端口是 5174**：`vite.config.ts` 写死 `port: 5174`，`CORS_ORIGINS` 也只允许 5174
- **数据库路径随进程 CWD 变**：`database.py` 用的是相对路径 `sqlite:///./data/zhigu.db`，
  所以**必须从 `backend/` 目录启动后端**；否则会连到另一个库（仓库根目录还留有一个 7 月的旧库
  `data/zhigu.db`，数据不同，会造成"写入成功却查不到"的假象）。用脚本读写 DB 时务必显式写绝对路径。
- **时间一律走 `iso_utc()`**：不要直接 `.isoformat()`。SQLite 读回的是 naive 值，而它本来就是 UTC
  （`CURRENT_TIMESTAMP` 写的就是 UTC），`iso_utc` 会按 UTC 补齐偏移后输出，浏览器才能正确换算本地时间。
  直接输出 naive 串会被 JS 当成本地时间，静默偏 8 小时。
- **SQLite 已开 WAL**：`database.py` 在连接时设 `journal_mode=WAL` + `busy_timeout=5000`。
  不要移除——后台盯盘与请求同时写库时正是靠它避免 `database is locked`。
- **改数据库连接相关代码后跑一次真实写入**：`unittest discover -s tests` 只覆盖纯函数，
  连不上库也能通过；至少手动发一条聊天消息确认自增与时间戳正常。
- **图表/组件类改动怎么验**：`npx tsc --noEmit` 必须为 0；前端 dev server 不做类型检查，
  所以类型错误不会在浏览器里暴露。`playwright` 已是前端依赖，可用隔离探针页
  （临时 HTML + 渲染目标组件）绕过登录直接验证组件

## 当前定级（供参考）

按通用「L0–L5 智能体分级」，本项目现处于 **L3 起点**：具备工具编排、多轮规划、记忆闭环、
**自主触发**（异动时自行跑完整研判）、**自我纠错**（反方验证 + 冲突重取数）、
**跨源仲裁**（双源一致性校验）与**结论可追溯**（版本 diff）。

仍未达更高等级，因为：17 个工具**全只读**（无写权限）、无自设长程目标。
系统提示词明确禁止买卖建议与目标价，是**主动设计的合规上限**，不是能力缺口。
