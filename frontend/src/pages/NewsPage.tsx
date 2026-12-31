import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Button, Empty, Input, Segmented, Select, Skeleton, Tooltip } from "antd";
import { ArrowLeftOutlined, ArrowUpOutlined, LinkOutlined, ReloadOutlined, SearchOutlined } from "@ant-design/icons";
import { getNews, getNewsInterests, getStockInfo, type NewsInterest, type NewsItem } from "../api/client";
import BriefReview from "../components/BriefReview";
import "./news.css";

const channels = [
  { value: "market", label: "市场快讯" }, { value: "watchlist", label: "我的自选" }, { value: "holding", label: "我的持仓" },
] as const;
type Channel = typeof channels[number]["value"];
type Story = NewsItem & { symbols: NewsInterest[] };
const batch = 4;
const keyOf = (s: NewsInterest) => s.market + ":" + (s.code || s.name);
const dateOptions: Intl.DateTimeFormatOptions = {
  timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
};
const dateTime = new Intl.DateTimeFormat("zh-CN", dateOptions);
const fullDateTime = new Intl.DateTimeFormat("zh-CN", { ...dateOptions, year: "numeric" });

function stamp(item: NewsItem, full = false) {
  const time = Date.parse(item.published_at || "");
  if (!Number.isFinite(time)) return "时间未知";
  return full ? fullDateTime.format(time) + " 北京时间" : dateTime.format(time);
}

function combine(market: NewsItem[], interests: NewsInterest[], direct: Record<string, NewsItem[] | null>) {
  const stories = new Map<string, Story>();
  const titles = new Map<string, Story>();
  function add(item: NewsItem, owner?: NewsInterest) {
    const url = item.url.split("#")[0];
    const title = (item.published_at?.slice(0, 10) || "") + item.title.replace(/\s+/g, "");
    const existing = stories.get(url) || titles.get(title);
    const story = existing || { ...item, symbols: [] };
    if (!existing) {
      stories.set(url, story);
      titles.set(title, story);
    }
    const text = item.title + " " + item.intro;
    for (const symbol of interests) {
      const name = symbol.name.trim();
      if (symbol !== owner && (name.length < 2 || /^\d+$/.test(name) || !text.includes(name))) continue;
      if (!story.symbols.includes(symbol)) story.symbols.push(symbol);
    }
  }
  market.forEach(item => add(item));
  for (const s of interests) direct[keyOf(s)]?.forEach(item => add(item, s));
  return [...stories.values()].sort((a, b) => (b.published_at || "").localeCompare(a.published_at || ""));
}

function Reader({ story, open, back, select }: { story: Story; open: boolean; back: () => void; select: () => void }) {
  const { title, intro, source, url, symbols, published_at } = story;
  const backButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (open) backButton.current?.focus({ preventScroll: true });
  }, [open]);
  return <article className="news-reader" aria-label="资讯详情" onFocusCapture={select} onKeyDown={e => {
    if (e.key === "Escape" && backButton.current?.offsetWidth) {
      e.stopPropagation();
      back();
    }
  }}>
    <button ref={backButton} className="news-back" aria-label="返回列表" onClick={back}><ArrowLeftOutlined /> 返回列表</button>
    <div className="news-byline"><strong>{source}</strong><time>{stamp(story, true)}</time>
      <a className="news-original" href={url} target="_blank" rel="noopener noreferrer"><LinkOutlined /> 阅读原文</a>
    </div>
    <h2>{title}</h2>
    {symbols.length > 0 && <div className="news-links">
      {symbols.map(s => {
        const params = new URLSearchParams({ market: s.market, code: s.code, name: s.name });
        const label = s.holding && s.watchlist ? "自选 · 持仓" : s.holding ? "持仓" : "自选";
        return s.code ? <Link key={keyOf(s)} to={(s.market === "fund" ? "/funds?" : "/market?") + params}>
          <span>{label}</span>{s.name}<ArrowUpOutlined rotate={45} />
        </Link> : <span key={keyOf(s)}>{label} · {s.name}</span>;
      })}
    </div>}
    <p className="news-abstract">{intro && intro !== title ? intro : "来源只提供了标题，请打开原文核实详情。"}</p>
    <BriefReview report={{ kind: "news", title, intro, source, published_at }} />
  </article>;
}

