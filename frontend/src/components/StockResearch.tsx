import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Alert, Button, Skeleton } from "antd";
import { ArrowDownOutlined, ArrowUpOutlined, CheckOutlined, ClockCircleOutlined, LeftOutlined, StarOutlined } from "@ant-design/icons";
import { PERIODS, recordStockView, sendChatMessageStream, type ChatStreamStockData, type ReportComparison, type Verification } from "../api/client";
import { useChat } from "../api/ChatContext";
import { useTheme } from "../api/ThemeContext";
import type { IndicatorsData, KlineItem, StockQuote } from "../types";
import KlineChart from "./KlineChart";
import StockInfo from "./StockInfo";
import ResearchReport from "./ResearchReport";

interface Props {
  code: string;
  name: string;
  market: string;
  quote: StockQuote | null;
  quoteNotice?: string;
  indicators: IndicatorsData | null;
  kline: KlineItem[];
  period: string;
  busy: boolean;
  error: string | null;
  saved: boolean;
  onSave: () => void;
  onBack: () => void;
  onMore: () => void;
  onPeriod: (period: string) => void;
}

const number = (v?: number | null) => v != null && Number.isFinite(v) ? v.toFixed(2) : "—";
const quoteTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
});

function DayRange({ low, high, price }: StockQuote) {
  const position = low != null && high != null && Number.isFinite(high) && low > 0 &&
    low < high && price >= low && price <= high ? (price - low) / (high - low) * 100 : null;
  return <div className="study-range">
    <span>最低 <b>{number(low)}</b></span>
    <div className="range-track" title={position != null ? "现价 " + number(price) : undefined} aria-hidden="true">
      {position != null && <i style={{ width: position + "%" }} />}
    </div>
    <span>最高 <b>{number(high)}</b></span>
  </div>;
}

