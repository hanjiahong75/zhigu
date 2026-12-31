"""Short, display-safe summaries of the data actually returned by research tools."""
import json
import re
from datetime import datetime, timezone

from ..utils.time import iso_utc


_LABELS = {
    "search_stock": "股票检索", "get_stock_quote": "实时行情", "get_kline_data": "历史 K 线",
    "get_technical_indicators": "技术指标", "get_market_overview": "市场指数", "get_watchlist": "自选股",
    "get_portfolio": "持仓信息", "get_portfolio_risk": "持仓风险", "retrieve_stock_memories": "历史分析",
    "search_stock_news": "个股新闻与公告", "get_financial_data": "财务数据", "get_industry_pe": "行业市盈率",
    "search_global_stock": "海外股票检索", "get_global_quote": "海外行情", "get_global_kline": "海外 K 线",
    "get_global_indicators": "海外技术指标", "get_strategy_signal": "综合策略信号",
}
_LISTS = {"search_stock": "stocks", "search_global_stock": "stocks", "get_market_overview": "indices",
          "search_stock_news": "news", "get_industry_pe": "industries", "get_watchlist": "stocks"}


def _step(label, state, *parts):
    return {"label": label, "state": state, "detail": " · ".join(filter(None, parts))[:120]}


def _number(value):
    return type(value) in (int, float) and -1e18 < value < 1e18


def _source(data):
    source = data.get("source")
    return source if source in ("东方财富", "东方财富（AKShare）", "腾讯财经", "新浪财经", "新浪财经 · 昨收价",
                                "tradingview", "akshare", "cache", "global") else ""


def _date(value):
    if isinstance(value, str) and re.fullmatch(r"[0-9T .:+Z-]{8,32}", value):
        try:
            datetime.fromisoformat(value)
            return value
        except ValueError:
            pass
    return ""


def quote_step(quote: dict | None) -> dict:
    if not quote or not _number(quote.get("price")):
        return _step("实时行情", "empty", "暂无报价")
    source = _source(quote)
    state = "warning" if source == "新浪财经 · 昨收价" else "ok"
    return _step("实时行情", state, f"价格 {quote['price']}", source, _date(quote.get("as_of")))


def period_step(label: str, period: dict) -> dict:
    date = _date(period.get("last_date"))
    if not date or not _number(period.get("latest_close")):
        return _step(label, "empty", "暂无行情")
    quality = period.get("data_quality") or {}
    verdict = quality.get("verdict")
    state = {"一致": "ok", "轻微偏差": "warning", "冲突": "conflict"}.get(verdict, "unchecked")
    if not quality.get("checked") and state != "conflict":
        state = "unchecked"
    deviation = quality.get("max_deviation_pct")
    note = "未校验" if state == "unchecked" else verdict
    if state != "unchecked" and _number(deviation):
        note += f"，偏差 {deviation}%"
    return _step(label, state, date, _source(period), f"收盘 {period['latest_close']}", note)


def citations_supported(reply: str, steps: list) -> bool:
    """A tool name alone only identifies evidence when the call was unique."""
    prose = re.sub(r"```[\s\S]*?```|`[^`\n]*`", "", reply)
    for group in re.findall(r"\[来源\s*[:：]\s*([\w# ,，、]+)\]", prose):
        for token in re.split(r"[ ,，、]+", group.strip()):
            name = token.partition("#")[0]
            if name not in _LABELS and "#" not in token:
                continue
            hits = [s for s in steps if s.get("tool") == name and token in (name, s.get("ref"))]
            if len(hits) != 1 or hits[0]["state"] in ("error", "conflict", "empty"):
                return False
    return True


def tool_step(name: str, args: dict, raw: str) -> dict:
    """Never persist raw prompts, tool errors, holdings or retrieved prose."""
    label = _LABELS.get(name, "工具查询")
    try:
        data = json.loads(raw)
        if not isinstance(data, dict) or "error" in data or name not in _LABELS:
            return _step(label, "error", "查询失败")
        if not data or data.get("found") is False:
            return _step(label, "empty", "暂无数据")
        code = args.get("code")
        if name not in ("get_portfolio", "get_portfolio_risk", "get_watchlist", "retrieve_stock_memories") and \
                isinstance(code, str) and re.fullmatch(r"[0-9]{5,6}|[A-Z]{1,5}", code):
            label += " " + code
        if name in ("get_stock_quote", "get_global_quote"):
            result = quote_step(data.get("quote", data))
            return {**result, "label": label}
        if name == "get_kline_data":
            period = {"101": "日线", "102": "周线", "103": "月线"}.get(str(args.get("klt", "101")))
            return period_step(label + (" · " + period if period else ""), data)
        if name == "get_global_kline" and data.get("recent"):
            last = data["recent"][-1]
            return period_step(label, {"last_date": last["date"], "latest_close": last["close"]})
        if name in _LISTS:
            items = data.get(_LISTS[name])
            if isinstance(items, list) and items:
                return _step(label, "ok", f"获取 {len(items)} 项")
        if name == "get_portfolio" and data.get("has_portfolio") and data.get("items"):
            return _step(label, "ok", "已读取持仓摘要")
        if name == "get_portfolio_risk" and data.get("covered_ids"):
            return _step(label, "warning" if data.get("excluded") else "ok",
                         "部分持仓缺少历史数据" if data.get("excluded") else "已计算组合风险")
        if name == "retrieve_stock_memories" and data.get("found") and data.get("context"):
            return _step(label, "ok", "已找到历史分析")
        if name in ("get_technical_indicators", "get_global_indicators"):
            ind = data.get("indicators", data)
            ma = ind.get("ma", ind)
            values = [("MA5", ma.get("ma5")), ("MA20", ma.get("ma20")), ("RSI", ind.get("rsi_14", ind.get("rsi")))]
            parts = [f"{key} {value:g}" for key, value in values if _number(value)]
            if parts:
                return _step(label, "ok", *parts, _date(ind.get("last_date")), _source(ind))
        if name == "get_financial_data" and data.get("periods"):
            latest = data["periods"][0]
            parts = [f"{key} {latest[key]:g}%" for key in ("ROE", "毛利率", "净利率", "资产负债率", "营收增长率", "净利增长率")
                     if _number(latest.get(key))]
            if not parts:
                parts = [f"{key} {latest[key]:g}" for key in ("EPS", "营业总收入", "归母净利润")
                         if _number(latest.get(key))]
            if parts:
                return _step(label, "ok", _date(latest.get("report_date")), "AKShare", *parts[:2])
        if name == "get_strategy_signal" and _number(data.get("score")):
            factors = [c for c in data.get("components", []) if c.get("name") in ("均线", "MACD", "RSI", "布林带", "量比")
                       and _number(c.get("score"))]
            if factors:
                top = max(factors, key=lambda c: abs(c["score"]))
                ts = data.get("ts")
                time = iso_utc(datetime.fromtimestamp(ts, timezone.utc)) if _number(ts) else ""
                return _step(label, "ok", f"综合得分 {data['score']}", f"{top['name']} 得分 {top['score']}", time)
        return _step(label, "empty", "暂无有效数据")
    except (ValueError, TypeError, KeyError, IndexError, AttributeError, OverflowError, OSError, RecursionError):
        return _step(label, "error", "无法解析数据")
