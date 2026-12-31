"""Prepare the same dated evidence for a mainland stock report and its reader."""

import asyncio
import json

from .agent_tools import execute_tool
from .research_trace import period_step, quote_step
from .stock_data import get_kline_data, get_realtime_quote
from .stock_financials import get_stock_financials
from .technical import calc_all_indicators


def _period(code: str, market: str, klt: str) -> dict:
    result = json.loads(execute_tool("get_kline_data", {
        "code": code, "market": market, "klt": klt, "days": 500,
    }))
    if not result.get("last_date"):
        return {"error": "暂无数据"}
    quality = result.get("data_quality", {})
    sources = quality.get("sources", [])
    if quality.get("checked"):
        same_date = all(s["last_date"] == result["last_date"] for s in sources)
        feed = {"东方财富": "eastmoney", "新浪财经": "sina"}.get(result.get("source"))
        same_close = len(sources) == 2 and any(
            s["close"] == result["latest_close"] and (not feed or s.get("name") == feed) for s in sources
        )
        if not same_date or (not same_close and quality.get("verdict") != "冲突"):
            result["data_quality"] = {"checked": False, "verdict": "未校验",
                                      "reason": "校验样本与报告行情不一致", "sources": sources}
    return result


def report_inputs(evidence: dict) -> str:
    """为生成和复核提供同一组首尾值，保留原快照供用户回看。"""
    data = dict(evidence)
    for key in ("day", "week", "month"):
        period = evidence[key]
        bars = period.get("recent_5") or []
        if len(bars) != 5:
            continue
        first, last = bars[0], bars[-1]
        window = {"start": first["date"], "end": last["date"],
                  "start_close": first["close"], "end_close": last["close"],
                  "change_pct": round((last["close"] / first["close"] - 1) * 100, 2)}
        data[key] = {**period, "window": window}
        if key != "day":
            # 数据源未标记本周、本月是否已结束，避免把累计量当作完整周期量。
            data[key]["recent_5"] = bars[:-1] + [{"date": last["date"], "close": last["close"]}]
    return json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def report_steps(evidence: dict):
    """Describe the exact report snapshot without fetching another quote or indicator."""
    yield quote_step(evidence.get("quote"))
    for key, label in (("day", "日线"), ("week", "周线"), ("month", "月线")):
        yield period_step(label, evidence[key])

    figures = [f"{name.upper()} {value:.2f}" for name, value in evidence.get("daily_indicators", {}).items()
               if value is not None]
    yield {"label": "日线指标", "state": "ok" if figures else "empty",
           "detail": " · ".join(figures) or "没有可用于计算指标的日线样本"}
    finance = evidence.get("financials", {})
    if finance.get("supported"):
        dates = [row["date"] for row in finance["periods"]]
        valuation = finance.get("valuation", {}).get("date")
        year = "年报 " + "、".join(dates) if dates else "缺少年报"
        price = "估值日 " + valuation if valuation else "缺少估值"
        yield {"label": "财务与估值", "state": "ok" if dates and valuation else "warning" if dates or valuation else "empty",
               "detail": " · ".join(filter(None, (finance.get("source"), year, price)))}


def conflict_summary(evidence: dict) -> str:
    """When two feeds disagree, publish a reproducible data summary without model prose."""
    periods = (("day", "日线"), ("week", "周线"), ("month", "月线"))
    conflicts = [name for key, name in periods if evidence[key].get("data_quality", {}).get("verdict") == "冲突"]
    if not conflicts:
        return ""
    sections = [f"## 综合判断\n{'、'.join(conflicts)}收盘价存在冲突，暂停生成 AI 研判。以下仅列示行情核对结果。"]
    for key, name in periods:
        period = evidence[key]
        quality = period.get("data_quality", {})
        bars = period.get("recent_5") or []
        if name in conflicts:
            labels = {"eastmoney": "东方财富", "sina": "新浪财经"}
            prices = "、".join(f"{labels[s['name']]} {s['close']}" for s in quality["sources"])
            body = f"{period['last_date']} 收盘价分歧（{prices}），暂不判断走势。"
        elif not period.get("last_date"):
            body = "暂无行情。"
        elif len(bars) < 5:
            body = "不足五期，暂不计算变化。"
        else:
            first, last = bars[0], bars[-1]
            change = (last["close"] / first["close"] - 1) * 100
            body = (f"{first['date']} 至 {last['date']}，收盘价从 {first['close']} 到 {last['close']}，"
                    f"首尾变化 {change:+.2f}%（{period.get('source') or '来源未知'}，"
                    f"最新一期{quality.get('verdict', '未校验')}）。")
        sections.append(f"## {name}\n{body}")
    return "\n\n".join(sections) + "\n\n## 风险提示\n数据有待复核，以上内容不构成投资建议。"


async def prepare_report(code: str, market: str) -> dict:
    day, week, month, quote, finance = await asyncio.gather(
        *(asyncio.to_thread(_period, code, market, klt) for klt in ("101", "102", "103")),
        asyncio.to_thread(get_realtime_quote, code, market),
        asyncio.to_thread(get_stock_financials, code, market),
    )
    # The daily tool above populates this exact cache key. Never use the displayed
    # chart's selected period for the daily indicators.
    usable = day.get("last_date") and day.get("data_quality", {}).get("verdict") != "冲突"
    bars = await asyncio.to_thread(get_kline_data, code, market, 500, "101") if usable else []
    if bars and (bars[-1]["date"] != day["last_date"] or bars[-1]["close"] != day["latest_close"]):
        bars = []
    indicators = calc_all_indicators(bars) if len(bars) >= 5 else None
    technical = {}
    if indicators:
        technical = {
            "ma5": indicators["ma"]["ma5"][-1], "ma20": indicators["ma"]["ma20"][-1],
            "macd": indicators["macd"]["macd"][-1], "rsi14": indicators["rsi"]["rsi14"][-1],
        }
    evidence = {
        "code": code, "market": market, "quote": quote,
        "day": day, "week": week, "month": month, "daily_indicators": technical,
        "financials": {**finance, "periods": finance["periods"][-2:]},
    }
    return {
        "type": "stock", "stock_code": code, "market": market,
        "stock_name": (quote or {}).get("name") or code, "quote": quote,
        "kline": bars or None, "indicators": indicators, "evidence": evidence,
    }
