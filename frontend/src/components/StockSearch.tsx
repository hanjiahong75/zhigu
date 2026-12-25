import { useEffect, useId, useRef, useState, type InputHTMLAttributes } from "react";
import { App, Input } from "antd";
import { ArrowUpOutlined, FileTextOutlined, LineChartOutlined, MessageOutlined, PlusOutlined, SearchOutlined } from "@ant-design/icons";
import { searchStocks, addToWatchlist } from "../api/client";
import type { StockSearchResult } from "../types";
import "./search.css";

export type SelectStock = (code: string, name: string, market: string) => void;

interface Props {
  onSelect: SelectStock;
  onWatchlistChange?: () => void;
  compact?: boolean;
  assistant?: { input: string; setInput: (v: string) => void; handleSend: (v: string) => void };
}

const marketOf = (item: StockSearchResult) => item.market || (/^[69]/.test(item.code) ? "sh" : "sz");
const isQuestion = (q: string) =>
  /[？?，,。！!]|[吗呢]$|分析|如何|怎么|为什么|风险|对比|帮我|持仓|趋势|你好|哪些|多少|涨了|跌了|能否|是否|表现|研究|解读/.test(q);

const intents = [
  { label: "查行情", icon: <LineChartOutlined />, placeholder: "输入股票名称、代码或拼音" },
  { label: "投研报告", icon: <FileTextOutlined />, placeholder: "先搜索要分析的股票" },
  { label: "问 AI", icon: <MessageOutlined />, placeholder: "输入你的问题，例如：如何看懂成交量？" },
] as const;

function exactMatches(items: StockSearchResult[], key: string) {
  return items.filter(item => {
    const { code, name } = item;
    const market = marketOf(item);
    return [name, code, market + code, code + "." + market].some(s => s.toLowerCase() === key.toLowerCase());
  });
}

