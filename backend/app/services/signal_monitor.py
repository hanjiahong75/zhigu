"""Live signal monitor: keeps factor scores fresh and delivers advice to the board.

This service owns the "realtime advice board". It replaces the old behaviour of
pushing advice into the chat timeline: instead it broadcasts batched frames over SSE,
and persists the latest advice on the watch row plus one ConclusionVersion per event.

Cadence split (deliberate -- see AGENTS.md):
  * the SSE stream pushes whatever is cached, so the client renders price at ~5s
  * factor scores recompute every SIGNAL_LOOP_INTERVAL_SECONDS (default 30s), because
    compute_signal memoizes for 30s: a faster loop would add upstream traffic without
    producing fresher numbers
  * the LLM advice text is regenerated only when the rating (or price) actually moves
"""

import asyncio
import datetime as _dt
import time
from typing import Dict, List, Optional, Tuple

from ..config import (
    DEEP_ANALYSIS_ENABLED,
    DEEP_ANALYSIS_MIN_INTERVAL_SECONDS,
    SIGNAL_LOOP_INTERVAL_SECONDS,
)
from ..models.database import SessionLocal
from ..models.stock import ChatThread, ChatThreadWatch, WatchlistItem
from ..utils.time import as_utc
from .signal_service import compute_signal
from .stock_data import get_batch_quotes
from .watch_service import build_advice, decide_action, store_conclusion


_BEIJING = _dt.timezone(_dt.timedelta(hours=8))


def is_trading_hours(now: Optional[_dt.datetime] = None) -> bool:
    """A 股工作日交易时段。无时区的测试时间按北京时间理解。"""
    d = now or _dt.datetime.now(_BEIJING)
    if d.tzinfo is not None:
        d = d.astimezone(_BEIJING)
    if d.weekday() >= 5:
        return False
    minutes = d.hour * 60 + d.minute
    return (570 <= minutes <= 690) or (780 <= minutes <= 900)


def _fresh_quote(quote: dict) -> bool:
    """自动提醒仅使用两分钟以内的报价，避免节假日或数据中断时使用旧价。"""
    try:
        timestamp = as_utc(_dt.datetime.fromisoformat(quote.get("as_of", "")))
    except (TypeError, ValueError):
        return False
    return 0 <= time.time() - timestamp.timestamp() <= 120


def _run_agent_sync(prompt: str, thread_id: str, user_id: int) -> dict:
    """Run the agent on its own event loop inside a worker thread.

    chat_agent is declared async but never awaits: it performs blocking requests.post
    calls throughout. Awaiting it on the main loop would freeze every SSE stream
    (quotes included) for the whole duration of the analysis, so it is pushed onto a
    fresh loop in a thread instead.
    """
    from .chat_service import chat_agent  # local import: avoids an import cycle at module load

    return asyncio.run(chat_agent(user_message=prompt, thread_id=thread_id, user_id=user_id))


def _deep_prompt(name: str, code: str, market: str, signal: dict, quote: dict) -> str:
    return (
        f"请对 {name}（{code}，market={market}）做一次盘中深度研判，用于实时看板，不是聊天回复。要求：\n"
        f"1) 首句给出核心判断（结论先行，不要用「建议买入/卖出」等操作指令）；\n"
        f"2) 列出 2-3 条关键依据，每条必须带具体数值并标注 [来源: 工具名]；\n"
        f"3) 必须单独列出至少 1 条反面证据或与主判断相冲突的信号；\n"
        f"4) 全文控制在 300 字以内，不要输出合规声明（系统会统一附加）。\n"
        f"参考：当前综合信号 {signal.get('rating')}（得分 {signal.get('score')}，"
        f"置信度 {signal.get('confidence')}），最新价 {quote.get('price')}，"
        f"涨跌幅 {quote.get('change_pct')}%。"
    )


class SignalHub:
    """Only the owner's SSE connections receive a signal or advice frame."""

    def __init__(self) -> None:
        self._subs: Dict[asyncio.Queue, Tuple[int, bool]] = {}

    def subscribe(self, user_id: int, deep: bool = False) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=20)
        self._subs[q] = (user_id, deep)
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        self._subs.pop(q, None)

    def deep_enabled(self, user_id: int) -> bool:
        return DEEP_ANALYSIS_ENABLED and (user_id, True) in self._subs.values()

    def publish(self, user_id: int, frame: dict) -> None:
        for q, (owner, _) in self._subs.items():
            if owner != user_id:
                continue
            try:
                q.put_nowait(frame)
            except asyncio.QueueFull:
                # Drop the oldest frame for this subscriber rather than stalling the loop.
                try:
                    q.get_nowait()
                except asyncio.QueueEmpty:
                    pass
                try:
                    q.put_nowait(frame)
                except asyncio.QueueFull:
                    pass


