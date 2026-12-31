import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { App, AutoComplete, Button, Empty, Input, Result, Segmented, Skeleton } from "antd";
import { ArrowDownOutlined, ArrowUpOutlined, CheckOutlined, CloseOutlined, LeftOutlined,
  PlusOutlined, SearchOutlined, StarFilled, StarOutlined } from "@ant-design/icons";
import { addToWatchlist, getFundHoldings, getFundNav, getFundRecommendations, getNewsInterests,
  removeFromWatchlist, searchFunds, type FundDetail, type FundHoldings, type FundItem,
  type FundRank, type NewsInterest } from "../api/client";
import FundTrend from "../components/FundTrend";
import BriefReview from "../components/BriefReview";
import "./funds.css";

const categories = { hot: "综合", index: "指数", bond: "债券", qdii: "QDII", commodity: "黄金石油" };
const columns = { nav: "单位净值", return_1y: "近1年", daily_return: "日增长", return_1m: "近1月",
  return_3m: "近3月", return_6m: "近6月", return_ytd: "今年来", fee: "申购费率" };
type Column = keyof typeof columns;
const keys = Object.keys(columns) as Column[];
const percent = (v?: number | null) => v == null ? "—" : (v > 0 ? "+" : "") + v.toFixed(2) + "%";
const color = (v?: number | null) => !v ? "" : v > 0 ? "fund-up" : "fund-down";
const valid = (code: string) => /^[0-9]{6}$/.test(code);
const fundUrl = (code: string) => "/funds?code=" + code;

function Lookup({ compare, choose }: { compare?: boolean; choose: (code: string) => void }) {
  const [value, setValue] = useState("");
  const [results, setResults] = useState<FundItem[]>([]);
  const [hint, setHint] = useState("");
  useEffect(() => {
    const query = value.trim();
    setResults([]);
    if (!query) return;
    let active = true;
    setHint("查找中…");
    const timer = setTimeout(() => {
      searchFunds(query).then(rows => {
        if (active) { setResults(rows); setHint("没有匹配的基金"); }
      }).catch(() => { if (active) setHint("目录暂不可用，可输入六位代码"); });
    }, 250);
    return () => { active = false; clearTimeout(timer); };
  }, [value]);

  const options = results.map(r => ({ value: r.code, label: r.code + "　" + r.name }));
  if (valid(value.trim()) && !results.some(r => r.code === value.trim())) {
    options.unshift({ value: value.trim(), label: "按代码查看 " + value.trim() });
  }
  const label = compare ? "搜索基金加入对比" : "搜索基金名称、代码或拼音";
  return <AutoComplete className="fund-lookup" aria-label={label} value={value} onChange={setValue} allowClear
    options={options} notFoundContent={value.trim() ? hint : null} popupMatchSelectWidth={Math.min(380, window.innerWidth - 32)}
    defaultActiveFirstOption onSelect={code => { setValue(""); choose(code); }}>
    <Input prefix={<SearchOutlined />} maxLength={80} placeholder={label} />
  </AutoComplete>;
}

