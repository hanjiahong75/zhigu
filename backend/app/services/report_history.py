"""Read owner-scoped, completed A-share reports. No live feeds or model calls."""
import json
import math
import re
from datetime import date

from ..models.stock import ChatMessage, ChatThread
from ..utils.time import iso_utc


def owned_reports(db, user_id):
    return db.query(ChatMessage).join(ChatThread, ChatThread.id == ChatMessage.thread_id).filter(
        ChatThread.user_id == user_id, ChatMessage.role == "assistant",
        ChatMessage.content != "", ChatMessage.stock_data.contains('"evidence"'))


def report_snapshot(msg):
    try:
        data = json.loads(msg.stock_data)
    except (ValueError, TypeError):
        return None
    ev = data.get("evidence") if isinstance(data, dict) else None
    if not isinstance(ev, dict) or not isinstance(ev.get("day"), dict):
        return None
    for key in ("day", "week", "month"):
        period = ev.get(key) or {}
        if not isinstance(period, dict) or not isinstance(period.get("data_quality") or {}, dict):
            return None
    if not isinstance(ev.get("daily_indicators") or {}, dict):
        return None
    market = data.get("market")
    if market not in ("sh", "sz") or not re.fullmatch(r"[0-9]{6}", msg.stock_code or ""):
        return None
    if data.get("stock_code") != msg.stock_code or ev.get("code", msg.stock_code) != msg.stock_code:
        return None
    return data if ev.get("market", market) == market else None


def previous_report(db, user_id, code, market, before_id, exclude_thread=None):
    # IDs follow completion order even when SQLite timestamps have the same second.
    rows = owned_reports(db, user_id).filter(ChatMessage.stock_code == code, ChatMessage.id < before_id)
    if exclude_thread:
        rows = rows.filter(ChatMessage.thread_id != exclude_thread)
    for msg in rows.order_by(ChatMessage.id.desc()).yield_per(1):
        snapshot = report_snapshot(msg)
        if snapshot and snapshot["market"] == market:
            return msg, snapshot["evidence"]
    return None


def _number(value):
    return value if type(value) in (int, float) and math.isfinite(value) else None


def _quality(period):
    if not period.get("last_date") or _number(period.get("latest_close")) is None:
        return "缺失"
    quality = period.get("data_quality") or {}
    verdict = quality.get("verdict")
    if verdict == "冲突" or (quality.get("checked") and verdict in ("一致", "轻微偏差")):
        return verdict
    return "未校验"


def compare_evidence(old, new):
    changes, risks, metrics = [], [], []
    result = {"metrics": metrics, "new_risks": risks, "changes": changes, "note": ""}
    for key, title in (("day", "日线"), ("week", "周线"), ("month", "月线")):
        before, after = (_quality(ev.get(key) or {}) for ev in (old, new))
        if before != after:
            changes.append(f"{title}校验从「{before}」变为「{after}」")

    a, b = old.get("day") or {}, new.get("day") or {}
    if any(_quality(day) in ("冲突", "缺失") for day in (a, b)):
        result["note"] = "日线缺失或来源冲突，暂停比较日线指标。"
        return result
    if not a.get("source") or a["source"] != b.get("source"):
        result["note"] = "两次日线来源不同或未标明来源，无法直接比较。"
        return result
    try:
        start, end = date.fromisoformat(a["last_date"]), date.fromisoformat(b["last_date"])
    except (ValueError, TypeError):
        result["note"] = "日线日期不完整，无法直接比较。"
        return result
    if start > end:
        result["note"] = "本次日线早于上次，暂不判断变化。"
        return result
    if start == end:
        result["note"] = "两份报告对应同一交易日，差值仅反映快照变化。"
    if any(_quality(day) == "未校验" for day in (a, b)):
        result["note"] += "有日线未完成跨源校验。"

    def values(ev):
        data = ev.get("daily_indicators") or {}
        return [ev["day"]["latest_close"], *(_number(data.get(k)) for k in ("ma5", "ma20", "macd", "rsi14"))]

    left, right = values(old), values(new)
    for label, before, after in zip(("日线收盘", "MA5", "MA20", "MACD 柱", "RSI14"), left, right):
        if before is None and after is None:
            continue
        delta = round(after - before, 4) if None not in (before, after) else None
        metrics.append({"label": label, "before": before, "after": after, "delta": delta})

    # Compare endpoint states only. A change between reports does not date an intraday crossing.
    if None not in left[1:3] + right[1:3]:
        if left[1] >= left[2] and right[1] < right[2]:
            risks.append("MA5 已低于 MA20")
        elif left[1] < left[2] and right[1] >= right[2]:
            changes.append("MA5 已回到 MA20 或上方")
    if None not in (left[3], right[3]):
        if left[3] >= 0 > right[3]:
            risks.append("MACD 柱由非负转为负值")
        elif left[3] < 0 <= right[3]:
            changes.append("MACD 柱已回到零轴或上方")
    if None not in (left[4], right[4]):
        if left[4] < 70 <= right[4]:
            risks.append("RSI14 进入高位区间（≥ 70）")
        elif left[4] > 30 >= right[4]:
            risks.append("RSI14 进入低位区间（≤ 30）")
        elif not 30 < left[4] < 70 and 30 < right[4] < 70:
            changes.append("RSI14 已回到 30 与 70 之间")
    return result


def _excerpt(msg, evidence):
    day = evidence.get("day") or {}
    parts = {"at": iso_utc(msg.created_at), "date": day.get("last_date"), "source": day.get("source")}
    if any(_quality(evidence.get(key) or {}) == "冲突" for key in ("day", "week", "month")):
        return {**parts, "conclusion": "数据来源冲突，本次仅对照可核实的数据。"}
    sections = {}
    for block in re.split(r"^#{2,3}[ \t]+", msg.content, flags=re.M)[1:]:
        title, _, body = block.partition("\n")
        sections[title.strip().strip("*")] = re.split(r"^>\s*以上内容由 AI", body, flags=re.M)[0].strip()
    return {**parts, "conclusion": sections.get("综合判断"), "risk": sections.get("风险提示")}


def report_comparison(db, user_id, msg, snapshot):
    previous = previous_report(db, user_id, msg.stock_code, snapshot["market"], msg.id)
    if not previous:
        return None
    prior, old = previous
    new = snapshot["evidence"]
    return {"previous_id": prior.id, "previous": _excerpt(prior, old), "current": _excerpt(msg, new),
            **compare_evidence(old, new)}
