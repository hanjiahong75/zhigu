"""Thread watch (盯盘) service: registry, advice policy, conclusion persistence.

Advice no longer goes into the chat timeline. This module exposes pure helpers --
who to advise, what to say, how to record it -- and `signal_monitor` drives them on
a loop and broadcasts the result over SSE to the live board.
"""

import json
import time
from typing import Optional

from curl_cffi import requests

from ..config import (
    DEEPSEEK_API_KEY,
    DEEP_ANALYSIS_SCORE_JUMP,
    RATING_STABLE_SECONDS,
)
from ..models.database import SessionLocal
from ..models.stock import ChatThread, ChatThreadWatch, ConclusionVersion
from ..utils.time import iso_utc

MAX_WATCHES_PER_THREAD = 5
PRICE_TRIGGER_PCT = 0.02
SIGNAL_REFRESH_SECONDS = 300
DEEPSEEK_BASE_URL = "https://api.deepseek.com"

STRONG_RATINGS = {"强烈买入", "强烈卖出"}


# -- registry ------------------------------------------------------------
def register_watch(thread_id: str, code: str, market: str = "sz", name: str = "") -> dict:
    """Register a stock for the thread's watch list (idempotent, max 5)."""
    db = SessionLocal()
    try:
        watches = db.query(ChatThreadWatch).filter_by(thread_id=thread_id)
        row = watches.filter_by(market=market, code=code).first()
        if not row:
            if watches.count() >= MAX_WATCHES_PER_THREAD:
                return {"error": f"每个对话最多盯盘 {MAX_WATCHES_PER_THREAD} 只股票"}
            row = ChatThreadWatch(thread_id=thread_id, code=code, market=market, name=name)
            db.add(row)
        else:
            row.name = name or row.name
        db.commit()
        db.refresh(row)
        return {"id": row.id, "thread_id": row.thread_id, "code": row.code,
                "name": row.name, "market": row.market}
    finally:
        db.close()


def list_watches(thread_id: str) -> list:
    db = SessionLocal()
    try:
        rows = db.query(ChatThreadWatch).filter_by(thread_id=thread_id).all()
        return [{
            "id": r.id, "thread_id": r.thread_id, "code": r.code,
            "name": r.name, "market": r.market,
            "last_rating": r.last_rating, "last_price": r.last_price,
            "last_signal_ts": r.last_signal_ts or 0,
            # live board state
            "last_score": r.last_score or 0,
            "last_confidence": r.last_confidence or 0,
            "last_advice": r.last_advice or "",
            "last_advice_ts": r.last_advice_ts or 0,
            "last_advice_trigger": r.last_advice_trigger or "",
        } for r in rows]
    finally:
        db.close()


def delete_watch(thread_id: str, code: str, market: str) -> bool:
    db = SessionLocal()
    try:
        row = db.query(ChatThreadWatch).filter_by(thread_id=thread_id, code=code, market=market).first()
        if not row:
            return False
        db.delete(row)
        db.commit()
        return True
    finally:
        db.close()


# -- advice policy -------------------------------------------------------
def decide_action(prev_rating: Optional[str], prev_rating_ts: Optional[float],
                  prev_score: Optional[float], new_signal: Optional[dict],
                  price: Optional[float], prev_price: Optional[float],
                  now: float) -> tuple[str, str]:
    """Decide what a watch deserves right now.

    Returns (action, trigger) with action in {"none", "advice", "deep"}.

    "deep" is reserved for a decisive move, because it costs a full agent run:
    either the rating just entered a strong band, or the composite score jumped by
    DEEP_ANALYSIS_SCORE_JUMP. "advice" is the cheap 1~2 sentence rewrite, emitted only
    once a rating has held for RATING_STABLE_SECONDS (so a rating oscillating on a band
    boundary cannot spam the board or the LLM bill), or on a >=2% price move.
    """
    sig = new_signal or {}
    rating = sig.get("rating") or prev_rating or "观望"
    score = float(sig.get("score") or 0.0)

    entered_strong = rating in STRONG_RATINGS and rating != (prev_rating or "")
    score_jump = abs(score - float(prev_score or 0.0)) >= DEEP_ANALYSIS_SCORE_JUMP
    if entered_strong or score_jump:
        return "deep", ("strong_band" if entered_strong else "score_jump")

    if rating != (prev_rating or ""):
        if (now - float(prev_rating_ts or 0.0)) >= RATING_STABLE_SECONDS:
            return "advice", "rating_change"

    if prev_price and price:
        if abs(price - float(prev_price)) / float(prev_price) >= PRICE_TRIGGER_PCT:
            return "advice", "price_move"

    return "none", ""


