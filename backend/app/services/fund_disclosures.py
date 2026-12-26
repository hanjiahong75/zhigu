"""东方财富基金定期披露。股票与行业各取自己的最新有效报告。"""
import math
import re
from datetime import date

from bs4 import BeautifulSoup
from curl_cffi import requests

from .cache_utils import memo_ttl


def _date(value):
    try:
        day = date.fromisoformat(str(value)[:10])
    except ValueError:
        return ""
    return day.isoformat() if day <= date.today() else ""


def _pct(value):
    try:
        number = float(str(value).strip().rstrip("%"))
    except ValueError:
        return None
    return number if math.isfinite(number) and 0 <= number <= 100 else None


def _stocks(code):
    response = requests.get("https://fundf10.eastmoney.com/FundArchivesDatas.aspx",
                            params={"type": "jjcc", "code": code, "topline": "10",
                                    "year": "", "month": ""},
                            headers={"Referer": "https://fundf10.eastmoney.com/"}, timeout=5)
    response.raise_for_status()
    # 仅解析嵌入的表格，不执行上游脚本。
    blocks = BeautifulSoup(response.text, "html.parser").select(".boxitem")
    if not blocks and 'content:""' not in response.text:
        raise ValueError("股票披露格式异常")
    latest, rows = "", []
    for block in blocks:
        label = block.select_one("h4 font")
        day = _date(label.get_text(strip=True)) if label else ""
        if day <= latest or not block.select_one(f'h4 a[href$="/{code}.html"]'):
            continue
        headers = [th.get_text(strip=True) for th in block.select("thead th")]
        items = []
        for tr in block.select("tbody tr"):
            cells = dict(zip(headers, tr.select("td")))
            ticker = cells["股票代码"].get_text(strip=True)
            name = cells["股票名称"].get_text(strip=True)
            pct = _pct(cells["占净值比例"].get_text(strip=True))
            if not ticker or not name or pct is None:
                continue
            link = cells["股票代码"].find("a", href=True)
            secid = link["href"].rsplit("/", 1)[-1] if link else ""
            market = ""
            if secid == "116." + ticker:
                market = "hk"
            elif secid in ("1." + ticker, "0." + ticker) and len(ticker) == 6:
                market = "sh" if secid.startswith("1.") else "sz"
            items.append({"code": ticker, "name": name, "market": market, "pct": pct})
        if items:
            latest, rows = day, sorted(items, key=lambda i: -i["pct"])[:10]
    return latest, rows


def _industries(code):
    response = requests.get("https://api.fund.eastmoney.com/f10/HYPZ/",
                            params={"fundCode": code, "year": ""},
                            headers={"Referer": "https://fundf10.eastmoney.com/"}, timeout=5)
    response.raise_for_status()
    data = response.json()["Data"]
    if data["FundCode"] != code:
        raise ValueError("行业披露基金代码不符")
    latest, rows = "", []
    for report in data["QuarterInfos"]:
        day = _date(report["JZRQ"])
        if day <= latest:
            continue
        items = []
        for item in report["HYPZInfo"]:
            if item.get("BZDM") != code or _date(item.get("FSRQ")) != day:
                continue
            pct = _pct(item.get("ZJZBL"))
            name = (item.get("HYMC") or "").strip()
            if name and name != "合计" and pct is not None:
                items.append({"name": name, "pct": pct})
        if items:
            latest, rows = day, sorted(items, key=lambda i: -i["pct"])
    return latest, rows


@memo_ttl(300)
def get_fund_holdings(code: str) -> dict:
    result = {"quarter": "", "industry_date": "", "stocks": [], "industries": [],
              "source": "东方财富 · 天天基金", "warning": ""}
    if not re.fullmatch("[0-9]{6}", code):
        return {**result, "warning": "请核对基金代码"}
    warnings = []
    for fetch, label, day_key, rows_key in [
        (_stocks, "股票持仓", "quarter", "stocks"),
        (_industries, "行业配置", "industry_date", "industries"),
    ]:
        try:
            result[day_key], result[rows_key] = fetch(code)
            if not result[rows_key]:
                warnings.append(f"暂无可用的{label}披露")
        except (requests.RequestsError, ValueError, TypeError, KeyError, AttributeError):
            warnings.append(f"{label}数据源暂时不可用")
    result["warning"] = "，".join(warnings)
    return result
