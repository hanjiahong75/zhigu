import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { App, Button, Dropdown, Result, Segmented, Skeleton, Tooltip } from "antd";
import {
  BellOutlined, CameraOutlined, DeleteOutlined, EditOutlined, EllipsisOutlined, EyeInvisibleOutlined, EyeOutlined,
  InfoCircleOutlined, PlusOutlined, ReloadOutlined, RightOutlined, RobotOutlined,
} from "@ant-design/icons";
import { getPortfolio, removePortfolioItem, deletePortfolio, watchHolding } from "../api/client";
import { useAuth } from "../api/auth";
import { useChat } from "../api/ChatContext";
import type { Portfolio, PortfolioItem } from "../types";
import HoldingEditor, { kinds, type EditorMode } from "./HoldingEditor";
import PortfolioDiagnosis from "./PortfolioDiagnosis";
import "./holdings.css";

type Kind = PortfolioItem["asset_type"];
const categories = Object.keys(kinds) as Kind[];
const columns = ["市值 / 占比", "持仓成本 / 数量", "现价 / 单位成本", "持有盈亏 / 收益率", "今日盈亏"];
const money = new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const unitPrice = new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
const quoteTime = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });

function Allocation({ data, hidden }: { data: Portfolio; hidden: boolean }) {
  const parts = categories.map(type => {
    const rows = data.items.filter(i => i.asset_type === type);
    const value = rows.reduce((sum, row) => sum + row.value, 0);
    return { type, count: rows.length, percent: data.total_value ? value / data.total_value * 100 : 0 };
  }).filter(p => p.count);
  return <div className="holding-allocation" aria-label="资产分布">
    <div className="holding-ring">
      <svg viewBox="0 0 120 120" aria-hidden="true">
        <circle cx="60" cy="60" r="52" fill="none" stroke="var(--border-color)" strokeWidth="11" />
        {!hidden && parts.map(({ type, percent }, index) => {
          const offset = parts.slice(0, index).reduce((n, part) => n + part.percent, 0);
          const arc = parts.length === 1 ? percent : percent - Math.min(percent / 4, 0.8);
          return <circle key={type} className={type} cx="60" cy="60" r="52" fill="none"
            pathLength="100" stroke="var(--holding-color)" strokeWidth="11" strokeDasharray={arc + " 100"}
            strokeDashoffset={-offset} transform="rotate(-90 60 60)" />;
        })}
      </svg>
      <span><strong>{data.items.length}</strong>项持仓</span>
    </div>
    <div className="holding-legend">
      <b>资产分布</b>
      {parts.map(p => <div key={p.type} className={p.type}>
        <i />{kinds[p.type]}<small>{p.count} 项</small><strong>{hidden ? "•••" : p.percent.toFixed(1) + "%"}</strong>
      </div>)}
    </div>
  </div>;
}