def rule_text(watch: ChatThreadWatch, quote: dict, signal: dict,
              old_rating: str, new_rating: str) -> str:
    """Deterministic fallback text; also stored as the conclusion's `reason`."""
    parts = [f"{watch.name or watch.code}（{watch.code}）盯盘提醒"]
    if new_rating != old_rating:
        parts.append(f"建议由【{old_rating}】变为【{new_rating}】")
    else:
        parts.append(f"建议维持【{new_rating}】")
    if signal and "error" not in signal and signal.get("components"):
        top = sorted(signal["components"], key=lambda c: abs(c.get("score", 0)), reverse=True)[0]
        parts.append(f"主要依据：{top.get('detail', '')}")
    price = (quote or {}).get("price")
    chg = (quote or {}).get("change_pct")
    if price:
        parts.append(f"最新价 {price}" + (f"（{chg:+.2f}%）" if chg is not None else ""))
    return "；".join(parts) + "。"


def _polish_advice(old_rating: str, new_rating: str, quote: dict,
                   signal: dict, fallback: str) -> str:
    """Short LLM polish (1~2 sentences); falls back to rule text on failure."""
    if not DEEPSEEK_API_KEY:
        return fallback
    try:
        resp = requests.post(
            f"{DEEPSEEK_BASE_URL}/v1/chat/completions",
            headers={"Authorization": f"Bearer {DEEPSEEK_API_KEY}", "Content-Type": "application/json"},
            json={
                "model": "deepseek-chat",
                "messages": [
                    {"role": "system", "content": "你是知股投研助手。用1~2句简洁、专业的中文给出盯盘建议更新，包含风险提示，不要重复规则文本的格式。"},
                    {"role": "user", "content": json.dumps({
                        "旧建议": old_rating, "新信号": new_rating,
                        "行情": quote, "信号": signal, "规则文本": fallback,
                    }, ensure_ascii=False)},
                ],
                "temperature": 0.2,
                "max_tokens": 150,
                "stream": False,
            },
            timeout=20,
        )
        data = resp.json()
        content = data["choices"][0]["message"]["content"].strip()
        return content or fallback
    except Exception:
        return fallback


def build_advice(watch: ChatThreadWatch, quote: dict, signal: dict,
                 old_rating: str, new_rating: str, *, polish: bool = False) -> tuple[str, str]:
    """Return (advice_text, reason_text) for the cheap advice tier."""
    reason = rule_text(watch, quote, signal, old_rating, new_rating)
    content = _polish_advice(old_rating, new_rating, quote, signal, reason) if polish else reason
    return content, reason