function Leaderboard({ interests }: { interests: NewsInterest[] }) {
  const navigate = useNavigate();
  const [data, setData] = useState<Record<string, FundRank[]>>();
  const [category, setCategory] = useState("hot");
  const [sort, setSort] = useState<Column>("return_1y");
  const [desc, setDesc] = useState(true);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [chosen, setChosen] = useState<FundItem[]>([]);

  useEffect(() => {
    let active = true;
    setFailed(false);
    getFundRecommendations().then(r => { if (active) setData(r); }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [retry]);
  const items = [...(data?.[category] || [])].sort((a, b) => {
    const left = parseFloat(String(a[sort])), right = parseFloat(String(b[sort]));
    if (isNaN(left) || isNaN(right)) return Number(isNaN(left)) - Number(isNaN(right));
    return desc ? right - left : left - right;
  });
  function toggle(f: FundItem) {
    setChosen(prev => prev.some(item => item.code === f.code) ? prev.filter(item => item.code !== f.code) : [...prev, f]);
  }
  return <>
    <div className="fund-toolbar">
      <Segmented value={category} onChange={setCategory}
        options={Object.entries(categories).map(([value, label]) => ({ value, label }))} />
      <Lookup choose={code => navigate(fundUrl(code))} />
    </div>
    {!!interests.length && <div className="fund-mine"><strong>我的基金</strong>
      {interests.map(f => <Link key={f.code} to={fundUrl(f.code)}>{f.name}<small>{f.holding ? "持仓" : "自选"}</small></Link>)}
    </div>}
    <div className="fund-title">
      <div><h2>基金榜单</h2><small>天天基金 · 按近一年涨幅选取前 12 只</small></div>
      {!!items.length && <span aria-live="polite">按{columns[sort]}{desc ? "降序" : "升序"}排列
        <span className="fund-scroll-hint"> · 左右滚动查看全部指标</span> · 最多对比 3 只</span>}
    </div>
    {chosen.length > 0 && <div className="fund-tray fund-selection">
      {chosen.map(f => <button key={f.code} onClick={() => toggle(f)} title={f.name} aria-label={"移出对比" + f.name}>
        <span>{f.name}</span><CloseOutlined /></button>)}
      <Button type="primary" disabled={chosen.length < 2}
        onClick={() => navigate(fundUrl(chosen[0].code) + "&compare=" + chosen.slice(1).map(f => f.code).join(","))}>
        开始对比（{chosen.length}）
      </Button>
    </div>}
    {failed ? <Result status="warning" title="榜单暂不可用，仍可搜索基金" extra={<Button onClick={() => setRetry(n => n + 1)}>重试</Button>} />
      : !data ? <Skeleton active paragraph={{ rows: 10 }} /> : !items.length ? <Empty description="当前类别暂无数据" />
      : <div className="fund-table-wrap" role="region" aria-label="基金榜单，可横向滚动查看指标" tabIndex={0}>
        <table className="fund-table">
        <thead><tr><th>基金名称</th>{keys.map(key => <th key={key} className={key} aria-sort={sort === key ? (desc ? "descending" : "ascending") : "none"}>
          <button onClick={() => { setDesc(sort !== key || !desc); setSort(key); }}>{columns[key]}
            {sort === key && (desc ? <ArrowDownOutlined /> : <ArrowUpOutlined />)}</button></th>)}<th>对比</th></tr></thead>
        <tbody>{items.map(f => {
          const active = chosen.some(c => c.code === f.code);
          return <tr key={f.code} data-chosen={active}>
            <td><Link to={fundUrl(f.code)} title={f.name}><strong>{f.name}</strong><small>{f.code} · {f.fund_type || "开放式基金"}</small></Link></td>
            {keys.map(key => <td key={key} data-sorted={key === sort} className={key !== "fee" && key !== "nav" ? color(f[key]) : ""}>
              {key === "nav" ? <>{f.nav?.toFixed(4) ?? "—"}<small>{f.nav_date}</small></> : key === "fee" ? f.fee || "—" : percent(f[key])}
            </td>)}
            <td><Button shape="circle" size="small" type={active ? "primary" : "default"} aria-pressed={active}
              aria-label={(active ? "移出对比" : "加入对比") + f.name} disabled={!active && chosen.length >= 3}
              icon={active ? <CheckOutlined /> : <PlusOutlined />} onClick={() => toggle(f)} /></td>
          </tr>;
        })}</tbody>
      </table></div>}
    <p className="fund-note">榜单只展示历史表现，不构成投资建议。各基金净值日期可能不同，费率以销售平台为准。</p>
  </>;
}

function Disclosure({ code }: { code: string }) {
  const [holdings, setHoldings] = useState<FundHoldings>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    getFundHoldings(code).then(data => { if (active) setHoldings(data); }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [code]);
  if (failed) return <p className="fund-note">暂时无法获取持仓披露。</p>;
  if (!holdings) return <Skeleton active paragraph={{ rows: 3 }} />;
  const { stocks, industries, quarter, industry_date } = holdings;
  const total = stocks.reduce((sum, s) => sum + s.pct, 0);
  return <section className="fund-disclosure">
    <div className="fund-title"><div><h2>持仓穿透</h2><small>{holdings.source} · 按基金净值占比展示定期披露，非实时仓位</small></div></div>
    {holdings.warning && <p className="fund-note">{holdings.warning}</p>}
    <div className="fund-exposure">
      <div><h3>重仓股 <small>{quarter}</small></h3>
        {stocks.length ? <p>前 {stocks.length} 大重仓股合计 <b>{total.toFixed(2)}%</b></p> : <p>暂无股票明细</p>}
        {stocks.map(s => <div className="fund-weight" key={s.code + s.market}>
          {s.market ? <Link to={"/market?" + new URLSearchParams({ name: s.name, market: s.market, code: s.code })}>
            {s.name} <small>{s.code}</small></Link> : <span>{s.name} <small>{s.code}</small></span>}
          <i><i style={{ width: s.pct + "%" }} /></i><b>{s.pct.toFixed(2)}%</b>
        </div>)}
      </div>
      <div><h3>行业配置 <small>{industry_date}</small></h3>
        <p>{industries.length ? "按披露行业汇总，未列出的资产不计入" : "暂无行业明细"}</p>
        {industries.map(s => <div className="fund-weight" key={s.name}>
          <span>{s.name}</span><i><i style={{ width: s.pct + "%" }} /></i><b>{s.pct.toFixed(2)}%</b>
        </div>)}
      </div>
    </div>
  </section>;
}

function Study({ code, watched, saved }: {
  code: string; watched: boolean | undefined; saved: (item: FundDetail, value: boolean) => void;
}) {
  const { message } = App.useApp();
  const [params, setParams] = useSearchParams();
  const comparison = params.get("compare") || "";
  const [funds, setFunds] = useState<FundDetail[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [retry, setRetry] = useState(0);
  const main = funds[0];

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    const codes = [...new Set([code, ...comparison.split(",").filter(valid)])].slice(0, 3);
    Promise.allSettled(codes.map(getFundNav)).then(rows => {
      if (!active) return;
      const first = rows[0];
      if (first.status === "rejected") setError(first.reason.message);
      else {
        setFunds(rows.flatMap(r => r.status === "fulfilled" ? [r.value] : []));
        rows.forEach((r, i) => { if (r.status === "rejected") message.warning(codes[i] + " · " + r.reason.message); });
      }
      setLoading(false);
    });
    return () => { active = false; };
  }, [code, comparison, retry]);

  function updateComparison(others: string[]) {
    setLoading(true);
    const next = new URLSearchParams(params);
    if (others.length) next.set("compare", others.join(","));
    else next.delete("compare");
    setParams(next, { replace: true });
  }

  function add(other: string) {
    if (funds.some(f => f.code === other)) return message.info("该基金已在对比中");
    const others = [...funds.slice(1).map(f => f.code), other];
    if (others.join(",") === comparison) setRetry(n => n + 1);
    else updateComparison(others);
  }

  async function toggle() {
    setSaving(true);
    try {
      if (watched) await removeFromWatchlist(code, "fund");
      else await addToWatchlist(code, main.name, "fund");
      saved(main, !watched);
    } catch { message.error("自选更新失败"); }
    finally { setSaving(false); }
  }

  return <>
    <div className="fund-toolbar">
      <Link to="/funds"><LeftOutlined /> 基金列表</Link>
      {main && <div className="fund-actions">
        {loading ? <span>正在加载…</span> : funds.length < 3 && <Lookup compare choose={add} />}
        <Button disabled={watched === undefined} loading={saving} onClick={toggle} icon={watched ? <StarFilled /> : <StarOutlined />}>
          {watched ? "已加自选" : "加入自选"}
        </Button>
      </div>}
    </div>
    {error ? <Result status="warning" title={error} extra={<Button onClick={() => setRetry(n => n + 1)}>重试</Button>} />
      : !main ? <Skeleton active paragraph={{ rows: 8 }} /> : <>
        <header className="fund-identity"><div>
          <h2>{main.name}</h2>
          <small>{[main.code, main.fund_type, main.manager && "基金经理 " + main.manager].filter(Boolean).join(" · ")}</small>
        </div><div><small>单位净值 · {main.nav_date}</small>
          <strong>{main.nav.toFixed(4)} <span className={color(main.daily_return)}>{percent(main.daily_return)}</span></strong>
        </div></header>
        {funds.length > 1 && <div className="fund-tray">
          <strong>对比基金</strong>
          {funds.slice(1).map(f => <button key={f.code} aria-label={"移出对比" + f.name} disabled={loading}
            onClick={() => updateComparison(funds.slice(1).filter(p => p.code !== f.code).map(p => p.code))}>
            <span>{f.name}</span><CloseOutlined /></button>)}
        </div>}
        <div className="fund-overview">
          <FundTrend funds={funds} />
          <aside><h3>阶段收益</h3><small>{main.source} · {main.code}</small>
            {Object.entries(main.period_returns).map(([key, value]) => <div key={key}>
              {key === "成立以来" ? "有记录以来" : key}<b className={color(value)}>{percent(value)}</b></div>)}
          </aside>
        </div>
        <BriefReview report={{ kind: "fund", code }} />
        <Disclosure code={code} />
      </>}
  </>;
}

export default function FundPage() {
  const [params] = useSearchParams();
  const code = params.get("code") || "";
  const [interests, setInterests] = useState<NewsInterest[]>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    setFailed(false);
    getNewsInterests().then(data => {
      if (active) setInterests(data.filter(s => s.market === "fund" && valid(s.code)));
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [retry]);
  function saved(f: FundDetail, watched: boolean) {
    setInterests((prev = []) => [...prev.filter(s => s.code !== f.code),
      { market: "fund", name: f.name, code: f.code, holding: prev.some(s => s.code === f.code && s.holding),
        watchlist: watched, targeted: false }].filter(s => s.watchlist || s.holding));
  }
  return <div className="fund-page"><div className="fund-body">
    {failed && <p className="fund-note" role="alert">暂时无法读取自选和持仓，仍可查阅公开基金资料。
      <Button type="link" onClick={() => setRetry(n => n + 1)}>重试</Button></p>}
    {valid(code) ? <Study code={code} watched={interests?.some(f => f.code === code && f.watchlist)}
      saved={saved} /> : <Leaderboard interests={interests || []} />}
  </div></div>;
}
