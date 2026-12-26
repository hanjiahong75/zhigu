import { useEffect, useState } from "react";
import { Alert, Button, Checkbox, Image, Input, InputNumber, Modal, Segmented, Upload } from "antd";
import { CloudUploadOutlined, DeleteOutlined } from "@ant-design/icons";
import { getStockIndustry, getStockQuote, searchFunds, updatePortfolioItems, uploadPortfolioImage } from "../api/client";
import type { HoldingInput, PortfolioItem } from "../types";

export const kinds = { stock: "股票", etf: "场内 ETF", fund: "场外基金" };
type Kind = keyof typeof kinds;
export type EditorMode = "add" | "import" | PortfolioItem;
type Draft = HoldingInput & { replace?: boolean };

const today = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date());
const codePattern = { stock: /^(00|30|60|68)\d{4}$/, etf: /^(5\d|15|16)\d{4}$/, fund: /^\d{6}$/ };

function sameAsset(a: HoldingInput, b: HoldingInput) {
  if (a.asset_type !== b.asset_type) return false;
  if (a.stock_code && b.stock_code) return a.stock_code === b.stock_code;
  return a.asset_type === "fund" && !!a.stock_name.trim() && a.stock_name.trim() === b.stock_name.trim();
}

function validate(d: Draft) {
  const fund = d.asset_type === "fund";
  if ((!fund || d.stock_code) && !codePattern[d.asset_type].test(d.stock_code)) return "请核对类别和六位代码";
  if (!d.stock_name.trim()) return "请填写名称";
  if (fund) {
    if (!(d.holding_amount && d.holding_amount > 0 && d.cost_amount && d.cost_amount > 0)) return "持有金额和持仓成本必须大于零";
    if (d.daily_return != null && (!d.daily_date || d.daily_date > today())) return "请选择实际收益日期";
  } else {
    if (!d.quantity || !Number.isInteger(d.quantity) || d.quantity < 1) return "持有数量必须是正整数";
    if (!d.cost_price || d.cost_price <= 0 || !d.current_price || d.current_price <= 0) return "请填写有效的单位成本和参考现价";
  }
}

function EntryFields({ draft, change }: { draft: Draft; change: (patch: Partial<Draft>) => void }) {
  const [looking, setLooking] = useState<"quote" | "industry">();
  const [hint, setHint] = useState("");
  const { asset_type: type, stock_code: code } = draft;
  const fund = type === "fund";
  async function lookup(industry = false) {
    setLooking(industry ? "industry" : "quote");
    setHint("");
    try {
      if (industry) {
        const sector = await getStockIndustry(code);
        if (!sector) throw new Error();
        change({ sector });
        setHint("行业来自东方财富，可手动修改。");
      } else if (fund) {
        const found = (await searchFunds(code)).find((f: { code: string }) => f.code === code);
        if (!found?.name) throw new Error();
        change({ stock_name: found.name });
      } else {
        const market = /^[56]/.test(code) ? "sh" : "sz";
        const quote = await getStockQuote(code, market, true);
        if (!quote?.name || !(quote.price > 0) || quote.code !== code || quote.market !== market) throw new Error();
        change({ stock_name: quote.name, current_price: quote.price });
        if (quote.source) setHint("参考价来源为" + quote.source);
      }
    } catch {
      setHint("暂未查到，请核对代码或手动填写。");
    } finally {
      setLooking(undefined);
    }
  }

  function number(key: "quantity" | "cost_price" | "current_price" | "holding_amount" | "cost_amount" | "daily_return", label: string, precision = 2) {
    return <label>{label}
      <InputNumber value={draft[key] ?? null} controls={false} precision={precision} placeholder={key === "daily_return" ? "选填，亏损填负数" : "请输入"}
        onChange={value => change({ [key]: value ?? undefined })} />
    </label>;
  }

  return <>
    <Segmented value={type} disabled={!!looking} options={Object.entries(kinds).map(([value, label]) => ({ value, label }))}
      onChange={value => { change({ asset_type: value as Kind, sector: "", replace: false }); setHint(""); }} />
    <div className="holding-form-grid">
      <label>代码{fund && "（选填）"}
        <Input value={code} maxLength={6} disabled={!!looking} placeholder="六位代码" inputMode="numeric"
          onChange={e => { change({ stock_code: e.target.value.trim(), sector: "", replace: false }); setHint(""); }}
          suffix={<Button type="link" size="small" disabled={!!looking || !codePattern[type].test(code)} loading={looking === "quote"}
            onClick={() => lookup()}>{fund ? "查名称" : "查行情"}</Button>} />
      </label>
      <label>名称<Input value={draft.stock_name} maxLength={50} disabled={!!looking} placeholder="输入名称或通过代码查询"
        onChange={e => change({ stock_name: e.target.value, replace: false })} /></label>
      {fund ? <>
        {number("holding_amount", "持有金额（元）")}
        {number("cost_amount", "持仓成本（元）")}
        {number("daily_return", "单日收益（元）")}
        <label>收益日期<Input type="date" disabled={draft.daily_return == null} max={today()} value={draft.daily_date ?? ""}
          onChange={e => change({ daily_date: e.target.value })} /></label>
      </> : <>
        {number("quantity", type === "stock" ? "持有数量（股）" : "持有数量（份）", 0)}
        {number("cost_price", "单位成本（元）", 4)}
        {number("current_price", "参考现价（元）", 4)}
      </>}
      <label>行业 / 主题（选填）
        <Input value={draft.sector ?? ""} maxLength={50} disabled={!!looking} placeholder={fund ? "例如，消费" : "用于统计持仓分布"}
          onChange={e => change({ sector: e.target.value })}
          suffix={type === "stock" && <Button type="link" size="small" disabled={!!looking || !codePattern.stock.test(code)}
            loading={looking === "industry"} onClick={() => lookup(true)}>查行业</Button>} />
      </label>
    </div>
    {!fund && <p className="holding-hint">优先使用市场报价，其次用昨收价，均缺失时使用录入价。</p>}
    {hint && <div className="holding-hint" role="status">{hint}</div>}
  </>;
}

