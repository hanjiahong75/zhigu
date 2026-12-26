"""天天基金公开目录、净值和分类榜。只解码数据字段，不执行远端脚本。"""
import json
import math
import re
from datetime import datetime, timedelta, timezone

import pandas as pd
from curl_cffi import requests

from .cache_utils import memo_ttl

BASE = "https://fund.eastmoney.com"
CHINA = timezone(timedelta(hours=8))


class FundDataError(Exception):
    pass


def _fetch(path, params=None):
    try:
        response = requests.get(BASE + path, params=params, headers={"Referer": BASE + "/"}, timeout=9)
        response.raise_for_status()
        return response.content.decode("utf-8-sig")
    except (requests.RequestsError, UnicodeError) as exc:
        raise FundDataError("基金数据源暂时不可用，请稍后重试") from exc


def _field(text, key):
    match = re.search(r"\b" + key + r"\s*[:=]\s*", text)
    if match:
        try:
            return json.JSONDecoder().raw_decode(text, match.end())[0]
        except ValueError:
            pass
    return None


def _num(value):
    try:
        n = float(value)
        return n if math.isfinite(n) else None
    except (ValueError, TypeError):
        return None


@memo_ttl(3600)
def _directory():
    rows = _field(_fetch("/js/fundcode_search.js"), "var r")
    if not isinstance(rows, list) or not rows:
        raise FundDataError("暂时无法读取基金目录")
    return {r[0]: dict(code=r[0], pinyin_short=r[1], name=r[2], fund_type=r[3], pinyin=r[4])
            for r in rows if isinstance(r, list) and len(r) >= 5 and all(isinstance(v, str) for v in r[:5])}


def search_funds(keyword: str) -> list[dict]:
    kw = keyword.strip().lower()
    if not kw:
        return []
    rows = [r for r in _directory().values() if kw in r["code"] or kw in r["name"].lower()
            or kw in r["pinyin"].lower() or kw in r["pinyin_short"].lower()]
    rows.sort(key=lambda r: (r["code"] != kw, not r["name"].lower().startswith(kw), r["code"]))
    return rows[:30]


def _history(rows, today):
    values = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        ms, nav = _num(row.get("x")), _num(row.get("y"))
        if not ms or not 0 < ms < 4102444800000 or nav is None or nav <= 0:
            continue
        day = datetime.fromtimestamp(ms / 1000, CHINA).date()
        if day <= today:
            change = _num(row.get("equityReturn"))
            values[day] = {"date": str(day), "nav": nav,
                           "daily_return": change if change is not None and change > -100 else None}
    return [values[d] for d in sorted(values)]


def _periods(history):
    # 取自然月边界当日或此前最近净值，其后逐日复合；不足整段时不冒充完整收益。
    end = pd.Timestamp(history[-1]["date"])
    result = {}
    for months, label in [(1, "近1月"), (3, "近3月"), (6, "近6月"), (12, "近1年"),
                          (24, "近2年"), (60, "近5年"), (0, "成立以来")]:
        cutoff = (end - pd.DateOffset(months=months)).date().isoformat() if months else history[0]["date"]
        start = next((i for i in range(len(history) - 1, -1, -1) if history[i]["date"] <= cutoff), None)
        changes = [r["daily_return"] for r in history[start + 1:]] if start is not None else []
        result[label] = None
        if changes and None not in changes:
            total = math.prod(1 + n / 100 for n in changes)
            if math.isfinite(total * 100):
                result[label] = round((total - 1) * 100, 2)
    return result


@memo_ttl(300)
def get_fund_nav(code: str) -> dict:
    text = _fetch(f"/pingzhongdata/{code}.js")
    if _field(text, "fS_code") != code:
        raise FundDataError("未找到对应净值，请核对基金代码")
    data = _field(text, "Data_netWorthTrend")
    if not data and "Data_millionCopiesIncome" in text:
        raise FundDataError("货币基金按万份收益披露，暂不支持单位净值对比")
    history = _history(data or [], datetime.now(CHINA).date())
    if not history:
        raise FundDataError("该基金暂无有效单位净值")
    try:
        info = _directory().get(code, {})
    except FundDataError:
        info = {}
    managers = _field(text, "Data_currentFundManager") or []
    last = history[-1]
    return {"code": code, "name": _field(text, "fS_name") or info.get("name") or code,
            "fund_type": info.get("fund_type", ""),
            "manager": "、".join(m["name"] for m in managers if isinstance(m, dict) and m.get("name")),
            "nav_date": last["date"], "nav": last["nav"], "daily_return": last["daily_return"],
            "nav_history": history, "period_returns": _periods(history), "source": "天天基金"}


@memo_ttl(300)
def get_fund_recommendations() -> dict:
    today = datetime.now(CHINA).date()
    text = _fetch("/data/rankhandler.aspx", {
        "op": "ph", "dt": "kf", "ft": "all", "gs": "0", "sc": "1nzf", "st": "desc",
        "sd": (today - timedelta(days=365)).isoformat(), "ed": today.isoformat(), "pi": 1, "pn": 30000,
        "rs": "", "qdii": "", "tabSubtype": ",,,,,", "dx": "1",
    })
    rows = _field(text, "datas")
    if not isinstance(rows, list) or not rows:
        raise FundDataError("暂时无法读取基金榜单")
    directory = _directory()
    groups = {k: [] for k in ("hot", "bond", "index", "qdii", "commodity")}
    # 数据源已按近一年涨幅降序排列。使用固定顺序，避免每次刷新随机换样。
    for raw in rows:
        r = raw.split(",")
        if len(r) < 21 or not re.fullmatch(r"[0-9]{6}", r[0]) or _num(r[11]) is None:
            continue
        category = directory.get(r[0], {}).get("fund_type", "")
        matches = {"hot": True, "bond": "债券" in category, "index": "指数" in category,
                   "qdii": "QDII" in category, "commodity": "黄金" in r[1] or "石油" in r[1]}
        for key, match in matches.items():
            if match and len(groups[key]) < 12:
                groups[key].append(dict(code=r[0], name=r[1], fund_type=category, nav_date=r[3],
                                        nav=_num(r[4]), daily_return=_num(r[6]), return_1m=_num(r[8]),
                                        return_3m=_num(r[9]), return_6m=_num(r[10]), return_1y=_num(r[11]),
                                        return_ytd=_num(r[14]), fee=r[20] or None))
        if all(len(group) == 12 for group in groups.values()):
            break
    if not groups["hot"]:
        raise FundDataError("基金榜单暂无有效数据")
    return groups
