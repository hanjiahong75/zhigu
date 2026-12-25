import { useEffect, useState, type ReactNode } from "react";
import { Empty, Skeleton } from "antd";
import { getStockInfo, type Financials, type StockNews } from "../api/client";

const metrics = [
  ["revenue", "营业总收入"], ["net_profit", "归母净利润"], ["operating_cash_flow", "经营现金流净额"],
] as const;
const format = (value: number | null, scale = 1) => value == null ? "—"
  : (value / scale).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function AnnualReport({ data }: { data: Financials }) {
  const { periods, valuation } = data;
  return <div className="annual-report">
    <header><h2>年度财务趋势</h2><small>{data.source} · 人民币亿元</small></header>
    {periods.length ? <div className="annual-scroll">
      <table aria-label="各年财务数据，金额单位为人民币亿元">
        <thead><tr><th>指标</th>{periods.map(p => <th key={p.date}>{p.date.slice(0, 4)}</th>)}</tr></thead>
        <tbody>{metrics.map(([key, label]) => {
          const peak = Math.max(1, ...periods.map(p => Math.abs(p[key] ?? 0)));
          return <tr key={key}><th scope="row">{label}</th>
            {periods.map(p => <td key={p.date}>{format(p[key], 1e8)}
              <div className="annual-bar" aria-hidden="true"><i className={(p[key] ?? 0) < 0 ? "negative" : ""}
                style={{ width: Math.abs(p[key] ?? 0) / peak * 100 + "%" }} /></div>
            </td>)}
          </tr>;
        })}</tbody>
      </table>
    </div> : <Empty description="暂无可用年报" />}
    <header><h2>估值</h2><small>{valuation.date ? "截至 " + valuation.date : "暂无估值数据"}</small></header>
    <dl className="study-metrics">
      <div><dt>市盈率 TTM</dt><dd>{format(valuation.pe_ttm)}</dd></div>
      <div><dt>市净率 MRQ</dt><dd>{format(valuation.pb)}</dd></div>
    </dl>
  </div>;
}

interface Props {
  code: string;
  market: string;
  section: "financials" | "stock-news";
  children?: ReactNode;
}

export default function StockInfo({ code, market, section, children }: Props) {
  const [data, setData] = useState<Financials | StockNews | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    getStockInfo(section, code, market)
      .then(result => { if (active) setData(result); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [code, market, section]);

  if (failed) return <Empty description="数据源暂时不可用，请稍后重试" />;
  if (!data) return <Skeleton active />;
  if (!data.supported) return <Empty description="此栏目当前仅支持沪深 A 股个股" />;
  if ("periods" in data) return <><AnnualReport data={data} />{children}</>;
  if (!data.news.length) return <Empty description="暂无相关新闻" />;
  return <div className="study-news">{data.news.map(item =>
    <a key={item.url} href={item.url} target="_blank" rel="noopener noreferrer">
      {item.title}
      <small>{item.source} · {item.published_at ? new Date(item.published_at).toLocaleString("zh-CN", {
        timeZone: "Asia/Shanghai", hour12: false,
      }) : "发布时间未知"}</small>
    </a>
  )}</div>;
}