export default function HoldingEditor({ mode, items, cancel, saved }: {
  mode: EditorMode; items: PortfolioItem[]; cancel: () => void; saved: () => void;
}) {
  const importing = mode === "import";
  const editing = typeof mode !== "string";
  const [drafts, setDrafts] = useState<Draft[]>(() => {
    if (importing) return [];
    if (editing) return [{ ...mode, daily_date: mode.daily_return == null ? today() : mode.daily_date }];
    return [{ asset_type: "stock", stock_name: "", stock_code: "", daily_date: today() }];
  });
  const [file, setFile] = useState<File>();
  const [preview, setPreview] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!file) return;
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  function change(i: number, patch: Partial<Draft>) {
    setError("");
    setDrafts(rows => rows.map((d, index) => index === i ? { ...d, ...patch } : d));
  }

  const matches = drafts.map(d => items.find(item => item.id !== d.id && sameAsset(item, d)));
  const choosing = importing && !drafts.length;
  async function submit() {
    setError("");
    setBusy(true);
    try {
      if (choosing) {
        if (!file) return;
        const result = await uploadPortfolioImage(file);
        if (!result.items.length) throw new Error("未识别到持仓，请换一张截图");
        setDrafts(result.items);
        return;
      }
      const inputs = drafts.map((d, i): HoldingInput => {
        const match = matches[i];
        const issue = validate(d)
          || (drafts.slice(0, i).some(other => sameAsset(d, other)) && "本次导入有重复持仓，请保留一条")
          || (match && !d.replace && "请核对已有持仓");
        if (issue) throw new Error((importing ? "第 " + (i + 1) + " 条，" : "") + issue);
        const base = { id: d.id ?? match?.id, asset_type: d.asset_type, stock_name: d.stock_name.trim(),
          stock_code: d.stock_code || match?.stock_code || "", sector: d.sector?.trim() || match?.sector || "" };
        return d.asset_type === "fund"
          ? { ...base, holding_amount: d.holding_amount, cost_amount: d.cost_amount,
              daily_return: d.daily_return, daily_date: d.daily_return != null ? d.daily_date : null }
          : { ...base, quantity: d.quantity, cost_price: d.cost_price, current_price: d.current_price };
      });
      await updatePortfolioItems(inputs);
      saved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "操作失败，请重试");
    } finally {
      setBusy(false);
    }
  }

  return <Modal open title={choosing ? "截图导入" : importing ? "核对持仓" : editing ? "编辑持仓" : "添加持仓"}
    className="holding-editor" width={importing && !choosing ? 830 : 560} centered
    onCancel={cancel} maskClosable={false} closable={!busy} keyboard={!busy} cancelButtonProps={{ disabled: busy }}
    okText={choosing ? "开始识别" : importing ? `确认保存 ${drafts.length} 条` : "保存持仓"}
    onOk={submit} confirmLoading={busy} okButtonProps={{ disabled: choosing && !file }}>
    {choosing ? <>
      <Upload.Dragger accept="image/*" showUploadList={false} disabled={busy} beforeUpload={image => {
        if (!image.type.startsWith("image/") || image.size > 10 * 1024 * 1024) {
          setError("请选择 10 MB 以内的图片");
          setFile(undefined);
        } else { setFile(image); setError(""); }
        return false;
      }}>
        {file && preview ? <img src={preview} alt="持仓截图预览" /> : <CloudUploadOutlined />}
        <div>{busy ? "正在识别，请稍候…" : file ? "点击更换截图" : "点击选择图片，或将截图拖到这里"}</div>
      </Upload.Dragger>
      <p className="holding-hint">请先遮住账户等隐私信息。开始识别后，本机提取的文字会发给 DeepSeek 解析，可能消耗 API 额度。原图不保存。</p>
    </> : <div className={importing ? "holding-review" : ""}>
      {importing && <div><Image src={preview} alt="核对原图" />
        <p className="holding-hint">点击放大原图。请逐条核对，未列出的持仓会保留。</p></div>}
      <div className="holding-fields">
        {drafts.map((draft, i) => <section key={i}>
          {importing && <div className="holding-entry-title"><b>第 {i + 1} 条</b>
            <Button size="small" type="text" disabled={busy} icon={<DeleteOutlined />}
              onClick={() => { setDrafts(rows => rows.filter((_, index) => index !== i)); setError(""); }}>跳过</Button></div>}
          <EntryFields draft={draft} change={patch => change(i, patch)} />
          {matches[i] && (editing ? <Alert type="warning" message="该标的已在持仓中，请直接编辑原记录。" />
            : <Checkbox checked={!!draft.replace} onChange={e => change(i, { replace: e.target.checked })}>
              更新已有的「{matches[i]!.stock_name}」，覆盖该条记录
            </Checkbox>)}
        </section>)}
      </div>
    </div>}
    {error && <Alert role="alert" type="error" showIcon message={error} />}
  </Modal>;
}