_hub: Optional[SignalHub] = None
_monitor: Optional["SignalMonitor"] = None


def get_signal_hub() -> SignalHub:
    global _hub
    if _hub is None:
        _hub = SignalHub()
    return _hub


def get_signal_monitor() -> "SignalMonitor":
    global _monitor
    if _monitor is None:
        _monitor = SignalMonitor()
    return _monitor


def _owned_watches(db):
    return (db.query(ChatThreadWatch, ChatThread.user_id)
            .join(ChatThread, ChatThread.id == ChatThreadWatch.thread_id)
            .filter(ChatThread.user_id.isnot(None)))


class SignalMonitor:
    """Background loop: refresh factor scores, deliver advice, broadcast frames."""

    def __init__(self, interval_seconds: int = SIGNAL_LOOP_INTERVAL_SECONDS) -> None:
        self._interval = max(10, int(interval_seconds))
        self._task: Optional[asyncio.Task] = None
        self._cache: Dict[int, Dict[str, dict]] = {}  # user -> market:code -> signal
        self._deep_lock = asyncio.Semaphore(1)     # at most one deep analysis at a time
        self._last_deep: Dict[Tuple[int, str, str], float] = {}

    # -- lifecycle -------------------------------------------------------
    def start(self) -> None:
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._loop())

    async def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except (asyncio.CancelledError, Exception):
                pass
            self._task = None

    def cached(self, user_id: int, codes: Optional[List[str]] = None) -> List[dict]:
        cache = self._cache.get(user_id, {})
        if codes is None:
            return list(cache.values())
        wanted = set(codes)
        return [v for k, v in cache.items() if k in wanted]

    # -- loop ------------------------------------------------------------
    async def _loop(self) -> None:
        while True:
            try:
                await self._tick()
            except Exception:
                pass  # never let the loop die
            await asyncio.sleep(self._interval)

    def _load_targets(self) -> Dict[str, Dict[int, str]]:
        """Compute once per market:code, keeping each owner's display name private."""
        db = SessionLocal()
        try:
            out: Dict[str, Dict[int, str]] = {}
            for r, user_id in _owned_watches(db):
                out.setdefault(f"{r.market}:{r.code}", {})[user_id] = r.name or r.code
            for w in db.query(WatchlistItem).filter(
                    WatchlistItem.user_id.isnot(None), WatchlistItem.is_active.is_(True),
                    WatchlistItem.market != "fund"):
                out.setdefault(f"{w.market}:{w.code}", {})[w.user_id] = w.name or w.code
            return out
        finally:
            db.close()

    async def _tick(self) -> None:
        targets = await asyncio.to_thread(self._load_targets)
        current: Dict[int, Dict[str, dict]] = {}
        for key, owners in targets.items():
            market, code = key.split(":", 1)
            try:
                sig = await asyncio.to_thread(compute_signal, code, market, None, code)
            except Exception:
                sig = None
            if not sig or sig.get("error"):
                continue
            for user_id, name in owners.items():
                current.setdefault(user_id, {})[key] = {**sig, "name": name}
        recipients = self._cache.keys() | current.keys()
        self._cache = current
        for user_id in recipients:
            get_signal_hub().publish(user_id, {
                "type": "signals", "ts": int(time.time()), "signals": self.cached(user_id),
            })
        if current:
            await self._maybe_advise()

    async def _maybe_advise(self) -> None:
        # Outside the session nothing moves; generating advice would only burn LLM calls.
        if not is_trading_hours():
            return
        db = SessionLocal()
        try:
            rows = _owned_watches(db).all()
            if not rows:
                return
            # Keep the owner and watch together even if a later commit expires ORM state.
            db.expunge_all()
            db.rollback()
            keys = {f"{row.market}:{row.code}" for row, _ in rows}
            quotes = await asyncio.to_thread(get_batch_quotes, list(keys))
            for row, user_id in rows:
                key = f"{row.market}:{row.code}"
                sig = self._cache.get(user_id, {}).get(key)
                quote = quotes.get(key)
                if not is_trading_hours():
                    break
                if not sig or not quote or not _fresh_quote(quote):
                    continue
                try:
                    event = await self._advise_one(db, row, user_id, sig, quote)
                    if not event:
                        db.rollback()
                        continue
                    db.commit()
                except Exception:
                    db.rollback()
                    continue
                get_signal_hub().publish(user_id, {"type": "advice", **event})
        finally:
            db.close()

    async def _advise_one(self, db, row: ChatThreadWatch, user_id: int, signal: dict,
                          quote: dict) -> Optional[dict]:
        """Decide, build and persist advice for one watch. Returns the SSE event."""
        now = time.time()
        price = float(quote.get("price") or 0) or None
        action, trigger = decide_action(
            prev_rating=row.last_rating,
            prev_rating_ts=row.last_rating_ts,
            prev_score=row.last_score,
            new_signal=signal,
            price=price,
            prev_price=row.last_price,
            now=now,
        )
        if action == "none":
            return None

        old_rating = row.last_rating or "观望"
        new_rating = signal.get("rating") or old_rating

        enabled = get_signal_hub().deep_enabled(user_id)
        if action == "deep" and enabled:
            reply = await self._run_deep(row, user_id, signal, quote)
            if reply:
                return store_conclusion(db, row, signal, reply, reason=reply,
                                        trigger="deep_analysis", source="agent", quote=quote, user_id=user_id)
        # If a deep pass failed or was rate-limited, do not pay for a second call.
        content, reason = await asyncio.to_thread(
            build_advice, row, quote, signal, old_rating, new_rating,
            polish=enabled and action == "advice")
        return store_conclusion(db, row, signal, content, reason,
                                trigger=trigger, source="monitor", quote=quote, user_id=user_id)

    async def _run_deep(self, row: ChatThreadWatch, user_id: int, signal: dict,
                        quote: dict) -> Optional[str]:
        """At most one deep pass per account and instrument in the cooldown window."""
        key = (user_id, row.market, row.code)
        if time.time() - self._last_deep.get(key, 0) < DEEP_ANALYSIS_MIN_INTERVAL_SECONDS:
            return None
        if self._deep_lock.locked():
            return None  # another analysis is in flight; skip rather than pile up

        name = row.name or row.code
        market = row.market or "sz"
        prompt = _deep_prompt(name, row.code, market, signal, quote)

        async with self._deep_lock:
            self._last_deep[key] = time.time()
            try:
                result = await asyncio.to_thread(_run_agent_sync, prompt, row.thread_id, user_id)
            except Exception:
                return None

        reply = (result or {}).get("reply") or ""
        if not reply or (result or {}).get("type") == "error":
            return None

        return reply

    # -- manual refresh --------------------------------------------------
    async def refresh_now(self, thread_id: str, code: str, market: str) -> dict:
        """Force an advice regeneration for one watch (explicit user action)."""
        db = SessionLocal()
        try:
            target = _owned_watches(db).filter(
                ChatThreadWatch.thread_id == thread_id, ChatThreadWatch.code == code,
                ChatThreadWatch.market == market).first()
            if not target:
                return {"error": "该股票不在盯盘列表中"}
            row, user_id = target
            key = f"{market}:{code}"
            quote, signal = await asyncio.gather(
                asyncio.to_thread(get_batch_quotes, [key]),
                asyncio.to_thread(compute_signal, code, market, None, row.name or code),
            )
            q = quote.get(key) if quote else None
            if not q:
                return {"error": "行情获取失败，请稍后再试"}
            if not signal or signal.get("error"):
                return {"error": "信号计算失败，请稍后再试"}
            old_rating = row.last_rating or "观望"
            new_rating = signal.get("rating") or old_rating
            content, reason = await asyncio.to_thread(
                build_advice, row, q, signal, old_rating, new_rating,
                polish=get_signal_hub().deep_enabled(user_id))
            event = store_conclusion(db, row, signal, content, reason,
                                     trigger="manual", source="monitor", quote=q, user_id=user_id)
            if not event:
                return {"error": "该股票不在盯盘列表中"}
            db.commit()
            self._cache.setdefault(user_id, {})[key] = signal
            get_signal_hub().publish(user_id, {"type": "advice", **event})
            return {"ok": True, "advice": content, "rating": new_rating}
        finally:
            db.close()