export default function StockResearch({
  code, name, market, quote, quoteNotice, indicators, kline, period, busy, error, saved,
  onSave, onBack, onMore, onPeriod,
}: Props) {
  const { isDark } = useTheme();
  const { loadThread, loadThreads, loading } = useChat();
  const navigate = useNavigate();
  const [tab, setTab] = useState("行情");
  const [expanded, setExpanded] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [answer, setAnswer] = useState("");
  const [failure, setFailure] = useState("");
  const [conversation, setConversation] = useState("");
  const [topic, setTopic] = useState("");
  const [snapshot, setSnapshot] = useState<ChatStreamStockData | null>(null);
  const [status, setStatus] = useState("");
  const [verification, setVerification] = useState<Verification>();
  const [comparison, setComparison] = useState<ReportComparison | null>();
  const isFinance = topic === "财务摘要";
  const toggleReport = generating || (!!topic && !isFinance);
  const request = useRef<AbortController | null>(null);
  const report = useRef<HTMLElement>(null);
  const latest = kline[kline.length - 1];
  const label = quote?.name || name;

  const recorded = useRef(false);
  useEffect(() => {
    if (!quote || recorded.current) return;
    recorded.current = true;
    recordStockView({ code, market, name: label }).catch(() => { /* 浏览记录不影响看盘 */ });
  }, [quote, code, market, label]);

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (expanded) report.current?.scrollIntoView({ block: "start" });
  }, [expanded, topic]);

  // A quote has its own conversation. Streaming into the active chat would replace its draft.
  const analyze = async (finance = false) => {
    if (generating) return;
    const controller = new AbortController();
    request.current = controller;
    setExpanded(true);
    setGenerating(true);
    setTopic(finance ? "财务摘要" : "投研报告");
    setStatus("正在准备分析…");
    setVerification(undefined);
    setComparison(undefined);
    setAnswer("");
    setFailure("");
    setConversation("");
    setSnapshot(null);
    const mainland = !finance && (market === "sh" || market === "sz") && /^\d{6}$/.test(code);
    const prompt = mainland ? "多周期投研报告" : finance
      ? "请查询最新财务摘要，注明报告期、来源和数据缺口，分析营收、利润和现金流。"
      : "请仅使用该市场的数据，依次用 Markdown 二级标题综合判断、日线、周线、月线、技术面、基本面、风险提示。注明日期与来源，缺失周期明确说明，不用日线替代。";
    let complete = false;
    try {
      await sendChatMessageStream(
        label + "（" + market.toUpperCase() + " " + code + "）" + prompt,
        "", {
          onStatus: setStatus,
          onResearchStep: step => setSnapshot(prev => ({
            ...prev, research_steps: [...(prev?.research_steps ?? []), step],
          })),
          onDelta: chunk => {
            setStatus("正在撰写…");
            setAnswer(text => text + chunk);
          },
          onStockData: data => {
            if (data?.stock_code === code && (!data.market || data.market === market)) setSnapshot(data);
          },
          onDone: info => {
            if (!info.content) return;
            complete = true;
            setAnswer(info.content);
            setVerification(info.verification);
            setComparison(info.comparison);
            setConversation(info.thread_id || "");
            loadThreads();
          },
          onError: message => setFailure(message),
        }, controller.signal, mainland ? { code, market } : undefined,
      );
      if (!complete) setFailure(previous => previous || "未收到完整分析，请稍后重试。");
    } catch {
      setFailure(controller.signal.aborted ? "已停止生成。" : "分析暂时不可用，请稍后重试。");
    } finally {
      setGenerating(false);
    }
  };

  const last = (series?: (number | null)[]) => series?.[series.length - 1];
  const metrics = [
    ["MA5", last(indicators?.ma?.ma5)], ["MA20", last(indicators?.ma?.ma20)],
    ["MACD", last(indicators?.macd?.macd)], ["RSI 14", last(indicators?.rsi?.rsi14)],
    ["布林上轨", last(indicators?.bollinger?.upper)], ["布林下轨", last(indicators?.bollinger?.lower)],
  ] as const;

  return <div className="stock-scroll">
    <article className="stock-study">
      <header className="study-header">
        <button type="button" onClick={onBack} className="study-back"><LeftOutlined /> 返回</button>
        <div className="study-actions">
          <Button shape="round" icon={saved ? <CheckOutlined /> : <StarOutlined />} onClick={onSave}>
            {saved ? "已加自选" : "加自选"}
          </Button>
          <Button shape="round" type="primary" icon={<svg width="18" height="18" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
            <path d="M8 3Q9 10 15 11Q9 12 8 19Q7 12 1 11Q7 10 8 3M15 0Q15.5 4 19 4.5Q15.5 5 15 9Q14.5 5 11 4.5Q14.5 4 15 0"/>
          </svg>}
            onClick={() => toggleReport ? setExpanded(!expanded) : analyze()}
            aria-expanded={toggleReport && expanded}>
            {toggleReport ? (expanded ? "收起分析" : "展开分析") : "生成投研报告"}
          </Button>
        </div>
      </header>
      <div className="study-overview">
        <div>
          <div className="study-identity"><h1>{label}</h1><span>{market.toUpperCase()} · {code}</span></div>
          {quote && <>
            <div className="study-price">
              <strong>{number(quote.price)}</strong>
              <span className={quote.change_pct > 0 ? "rise" : quote.change_pct < 0 ? "fall" : ""}>
                {quote.change_amount != null && (quote.change_amount > 0 ? "+" : "") + number(quote.change_amount)}
                <b>
                  {quote.change_pct > 0 ? <ArrowUpOutlined /> : quote.change_pct < 0 ? <ArrowDownOutlined /> : null}
                  {quote.change_pct > 0 && "+"}{number(quote.change_pct)}%
                </b>
              </span>
            </div>
            <div className="study-asof">
              <ClockCircleOutlined /> {quote.source && quote.source + " · "}
              {quote.as_of && Number.isFinite(Date.parse(quote.as_of))
                ? quoteTime.format(new Date(quote.as_of)) + " 北京时间" : "未提供报价时间"}
              {quoteNotice && " · " + quoteNotice}
            </div>
          </>}
        </div>
        {quote && <div className="study-facts">
          <DayRange {...quote} />
          <dl>
            <div><dt>今开</dt><dd>{number(quote.open)}</dd></div>
            <div><dt>昨收</dt><dd>{number(quote.pre_close)}</dd></div>
            <div><dt>成交额</dt><dd>{quote.amount != null && quote.amount >= 1e8 ? number(quote.amount / 1e8) + " 亿" : number(quote.amount)}</dd></div>
            <div><dt>换手率</dt><dd>{quote.turnover == null ? "—" : number(quote.turnover) + "%"}</dd></div>
          </dl>
        </div>}
      </div>
      {error && <Alert type="warning" message={error} showIcon />}
      {!quote && !error && <Skeleton active />}
      {quote && <>
        <div className="study-tabs">
          <div role="group" aria-label="个股详情">
            {["行情", "技术指标", "财务", "新闻"].map(title =>
              <button key={title} type="button" aria-pressed={tab === title} onClick={() => setTab(title)}>{title}</button>)}
          </div>
          {tab === "技术指标" && <span>{busy ? "更新中…" : latest && [latest.source, PERIODS[period] + " 截至 " + latest.date].filter(Boolean).join(" · ")}</span>}
        </div>
        <div hidden={tab !== "行情"} className="study-chart">
          <KlineChart compact busy={busy} isDark={isDark} data={busy ? [] : kline} stockName={label} stockCode={code} market={market}
            indicators={busy ? null : indicators} klt={period} onPeriodChange={onPeriod} onLoadMore={onMore} prevClose={quote.pre_close} />
        </div>
        {tab === "技术指标" && <dl className="study-metrics">
          {metrics.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value == null ? "暂无数据" : number(value)}</dd></div>)}
        </dl>}
        {tab === "财务" && <StockInfo key="financials" code={code} market={market} section="financials">
          <Button shape="round" disabled={generating} onClick={() => isFinance ? setExpanded(!expanded) : analyze(true)}>
            {isFinance ? (expanded ? "收起摘要" : "展开摘要") : "AI 解读财务"}
          </Button>
        </StockInfo>}
        {tab === "新闻" && <StockInfo key="news" code={code} market={market} section="stock-news" />}
      </>}
      {expanded && <section ref={report} className="study-report" aria-label={"AI " + topic} aria-busy={generating}>
        <ResearchReport title={topic} stock={label} symbol={market.toUpperCase() + " · " + code}
          answer={answer} snapshot={snapshot} verification={verification} comparison={comparison} failure={failure}
          status={generating ? status : ""} onToggle={() => setExpanded(false)}
          onAction={() => generating ? request.current?.abort() : analyze(isFinance)}
          onFollow={conversation && !loading ? () => { loadThread(conversation); navigate("/home"); } : undefined} />
      </section>}
    </article>
  </div>;
}