export default function StockSearch({ onSelect, onWatchlistChange, compact, assistant }: Props) {
  const { message } = App.useApp();
  const [local, setLocal] = useState("");
  const value = assistant?.input ?? local;
  const setValue = assistant?.setInput ?? setLocal;
  const query = value.trim();
  const [intent, setIntent] = useState<typeof intents[number]>();
  const inputRef = useRef<HTMLInputElement>(null);
  const wantsAI = (text: string) => assistant && (intent ? intent.label === "问 AI" : isQuestion(text));
  const ask = wantsAI(query);
  const report = intent?.label === "投研报告";
  const action = ask ? "问 AI" : report ? "选股票" : "看行情";
  const [results, setResults] = useState<StockSearchResult[]>([]);
  const [active, setActive] = useState(-1);
  const [notice, setNotice] = useState("");
  const listId = useId();
  const composing = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pending = useRef<{ openExact: boolean } | null>(null);

  const cancel = () => {
    clearTimeout(timer.current);
    pending.current = null;
  };
  useEffect(() => cancel, []);
  useEffect(() => {
    if (active >= 0) document.getElementById(listId + active)?.scrollIntoView({ block: "nearest" });
  }, [active, listId]);

  const close = () => {
    cancel();
    setResults([]);
    setNotice("");
    setActive(-1);
  };

  const select = (item: StockSearchResult) => {
    close();
    setValue(assistant ? "" : item.name);
    onSelect(item.code, item.name, marketOf(item));
  };

  const search = async (text: string, openExact = false) => {
    clearTimeout(timer.current);
    if (!text || composing.current || wantsAI(text)) return;
    // Enter while suggestions are loading reuses the pending lookup.
    if (pending.current) {
      pending.current.openExact ||= openExact;
      return;
    }
    const key = text.match(/(?:^|\s)(\d{6})(?:\s|$)/)?.[1] || text;
    const request = { openExact };
    pending.current = request;
    try {
      let items = openExact ? results : [];
      if (!items.length) {
        setNotice("正在搜索…");
        const data = await searchStocks(key);
        if (pending.current !== request) return;
        items = data.results ?? [];
      }
      const exact = exactMatches(items, key);
      if (request.openExact && exact.length === 1) return select(exact[0]);
      setResults(exact.length > 1 ? exact : items);
      setNotice(!items.length ? "未找到匹配的股票，请检查名称或代码。" : exact.length > 1 ? "有多个匹配结果，请选择市场。" : "");
    } catch {
      if (pending.current === request) setNotice("搜索暂时不可用，请稍后重试。");
    } finally {
      if (pending.current === request) pending.current = null;
    }
  };

  const update = (text: string) => {
    close();
    setValue(text);
    if (!composing.current && text.trim() && !wantsAI(text)) timer.current = setTimeout(() => search(text.trim()), 260);
  };

  const switchIntent = (next: typeof intents[number]) => {
    close();
    setIntent(current => current === next ? undefined : next);
    // Focus after the new mode is applied, so an AI question never triggers a stock lookup.
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const send = () => {
    close();
    assistant?.handleSend(query);
  };
  const submit = () => {
    if (composing.current || !query) return;
    if (ask) send();
    else if (active >= 0) select(results[active]);
    else search(query, true);
  };

  const add = async (item: StockSearchResult) => {
    try {
      await addToWatchlist(item.code, item.name, marketOf(item));
      message.success("已添加 " + item.name + " 到自选");
      onWatchlistChange?.();
    } catch (error) {
      message.error(error instanceof Error ? error.message : "添加失败");
    }
  };

  const field = {
    value, role: "combobox", autoComplete: "off", "aria-autocomplete": "list",
    "aria-label": assistant ? "查股或提问" : "搜索股票",
    "aria-expanded": !!results.length,
    "aria-controls": results.length ? listId : undefined,
    "aria-activedescendant": active >= 0 ? listId + active : undefined,
    onChange: e => update(e.target.value),
    onCompositionStart: () => { composing.current = true; close(); },
    onCompositionEnd: e => { composing.current = false; update(e.currentTarget.value); },
    onFocus: () => { if (query && !ask) search(query); },
    onKeyDown: e => {
      if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") close();
      if (e.key === "Enter") { e.preventDefault(); submit(); }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (!results.length) return search(query);
        const n = results.length;
        setActive(e.key === "ArrowDown" ? (active + 1) % n : active <= 0 ? n - 1 : active - 1);
      }
    },
  } satisfies InputHTMLAttributes<HTMLInputElement>;

  return <div className="stock-search" onBlur={e => {
    if (!e.currentTarget.contains(e.relatedTarget)) close();
  }}>
    {assistant ? <div className="entry-box">
      <div className="entry-input">
        {ask ? <MessageOutlined /> : <SearchOutlined />}
        <input {...field} ref={inputRef} placeholder={intent?.placeholder ?? "输入股票名称、代码，或直接提问"} />
      </div>
      <div className="entry-tools">
        <div role="group" aria-label="研究方式">
          {intents.map(option => <button type="button" key={option.label} aria-pressed={intent === option}
            onClick={() => switchIntent(option)}>{option.icon}{option.label}</button>)}
        </div>
        <button className="entry-submit" type="button" disabled={!query} aria-label={action} onClick={submit}>
          {query && <span>{action}</span>}<ArrowUpOutlined />
        </button>
      </div>
    </div> : <Input {...field} size={compact ? "small" : "large"} prefix={<SearchOutlined />}
      placeholder="搜索股票名称、代码或拼音" allowClear style={{ borderRadius: 8 }} />}
    <div className="stock-options">
      {report && !notice && !results.length && <p>选股后，点击行情页右上角的「生成投研报告」。</p>}
      {(notice || results.length > 0) && <div className="stock-popup" onMouseDown={e => e.preventDefault()}>
        {notice && <div role="status">{notice}</div>}
        {results.length > 0 && <div className="entry-matches" role="listbox" id={listId} aria-label="股票搜索结果">
          {results.map((item, i) => <div className="stock-match" key={marketOf(item) + ":" + item.code + item.name}>
            <button type="button" role="option" tabIndex={-1} id={listId + i} aria-selected={active === i}
              onClick={() => select(item)}>
              <strong>{item.name}</strong><span>{marketOf(item).toUpperCase()} · {item.code}</span>
            </button>
            {!assistant && <button type="button" className="stock-add" aria-label={"添加" + item.name + "到自选"}
              onClick={() => add(item)}><PlusOutlined /></button>}
          </div>)}
        </div>}
      </div>}
      {assistant && query && !intent && !ask && <button type="button" className="entry-alternative" onClick={send}>
        直接问 AI <ArrowUpOutlined />
      </button>}
    </div>
  </div>;
}
