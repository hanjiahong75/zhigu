import { useEffect, useState } from "react";
import { apiAuth } from "./auth";
import { quoteKey } from "./client";

/** Live composite factor score for one code, as broadcast by the signal monitor. */
export interface LiveSignal {
  code: string;
  name?: string;
  market: string;
  rating: string;
  score: number;
  confidence: number;
  coverage?: number;
  summary?: string;
  components?: Array<{ name: string; score: number; weight?: number; detail: string }>;
  ts?: number;
}

/** An advice event: prices and factors update on a cadence, advice only on change. */
export interface LiveAdvice {
  thread_id: string;
  code: string;
  name: string;
  market: string;
  old_rating: string;
  new_rating: string;
  score: number;
  confidence: number;
  content: string;
  reason?: string;
  trigger: string;
  source: string;
  ts: number;
}

export const streamLabel = {
  idle: "信号未连接", connecting: "正在连接信号", live: "信号已连接",
  retrying: "信号重连中", failed: "信号连接失败",
};

/** 每个代码包含交易所。自选页只关注因子，盯盘面板只接收当前对话的建议。 */
export function useSignalStream(codes: string[], interval = 15, enabled = true, threadId = "", deep?: boolean) {
  const [signals, setSignals] = useState<Record<string, LiveSignal>>({});
  const [advice, setAdvice] = useState<Record<string, LiveAdvice>>({});
  const [status, setStatus] = useState<keyof typeof streamLabel>("idle");
  const codesKey = [...new Set(codes)].sort().join(",");

  useEffect(() => {
    const wanted = new Set(codesKey.split(","));
    setAdvice(prev => Object.fromEntries(Object.entries(prev).filter(([key, value]) =>
      wanted.has(key) && value.thread_id === threadId)));
    setSignals(prev => Object.fromEntries(Object.entries(prev).filter(([key]) => wanted.has(key))));
    if (!enabled || !codesKey) {
      setSignals({});
      setStatus("idle");
      return;
    }
    const params = new URLSearchParams({ codes: codesKey, interval: String(interval) });
    if (deep !== undefined) params.set("deep", deep ? "1" : "0");
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let retry = 3000;

    function receive(frame: string) {
      const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).trimStart()).join("\n");
      if (!data) return;
      try {
        const msg = JSON.parse(data);
        if (msg.type === "signals" && Array.isArray(msg.signals)) {
          const next: Record<string, LiveSignal> = {};
          for (const item of msg.signals) {
            const key = quoteKey(item);
            if (wanted.has(key) && Number.isFinite(item.score) && Number.isFinite(item.confidence)) next[key] = item;
          }
          setSignals(next);
          setStatus("live");
          retry = 3000;
        } else if (msg.type === "advice" && threadId && msg.thread_id === threadId) {
          const key = quoteKey(msg);
          if (wanted.has(key)) setAdvice(prev => ({ ...prev, [key]: msg }));
        }
      } catch {
        // 个别畸形帧不影响后续推送。
      }
    }

    async function connect() {
      try {
        const response = await apiAuth("/signals/stream?" + params, { signal });
        if (signal.aborted) return;
        if (response.status >= 400 && response.status < 500 && response.status !== 429) {
          setStatus("failed");
          return;
        }
        if (!response.ok || !response.body) throw new Error();
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let pending = "";
        while (!signal.aborted) {
          const { value, done } = await reader.read();
          if (done || signal.aborted) break;
          const frames = (pending + decoder.decode(value, { stream: true })).split(/\r?\n\r?\n/);
          pending = frames.pop() || "";
          frames.forEach(receive);
        }
      } catch {
        // 网络错误和流提前结束使用相同的重连策略。
      }
      if (signal.aborted) return;
      setSignals({});
      setStatus("retrying");
      timer = window.setTimeout(connect, retry);
      retry = Math.min(30000, retry * 2);
    }
    setStatus("connecting");
    connect();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [codesKey, interval, enabled, threadId, deep]);

  function clearAdvice(key: string) {
    setAdvice(prev => {
      if (prev[key]?.thread_id !== threadId) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }

  return { signals, advice, status, clearAdvice };
}
