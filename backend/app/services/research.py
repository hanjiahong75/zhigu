"""Prepare the same dated evidence for a mainland stock report and its reader."""

import asyncio
import json

from .agent_tools import execute_tool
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
        same_close = any(s["close"] == result["latest_close"] for s in sources)
        if not same_date or (not same_close and quality.get("verdict") != "冲突"):
            result["data_quality"] = {"checked": False, "verdict": "未校验", "reason": "校验样本与报告行情不一致"}
    return result


async def prepare_report(code: str, market: str) -> dict:
    day, week, month, quote, finance = await asyncio.gather(
        *(asyncio.to_thread(_period, code, market, klt) for klt in ("101", "102", "103")),
        asyncio.to_thread(get_realtime_quote, code, market),
        asyncio.to_thread(get_stock_financials, code, market),
    )
    # The daily tool above populates this exact cache key. Never use the displayed
    # chart's selected period for the daily indicators.
    bars = await asyncio.to_thread(get_kline_data, code, market, 500, "101") if day.get("last_date") else []
    indicators = calc_all_indicators(bars) if len(bars) >= 5 else None
    technical = {}
    if indicators and bars[-1]["date"] == day["last_date"] and bars[-1]["close"] == day["latest_close"]:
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