export default function NewsPage() {
  const [channel, setChannel] = useState<Channel>("market");
  const [interests, setInterests] = useState<NewsInterest[]>([]);
  const [matching, setMatching] = useState(true);
  const [interestError, setInterestError] = useState(false);
  const [market, setMarket] = useState<NewsItem[]>([]);
  const [direct, setDirect] = useState<Record<string, NewsItem[] | null>>({});
  const [marketError, setMarketError] = useState(false);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [limit, setLimit] = useState(batch);
  const [filter, setFilter] = useState("");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const lastRow = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    setMatching(true);
    setInterestError(false);
    getNewsInterests(controller.signal).then(data => {
      if (!controller.signal.aborted) setInterests(data);
    }).catch(() => { if (!controller.signal.aborted) setInterestError(true); })
      .finally(() => { if (!controller.signal.aborted) setMatching(false); });
    return () => controller.abort();
  }, [revision]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setMarketError(false);
    getNews(page, controller.signal).then(data => {
      if (controller.signal.aborted) return;
      setMarket(prev => page === 1 ? data.news : [...prev, ...data.news]);
      setHasMore(data.has_more);
    }).catch(() => { if (!controller.signal.aborted) setMarketError(true); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [page, revision]);

  const members = useMemo(() => interests.filter(s => channel !== "market" && s[channel]), [channel, interests]);
  const targets = useMemo(() => members.filter(s => s.targeted && (!filter || keyOf(s) === filter)), [members, filter]);
  const batchTargets = useMemo(() => targets.slice(0, limit), [targets, limit]);
  const missing = useMemo(() => batchTargets.filter(s => !(keyOf(s) in direct)), [batchTargets, direct]);
  useEffect(() => {
    if (!missing.length) return;
    let active = true;
    Promise.all(missing.map(async s => {
      try {
        const data = await getStockInfo("stock-news", s.code, s.market);
        return [keyOf(s), "news" in data ? data.news : []] as const;
      } catch {
        return [keyOf(s), null] as const;
      }
    })).then(rows => {
      if (active) setDirect(prev => ({ ...prev, ...Object.fromEntries(rows) }));
    });
    return () => { active = false; };
  }, [missing]);

  const failures = batchTargets.filter(s => direct[keyOf(s)] === null);
  const stories = useMemo(() => {
    const feeds = Object.fromEntries(batchTargets.map(s => [keyOf(s), direct[keyOf(s)]]));
    return combine(market, interests, feeds);
  }, [market, interests, direct, batchTargets]);
  const keyword = query.trim().toLowerCase();
  const visible = stories.filter(item => {
    if (channel !== "market" && !item.symbols.some(s => s[channel] && (!filter || keyOf(s) === filter))) return false;
    return !keyword || [item.title, item.intro, item.source, ...item.symbols.map(s => s.name + " " + s.code)]
      .some(field => field.toLowerCase().includes(keyword));
  });
  const current = visible.find(item => item.url === selected) || visible[0];
  const busy = loading || matching || missing.length > 0;
  const personal = channel !== "market";
  const emptyGroup = personal && !members.length && !interestError;
  const hasError = marketError || interestError || failures.length > 0;

  function backToList() {
    setSelected("");
    requestAnimationFrame(() => lastRow.current?.focus({ preventScroll: true }));
  }

  function resetSelection() {
    setSelected("");
    list.current?.scrollTo(0, 0);
  }

  function refresh() {
    resetSelection();
    setPage(1);
    setLimit(batch);
    setFilter("");
    setInterests([]);
    setDirect({});
    setRevision(n => n + 1);
  }

  return <section className="news-center">
    <div className="news-bar">
      <Segmented options={[...channels]} value={channel} onChange={value => {
        setChannel(value); setFilter(""); setLimit(batch); setQuery(""); resetSelection();
      }} />
      <div className="news-tools">
        {personal && !!members.length && <Select aria-label="筛选标的" className="news-select" value={filter}
          onChange={value => { setFilter(value); resetSelection(); }} showSearch optionFilterProp="label"
          options={[{ value: "", label: "全部标的" }, ...members.map(s => ({ value: keyOf(s), label: s.name + " " + s.code }))]} />}
        <Input prefix={<SearchOutlined />} aria-label="搜索已加载资讯" placeholder="搜索已加载资讯" allowClear value={query}
          onChange={e => { setQuery(e.target.value); resetSelection(); }} />
        <Tooltip title="刷新资讯"><Button type="text" shape="circle" aria-label="刷新资讯" disabled={busy}
          icon={<ReloadOutlined spin={busy} />} onClick={refresh} /></Tooltip>
      </div>
    </div>
    <div className={"news-workspace" + (selected && current ? " is-reading" : "")}>
      <div className="news-list" ref={list} aria-label="资讯列表">
        {hasError && <div className="news-notice" role="alert">
          {marketError && (market.length ? "未能获取新快讯，保留已加载内容。" : "市场快讯加载失败。")}{interestError && "自选与持仓加载失败。"}
          {failures.length > 0 && failures.map(s => s.name).join("、") + "的个股资讯暂不可用。"}
          <Button type="link" size="small" onClick={refresh}>重试</Button>
        </div>}
        {personal && !emptyGroup && !interestError && <div className="news-note">
          {targets.length > 0 && "个股新闻 · " + batchTargets.length + " / " + targets.length + " 只沪深 A 股"}
          {members.some(s => !s.targeted && (!filter || keyOf(s) === filter)) &&
            (targets.length ? "，其他品种按名称匹配快讯" : "按标的名称匹配市场快讯")}
        </div>}
        {visible.map(item => <button type="button" className="news-row" key={item.url}
          aria-current={item === current} onClick={e => { lastRow.current = e.currentTarget; setSelected(item.url); }}>
          <div className="news-meta"><time>{stamp(item)}</time><span>{item.source}</span>
            {item.symbols.some(s => s.holding) && <b>持仓</b>}
            {item.symbols.some(s => s.watchlist) && <b>自选</b>}
          </div>
          <strong>{item.title}</strong>
        </button>)}
        {!visible.length && (busy ? <Skeleton active paragraph={{ rows: 6 }} /> :
          (!hasError || emptyGroup || keyword || filter) && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={emptyGroup
            ? (channel === "holding" ? "暂未录入持仓" : "暂未添加自选") : keyword || filter ? "没有匹配的资讯" : "当前频道暂无资讯"}>
            {emptyGroup ? <Link to={channel === "holding" ? "/holdings" : "/watchlist"}>
              {channel === "holding" ? "前往持仓" : "前往自选"}
            </Link> : (keyword || filter) && <Button shape="round" onClick={() => {
              setQuery(""); setFilter(""); resetSelection();
            }}>清除筛选</Button>}
          </Empty>)}
        {!emptyGroup && <div className="news-more">
          {targets.length > limit && <Button type="link" disabled={busy} onClick={() => setLimit(n => n + batch)}>检索更多个股</Button>}
          {hasMore && !marketError && <Button type="link" disabled={busy} onClick={() => setPage(n => n + 1)}>加载更多快讯</Button>}
        </div>}
      </div>
      {current && <Reader key={current.url} story={current} open={!!selected} back={backToList} select={() => setSelected(current.url)} />}
    </div>
  </section>;
}