export default function PortfolioPanel({ onOpenWatch }: { onOpenWatch?: () => void }) {
  const { message, modal } = App.useApp();
  const { user } = useAuth();
  const { setInput, threadId, loadThread, loadThreads, loading } = useChat();
  const navigate = useNavigate();
  const privacyKey = "zhigu_holdings_hidden:" + user?.id;
  const [hidden, setHidden] = useState(() => localStorage.getItem(privacyKey) === "1");
  const [data, setData] = useState<Portfolio>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [watching, setWatching] = useState<number>();
  const [editor, setEditor] = useState<EditorMode>();
  const [filter, setFilter] = useState<Kind | "all">("all");

  async function load() {
    setBusy(true);
    setFailed(false);
    try {
      const result = await getPortfolio();
      setData(result);
      setFilter(old => result.items.some(i => i.asset_type === old) ? old : "all");
    } catch {
      setFailed(true);
    } finally { setBusy(false); }
  }
  useEffect(() => { load(); }, []);

  async function watch(item: PortfolioItem) {
    setWatching(item.id);
    try {
      const result = await watchHolding(item.id);
      if (result.added) await loadThreads();
      if (result.thread_id !== threadId) await loadThread(result.thread_id);
      onOpenWatch?.();
      message.success(item.stock_name + (result.added ? "已加入盯盘" : "已在盯盘中"));
    } catch (err) {
      message.error(err instanceof Error ? err.message : "暂时无法加入盯盘");
    } finally {
      setWatching(undefined);
    }
  }

  function confirmRemove(item?: PortfolioItem) {
    modal.confirm({
      title: item ? "移除「" + item.stock_name + "」？" : "清空全部持仓？",
      content: item ? "只移除这一笔持仓。" : "所有类别的持仓都会被删除，无法撤销。",
      okText: item ? "移除" : "全部清空", okButtonProps: { danger: true },
      onOk: async () => {
        try {
          if (item) await removePortfolioItem(item.id);
          else await deletePortfolio();
          message.success(item ? "已移除" : "持仓已清空");
          await load();
        } catch { message.error("操作失败，请刷新后重试"); }
      },
    });
  }

  function number(v: number | null, signed = false, pct = false) {
    if (hidden) return "••••";
    if (v == null) return "—";
    return (signed && v > 0 ? "+" : "") + money.format(v) + (pct ? "%" : "");
  }

  function tone(v: number | null) {
    if (hidden || !v) return "";
    return v > 0 ? "holding-gain" : "holding-loss";
  }

  function open(item: PortfolioItem) {
    if (!item.stock_code) return;
    const params = new URLSearchParams({ code: item.stock_code, market: item.market, name: item.stock_name });
    navigate((item.asset_type === "fund" ? "/funds?" : "/market?") + params);
  }

  if (failed) return <Result status="warning" title="暂时无法读取持仓"
    extra={<Button onClick={load}>重新加载</Button>} />;
  if (!data) return <Skeleton active className="holding-skeleton" />;

  const items = data.items;
  const rows = items.filter(item => filter === "all" || item.asset_type === filter);
  const [total, cents] = number(data.total_value).split(".");
  const add = <Button type="primary" disabled={busy} icon={<PlusOutlined />} onClick={() => setEditor("add")}>添加持仓</Button>;
  const upload = <Button disabled={busy} icon={<CameraOutlined />} onClick={() => setEditor("import")}>截图导入</Button>;
  const mask = <Button type="text" shape="circle" size="small" aria-label={hidden ? "显示金额" : "隐藏金额"}
    icon={hidden ? <EyeInvisibleOutlined /> : <EyeOutlined />} onClick={() => {
      localStorage.setItem(privacyKey, hidden ? "0" : "1");
      setHidden(!hidden);
    }} />;
  const noDaily = items.filter(i => i.daily_return == null).length;
  const dailyTip = "股票和场内 ETF 按当前数量与今日行情相对昨收的价差估算，场外基金按录入的收益日期计算。"
    + (noDaily ? `还有 ${noDaily} 项缺少今日数据，暂不汇总。` : "");

  return <section className="holding-panel">
    {!items.length ? <div className="holding-empty">
      <div className="holding-art" aria-hidden="true">
        <div className="holding-art-back" />
        <div className="holding-art-face"><i /><i /><i /><i /><i /></div>
      </div>
      <h2>添加第一笔持仓</h2>
      <p>把沪深股票、ETF 和场外基金放在一起，查看资产分布和盈亏。</p>
      <div className="holding-actions">{add}{upload}</div>
    </div> : <>
      <div className="holding-summary">
        <div className="holding-balance">
          <div className="holding-caption">持仓总市值（元）{mask}
            <Button type="text" size="small" shape="circle" loading={busy} aria-label="刷新行情"
              title="刷新行情" icon={<ReloadOutlined />} onClick={load} /></div>
          <strong className="holding-total">{total}{cents && <small>.{cents}</small>}</strong>
          <dl>
            <div><dt>持有盈亏</dt><dd className={tone(data.total_profit)}>{number(data.total_profit, true)}</dd></div>
            <div><dt>持有收益率</dt><dd className={tone(data.total_profit_pct)}>{number(data.total_profit_pct, true, true)}</dd></div>
            <div><dt>今日盈亏 <Tooltip title={dailyTip}><InfoCircleOutlined tabIndex={0} aria-label={dailyTip} /></Tooltip></dt>
              {!hidden && noDaily > 0 ? <dd className="holding-pending">缺 {noDaily} 项数据</dd> :
                <dd className={tone(data.total_daily_return)}>{number(data.total_daily_return, true)}</dd>}</div>
          </dl>
        </div>
        <Allocation data={data} hidden={hidden} />
      </div>
      {!busy && !hidden && <PortfolioDiagnosis portfolio={data} />}
      <div className="holding-toolbar">
        <Segmented value={filter} onChange={v => setFilter(v as typeof filter)} options={[
          { label: "全部", value: "all" }, ...categories.map(value => ({ label: kinds[value], value })),
        ]} />
        <div className="holding-actions">
          {upload}{add}
          <Dropdown trigger={["click"]} menu={{ items: [
            { key: "ask", label: "向 AI 提问", icon: <RobotOutlined /> },
            { key: "clear", label: "清空全部持仓", danger: true, icon: <DeleteOutlined /> },
          ], onClick: ({ key }) => {
            if (key === "clear") confirmRemove();
            else { setInput("请根据我的持仓，分析资产分布和需要关注的风险。"); navigate("/home"); }
          } }}>
            <Button type="text" shape="circle" disabled={busy} icon={<EllipsisOutlined />} aria-label="更多持仓操作" />
          </Dropdown>
        </div>
      </div>
      {!rows.length ? <p className="holding-none">暂无{kinds[filter as Kind]}持仓</p>
        : <div className="holding-list">
          <div className="holding-row holding-head">
            <span>名称 / 代码</span>{columns.map(label => <span key={label}>{label}</span>)}<span>操作</span>
          </div>
          {rows.map(item => {
            const fund = item.asset_type === "fund";
            const weight = !hidden && data.total_value ? item.value / data.total_value * 100 : null;
            const detail = item.stock_code ? (fund ? "查看基金净值" : "查看专业行情") : "未填写基金代码";
            return <div className={"holding-row holding-line " + item.asset_type} key={item.id}>
              <button type="button" className="holding-asset" title={item.stock_name + " · " + detail} disabled={!item.stock_code} onClick={() => open(item)}>
                <i>{fund ? "基" : item.asset_type === "etf" ? "ETF" : item.market === "sh" ? "沪" : "深"}</i>
                <span><b>{item.stock_name}</b><small>{item.stock_code || "未填代码"}{!hidden && item.sector && " · " + item.sector}{item.stock_code && <RightOutlined />}</small></span>
              </button>
              <span data-label={columns[0]}><b>{number(item.value)}</b>
                <small className="holding-weight">
                  {weight != null && <i aria-hidden="true"><i style={{ width: weight + "%" }} /></i>}
                  {number(weight, false, true)}
                </small>
              </span>
              <span data-label={columns[1]}><b>{number(item.cost_amount)}</b><small>{fund ? "按金额录入" : hidden ? "••••" : item.quantity.toLocaleString("zh-CN") + (item.asset_type === "stock" ? " 股" : " 份")}</small></span>
              <span data-label={columns[2]}>{fund ? "—" : hidden ? "••••" : <><b>{unitPrice.format(item.current_price)}</b>
                <small>{unitPrice.format(item.cost_price)}</small></>}</span>
              <span data-label={columns[3]} className={tone(item.profit_loss)}><b>{number(item.profit_loss, true)}</b><small>{number(item.profit_pct, true, true)}</small></span>
              <span data-label={columns[4]}>{!hidden && item.daily_return == null ? <b className="holding-pending">暂无数据</b> :
                <b className={tone(item.daily_return)}>{number(item.daily_return, true)}</b>}
                <small title={item.source}>{item.as_of ? quoteTime.format(new Date(item.as_of)) : item.source}</small>
              </span>
              <div className="holding-tools">
                {!fund && onOpenWatch && <Tooltip title={loading ? "请等待当前回答完成" : "加入或查看智能盯盘"}>
                  <Button type="text" shape="circle" loading={watching === item.id} disabled={busy || loading || !!watching}
                    aria-label={"盯盘" + item.stock_name} icon={<BellOutlined />} onClick={() => watch(item)} />
                </Tooltip>}
                <Button type="text" shape="circle" disabled={busy} aria-label={"编辑" + item.stock_name} icon={<EditOutlined />}
                  onClick={() => hidden ? message.info("请先显示金额，再编辑持仓") : setEditor(item)} />
                <Button type="text" shape="circle" disabled={busy} aria-label={"移除" + item.stock_name}
                  icon={<DeleteOutlined />} onClick={() => confirmRemove(item)} />
              </div>
            </div>;
          })}
        </div>}
      <div className="holding-note">市值仅包含已录入的持仓。场外基金按录入金额统计，股票和 ETF 缺少最新报价时依次使用昨收价、录入价。{noDaily > 0 && "缺少今日数据时不汇总今日盈亏。"}</div>
    </>}
    {editor && <HoldingEditor mode={editor} items={items} cancel={() => setEditor(undefined)}
      saved={() => { setEditor(undefined); setFilter("all"); message.success({ key: "holding", content: "持仓已保存" }); load(); }} />}
  </section>;
}
