import { useEffect, useState } from "react";
import { Button, Tooltip } from "antd";
import { DownOutlined, InfoCircleOutlined, LoadingOutlined, PieChartOutlined } from "@ant-design/icons";
import { getPortfolioRisk } from "../api/client";
import type { Portfolio, PortfolioRisk } from "../types";
import BriefReview from "./BriefReview";
import "./portfolioDiagnosis.css";

function HistoryRisk({ data, enabled }: { data: Portfolio; enabled: boolean }) {
  const [risk, setRisk] = useState<PortfolioRisk>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setFailed(false);
    getPortfolioRisk(controller.signal).then(setRisk).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [enabled, retry]);

  const included = new Set(risk?.covered_ids);
  const value = data.items.reduce((sum, item) => included.has(item.id) ? sum + item.value : sum, 0);
  const methodology = "取最近最多 120 个交易日的价格，至少需要 30 个共同交易日。股票与 ETF 按当前数量回算，场外基金从录入金额按披露日增长率倒推。年化按 252 日，无风险年利率假设 2.5%。";
  return <div>
    <h3>历史风险模拟 <Tooltip title={methodology}><InfoCircleOutlined tabIndex={0} aria-label={methodology} /></Tooltip></h3>
    {failed ? <p role="alert">暂时无法读取历史行情。<Button type="link" onClick={() => setRetry(n => n + 1)}>重试</Button></p>
      : !risk ? <p role="status"><LoadingOutlined /> 正在对齐交易日…</p>
      : <>
        {risk.message ? <p>{risk.message}</p> : <>
          <dl>
            <div><dt>最大回撤</dt><dd>{risk.max_drawdown == null ? "—" : risk.max_drawdown.toFixed(2) + "%"}</dd></div>
            <div><dt>年化波动率</dt><dd>{risk.annual_volatility == null ? "—" : risk.annual_volatility.toFixed(2) + "%"}</dd></div>
            <div><dt>夏普比率</dt><dd>{risk.sharpe_ratio?.toFixed(2) ?? "—"}</dd></div>
          </dl>
          <p>{risk.start_date} 至 {risk.end_date} · {risk.trading_days} 个收益样本</p>
          <p>覆盖 {included.size} / {data.items.length} 项，占持仓市值 {(value / data.total_value * 100).toFixed(1)}%。</p>
          <p>按当前持仓回算，不代表账户实际收益。</p>
        </>}
        {!!risk.excluded.length && <details>
          <summary>未计入的 {risk.excluded.length} 项</summary>
          {risk.excluded.map(row => <p key={row.id}>{data.items.find(i => i.id === row.id)?.stock_name} · {row.reason}</p>)}
        </details>}
      </>}
  </div>;
}

export default function PortfolioDiagnosis({ portfolio }: { portfolio: Portfolio }) {
  const [open, setOpen] = useState(false);
  const [started, setStarted] = useState(false);
  const data = portfolio.diagnosis;
  if (!data?.concentration || !portfolio.total_value) return null;
  const c = data.concentration;
  return <section className="portfolio-diagnosis">
    <button type="button" className="diagnosis-toggle" aria-expanded={open}
      onClick={() => { setStarted(true); setOpen(!open); }}>
      <PieChartOutlined />
      <strong>持仓诊断</strong>
      <span>{data.summary}</span>
      <b>{open ? "收起" : "展开诊断"} <DownOutlined /></b>
    </button>
    <div hidden={!open}>
      <div className="diagnosis-grid">
        <div>
          <h3>仓位集中度</h3>
          <dl>
            <div><dt title={c.top1_name}>{c.top1_name}</dt><dd>{c.top1_pct.toFixed(1)}%</dd></div>
            {data.items.length > 1 && <div><dt>{data.items.length === 2 ? "两项" : "前三项"}合计</dt><dd>{c.top3_pct.toFixed(1)}%</dd></div>}
          </dl>
          {c.warning && <p className="diagnosis-warning">{c.warning}</p>}
          <p>占比越高，单项波动对组合影响越大。</p>
        </div>
        <div>
          <h3>行业与主题</h3>
          <div className="diagnosis-sectors">
            {data.sectors.map(s => <div key={s.name}>
              <span title={s.name}>{s.name}</span><i><i style={{ width: s.weight_pct + "%" }} /></i>{s.weight_pct.toFixed(1)}%
            </div>)}
            {!!data.unclassified_pct && <div className="diagnosis-unknown">
              <span>未分类</span><i><i style={{ width: data.unclassified_pct + "%" }} /></i>{data.unclassified_pct.toFixed(1)}%
            </div>}
          </div>
          <p>{data.unclassified_pct ? "可在编辑持仓时补充分类。" : "按录入的分类统计。"}基金未穿透到底层资产。</p>
        </div>
        <HistoryRisk data={portfolio} enabled={started} />
      </div>
      <BriefReview report={{ kind: "portfolio" }} />
    </div>
  </section>;
}
