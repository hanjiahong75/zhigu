# 知股 — AI 智能投研助手

基于 AI 的 A 股智能投研助手，支持自然语言对话、技术分析、持仓管理与基金榜单。

## 已实现功能

- 💬 **AI 对话** — 自然语言交互，Agent 自主调用 17 个工具（行情 / K 线 / 技术指标 / 财务 / 行业估值 / 新闻 / 全球市场 / 策略信号），结合 DeepSeek 生成专业分析
- 📊 **K 线图表** — 交互式 K 线图（MA/MACD/RSI/布林带）+ 分时图，支持日/周/月多周期切换
- 📋 **自选股管理** — 添加/删除自选股，SSE 实时行情推送
- 💼 **持仓管理** — 手动录入股票/ETF/场外基金，自动计算盈亏、夏普比率、最大回撤
- 🧠 **长期记忆** — ChromaDB 向量存储，多次分析的股票自动累积知识
- 🔔 **自主盯盘** — 后台轮询盯盘标的，价格异动或评级变化时主动推送分析更新（无需提问）
- 💰 **基金榜单** — 分类榜单（热门/债券/指数/海外/黄金石油），按近1月/近3月/近6月/今年来/近1年排序对比

## 技术栈

| 层 | 技术 |
|---|---|
| 前端 | React 19 + Vite 6 + Ant Design 5 + lightweight-charts 4 |
| 后端 | FastAPI + SQLAlchemy 2.0 + SQLite（WAL） |
| AI | DeepSeek API（deepseek-chat），Function Calling Agent |
| 记忆 | ChromaDB + sentence-transformers |
| 鉴权 | JWT（python-jose） |

## 快速开始

### 1. 环境要求

- Python 3.10+
- Node.js 18+
- Git

### 2. 安装后端

```bash
cd backend
python -m venv .venv
.venv\Scripts\activate  # Windows
pip install -r requirements.txt
```

### 3. 配置环境变量

```bash
cp backend/.env.example backend/.env
```

编辑 `backend/.env`，至少填写两项：

- `DEEPSEEK_API_KEY`：DeepSeek 开放平台的 API Key，用于对话生成与工具调用
- `JWT_SECRET_KEY`：JWT 签名密钥。**缺失或仍是默认示例值时，后端会拒绝启动并提示生成命令**，可用下面的命令生成：

```bash
python -c "import secrets;print(secrets.token_urlsafe(48))"
```

### 4. 启动

```bash
# 终端 1：后端（Windows 下建议用 venv 的绝对路径，否则 .venv\Scripts\python.exe
# 可能被 PowerShell 当成模块名）
cd backend
& "..\.venv\Scripts\python.exe" run.py

# 终端 2：前端
cd frontend
npm install
npm run dev
```

浏览器打开 http://localhost:5174 （注意端口是 **5174**，不是 5173）

## 项目结构

```
├── backend/           # FastAPI 后端
│   ├── app/
│   │   ├── api/       # API 路由（/api 前缀）
│   │   ├── models/    # 数据库模型（11 张表）
│   │   ├── prompts/   # 5 个分析引擎模板
│   │   ├── utils/     # 时间等通用工具（iso_utc）
│   │   └── services/  # 业务逻辑（Agent/行情/持仓/记忆/盯盘）
│   ├── data/          # SQLite 位置（backend/data/zhigu.db）
│   ├── chroma_db/     # 向量库（独立存储，与主库无关）
│   ├── logs/          # 运行日志
│   └── .env.example   # 环境变量模板
├── frontend/          # React 前端
│   └── src/
│       ├── pages/       # 10 个页面（对话/行情/新闻/自选/基金/持仓…）
│       ├── components/  # UI 组件
│       ├── api/         # API 客户端与 Context
│       └── types/       # TypeScript 类型
└── data/              # 历史遗留目录，非当前数据库位置
```

> 注：连接串是相对路径 `sqlite:///./data/zhigu.db`，由**进程工作目录**决定，
> 所以后端必须从 `backend/` 目录启动，否则会连到另一个空库。

## 时间语义

所有时间以 **UTC** 存储、并以**带时区偏移**的 ISO 串输出（`app/utils/time.py::iso_utc`），
浏览器据此换算本地时间。SQLite 无时区支持，读回来是 naive 值，按 UTC 解释
（`CURRENT_TIMESTAMP` 写的就是 UTC）。