# -- persistence ---------------------------------------------------------
def store_conclusion(db, watch: ChatThreadWatch, signal: Optional[dict], summary: str,
                     reason: str, trigger: str, source: str = "monitor",
                     quote: Optional[dict] = None, *, user_id: int) -> Optional[dict]:
    """Append an immutable conclusion, refresh the watch row, return the SSE event.

    Deliberately does NOT touch `chat_messages`: the board is the delivery channel.
    """
    now = time.time()
    sig = signal or {}
    rating = sig.get("rating") or watch.last_rating or "观望"
    score = float(sig.get("score") or 0.0)
    confidence = float(sig.get("confidence") or 0.0)
    old_rating = watch.last_rating or "观望"

    # During a model call the watch can be deleted and its SQLite id reused.
    # Match the full identity in the write itself before appending a version.
    updates = dict(last_rating=rating, last_score=score, last_confidence=confidence,
                   last_advice=summary or reason, last_advice_ts=now, last_advice_trigger=trigger,
                   last_rating_ts=now, last_signal_ts=now)
    if (quote or {}).get("price"):
        updates["last_price"] = float(quote["price"])
    owned = db.query(ChatThread.id).filter(ChatThread.user_id == user_id)
    changed = (db.query(ChatThreadWatch)
               .filter_by(id=watch.id, thread_id=watch.thread_id, market=watch.market, code=watch.code)
               .filter(ChatThreadWatch.thread_id.in_(owned))
               .update(updates, synchronize_session=False))
    if not changed:
        return None

    db.add(ConclusionVersion(
        thread_id=watch.thread_id,
        code=watch.code,
        name=watch.name or watch.code,
        market=watch.market,
        rating=rating,
        score=score,
        confidence=confidence,
        summary=summary or reason,
        reason=reason,
        components_json=json.dumps(sig.get("components") or [], ensure_ascii=False),
        trigger=trigger,
        source=source,
    ))

    return {
        "thread_id": watch.thread_id,
        "code": watch.code,
        "name": watch.name or watch.code,
        "market": watch.market,
        "old_rating": old_rating,
        "new_rating": rating,
        "score": score,
        "confidence": confidence,
        "content": summary or reason,
        "reason": reason,
        "trigger": trigger,
        "source": source,
        "ts": int(now),
    }


# -- conclusion history (L3: version diff) -------------------------------
def list_conclusions(code: str, market: str, user_id: int, limit: int = 20) -> list:
    db = SessionLocal()
    try:
        rows = (db.query(ConclusionVersion)
                .join(ChatThread, ChatThread.id == ConclusionVersion.thread_id)
                .filter(ChatThread.user_id.isnot(None), ChatThread.user_id == user_id,
                        ConclusionVersion.market == market, ConclusionVersion.code == code)
                .order_by(ConclusionVersion.created_at.desc(), ConclusionVersion.id.desc())
                .limit(max(1, min(limit, 100))).all())
        return [{
            "id": r.id, "thread_id": r.thread_id, "code": r.code, "name": r.name, "market": r.market,
            "rating": r.rating, "score": r.score or 0, "confidence": r.confidence or 0,
            "summary": r.summary or "", "reason": r.reason or "",
            "components": json.loads(r.components_json) if r.components_json else [],
            "trigger": r.trigger or "", "source": r.source or "",
            "created_at": iso_utc(r.created_at),
        } for r in rows]
    finally:
        db.close()


def diff_conclusions(code: str, market: str, user_id: int) -> dict:
    """Compare the two most recent conclusions for a code (L3: traceable view changes)."""
    rows = list_conclusions(code, market, user_id, limit=2)
    if not rows:
        return {"code": code, "found": False, "message": "该标的暂无结论记录"}
    curr = rows[0]
    if len(rows) < 2:
        return {"code": code, "found": True, "has_previous": False, "curr": curr}
    prev = rows[1]

    prev_by_name = {c.get("name"): c.get("score") for c in (prev.get("components") or [])}
    flipped = []
    for c in (curr.get("components") or []):
        name = c.get("name")
        if name in prev_by_name and prev_by_name[name] != c.get("score"):
            flipped.append({"name": name, "from": prev_by_name[name], "to": c.get("score"),
                            "detail": c.get("detail", "")})

    return {
        "code": code,
        "found": True,
        "has_previous": True,
        "prev": prev,
        "curr": curr,
        "rating_changed": prev.get("rating") != curr.get("rating"),
        "score_delta": round(float(curr.get("score") or 0) - float(prev.get("score") or 0), 2),
        "confidence_delta": round(float(curr.get("confidence") or 0) - float(prev.get("confidence") or 0), 2),
        "flipped_components": flipped,
    }
