import { useEffect, useState } from "react";
import type { StockQuote } from "../types";
import { quoteKey } from "./client";

const API_BASE = "/api";

interface QuoteStreamMessage {
  type: "quotes";
  ts: number;
  quotes: StockQuote[];
}

/**
 * Subscribe to the backend realtime quote SSE stream (M2).
 * EventSource auto-reconnects on network errors. Keys include the exchange.
 */
export function useQuoteStream(items: {code: string; market: string}[], interval = 10, enabled = true) {
  const [quotes, setQuotes] = useState<Record<string, StockQuote>>({});
  const [notice, setNotice] = useState("");
  const codesKey = [...new Set(items.map(quoteKey))].sort().join(",");

  useEffect(() => {
    setQuotes({});
    setNotice("");
    if (!enabled || !codesKey) return;
    const wanted = new Set(codesKey.split(","));
    let initial = true;
    let timer: number | undefined;
    const unavailable = (text: string) => {
      window.clearTimeout(timer);
      setQuotes({});
      setNotice(text);
    };
    const waitForFrame = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => unavailable("行情更新延迟"), (interval * 2 + 10) * 1000);
    };
    const es = new EventSource(
      `${API_BASE}/quotes/stream?codes=${encodeURIComponent(codesKey)}&interval=${interval}`
    );
    waitForFrame();
    es.onerror = () => unavailable("行情重连中");
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data) as QuoteStreamMessage;
        if (msg.type === "quotes" && Array.isArray(msg.quotes)) {
          // 每帧是当前订阅的完整快照，缺失项不能沿用上一轮报价。
          const next: Record<string, StockQuote> = {};
          for (const q of msg.quotes) {
            if (!q?.market || !Number.isFinite(q.price) || q.price <= 0) continue;
            const key = quoteKey({ code: q.code, market: q.market });
            if (wanted.has(key)) next[key] = q;
          }
          const count = Object.keys(next).length;
          setQuotes(next);
          setNotice(count === wanted.size || (initial && !count) ? "" : count ? "部分报价缺失" : "行情暂缺");
          initial = false;
          waitForFrame();
        }
      } catch {
        // ignore malformed frames
      }
    };
    return () => {
      window.clearTimeout(timer);
      es.close();
    };
  }, [codesKey, interval, enabled]);

  return { quotes, notice };
}
