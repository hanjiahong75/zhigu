"""Annual A-share figures in CNY and the latest dated valuation."""
import math
import re

from curl_cffi import requests

from .cache_utils import memo_ttl


def _rows(symbol: str, report: str, columns: str, date_key: str, limit: int) -> list[dict]:
    annual = '(REPORT_TYPE="年报")' if date_key == "REPORT_DATE" else ""
    try:
        response = requests.get("https://datacenter-web.eastmoney.com/api/data/v1/get", params={
            "reportName": report, "columns": f"SECUCODE,{date_key},{columns}",
            "filter": f'(SECUCODE="{symbol}"){annual}', "sortColumns": date_key,
            "sortTypes": "-1", "pageNumber": 1, "pageSize": limit, "source": "WEB", "client": "WEB",
        }, timeout=5)
        response.raise_for_status()
        rows = (response.json().get("result") or {}).get("data") or []
        return [row for row in rows if row.get("SECUCODE") == symbol and row.get(date_key)]
    except (requests.RequestsError, ValueError, AttributeError, TypeError):
        return []


def _number(value) -> float | None:
    try:
        n = float(value)
        return n if math.isfinite(n) else None
    except (ValueError, TypeError, OverflowError):
        return None


def is_a_share(code: str, market: str) -> bool:
    prefixes = {"sh": ("600", "601", "603", "605", "688"),
                "sz": ("000", "001", "002", "003", "300", "301")}
    return code[:3] in prefixes.get(market.lower(), ()) and bool(re.fullmatch(r"[0-9]{6}", code))


@memo_ttl(300)
def get_stock_financials(code: str, market: str) -> dict:
    market = market.lower()
    supported = is_a_share(code, market)
    valuation = {"pe_ttm": None, "pb": None, "date": None, "source": "东方财富"}
    result = {"code": code, "market": market, "supported": supported, "source": "东方财富",
              "periods": [], "valuation": valuation}
    if not supported:
        return result

    symbol = f"{code}.{market.upper()}"
    rows = _rows(symbol, "RPT_F10_FINANCE_MAINFINADATA",
                 "REPORT_TYPE,CURRENCY,TOTALOPERATEREVE,PARENTNETPROFIT,NETCASH_OPERATE_PK",
                 "REPORT_DATE", 4)
    for row in reversed(rows):
        date = row["REPORT_DATE"][:10]
        if row.get("REPORT_TYPE") != "年报" or row.get("CURRENCY") != "CNY" or not date.endswith("-12-31"):
            continue
        result["periods"].append({
            "date": date,
            "revenue": _number(row.get("TOTALOPERATEREVE")),
            "net_profit": _number(row.get("PARENTNETPROFIT")),
            "operating_cash_flow": _number(row.get("NETCASH_OPERATE_PK")),
        })

    prices = _rows(symbol, "RPT_VALUEANALYSIS_DET", "PE_TTM,PB_MRQ", "TRADE_DATE", 1)
    if prices:
        latest = prices[0]
        valuation.update(date=latest["TRADE_DATE"][:10], pe_ttm=_number(latest.get("PE_TTM")),
                         pb=_number(latest.get("PB_MRQ")))
    return result
