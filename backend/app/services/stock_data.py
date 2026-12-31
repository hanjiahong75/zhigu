"""Stock data service using akshare + direct eastmoney API."""
import json
from html import unescape
from urllib.parse import urlsplit

import akshare as ak
from curl_cffi import requests
import pandas as pd
import re
from typing import Optional
from ..config import QUOTE_POLL_CHUNK_SIZE, KLINE_TOLERANCE_PCT
from .cache_utils import memo_ttl
from .fund_data import get_fund_nav, get_fund_recommendations, search_funds
from .fund_disclosures import get_fund_holdings


def _safe_float(v, default: float = 0.0) -> float:
    """Parse EastMoney numeric fields that may be '-' or empty."""
    try:
        return float(v)
    except (TypeError, ValueError):
        return default

@memo_ttl(120)
def _suggest_a_shares(query: str) -> Optional[list[dict]]:
    """Tencent suggest API: matches code, name, full pinyin and pinyin initials."""
    try:
        r = requests.get("https://smartbox.gtimg.cn/s3/", params={"q": query, "t": "all"}, timeout=3)
        r.raise_for_status()
        body = r.content.decode("gbk", "ignore").split('"')[1]
    except (requests.RequestsError, IndexError):
        return None
    hits = []
    for entry in body.split("^"):
        parts = entry.split("~")
        if len(parts) < 5:
            continue
        market, code, name, _pinyin, kind = parts[:5]
        # A-share equities and SH/SZ indices only; other markets come from global_symbols
        if market not in ("sh", "sz") or not (kind.startswith("GP-A") or kind == "ZS"):
            continue
        if "\\u" in name:  # names arrive as \uXXXX escapes
            try:
                name = name.encode("latin-1").decode("unicode_escape")
            except Exception:
                pass
        hits.append({"code": code, "name": name, "market": market})
    return hits


@memo_ttl(3600)
def _a_share_directory():
    return ak.stock_info_a_code_name()[["code", "name"]].dropna()


@memo_ttl(3600)
def get_stock_industry(code: str) -> str:
    """仅在录入者主动查询时查找 A 股行业，识别结果可编辑。"""
    try:
        secid = ("1." if code.startswith("6") else "0.") + code
        response = requests.get("https://push2.eastmoney.com/api/qt/stock/get",
                                params={"secid": secid, "fields": "f57,f127"}, timeout=5)
        response.raise_for_status()
        fields = response.json().get("data") or {}
        sector = fields.get("f127")
        if fields.get("f57") == code and isinstance(sector, str) and sector.strip() != "-":
            return sector.strip()
    except (requests.RequestsError, ValueError, AttributeError):
        pass
    return ""


def search_stocks(keyword: str) -> list[dict]:
    """Search A-share stocks by code, name or pinyin (falls back to code/name match)."""
    keyword = keyword.strip().lower()
    if not keyword:
        return []
    qualified = re.fullmatch(r"(sh|sz)\s*(\d{6})|(\d{6})\.(sh|sz)", keyword)
    market = ""
    if qualified:
        market = qualified[1] or qualified[4]
        keyword = qualified[2] or qualified[3]
    hits = _suggest_a_shares(keyword)
    # Only download the fallback directory on outage, never for an empty suggestion list.
    if hits is None:
        if keyword.isascii() and not keyword.isdigit():
            return []
        try:
            df = _a_share_directory()
            mask = df["name"].str.contains(keyword, case=False, regex=False) | df["code"].str.contains(keyword, regex=False)
            hits = [{"code": code, "name": name, "market": "sh" if code.startswith("6") else "sz"}
                    for code, name in df[mask].itertuples(index=False, name=None)
                    if code.startswith(("0", "3", "6"))]
        except Exception:
            return []
    if market:
        hits = [item for item in hits if item["market"] == market and item["code"] == keyword]
    return hits[:20]


_CN_INDICES = ("1.000001", "0.399001", "0.399006", "1.000688", "1.000300")
_GLOBAL_INDEX_SYMBOLS = {
    "100.HSI": ("hk", "rt_hkHSI"), "100.HSCEI": ("hk", "rt_hkHSCEI"),
    "100.DJIA": ("us", "int_dji"), "100.NDX": ("us", "int_nasdaq"),
    "100.SPX": ("us", "int_sp500"), "100.N225": ("jp", "int_nikkei"),
    "100.FTSE": ("uk", "int_ftse"), "100.GDAXI": ("de", "int_dax30"),
    "100.KS11": ("kr", "znb_KOSPI"), "100.TWII": ("tw", "znb_TWJQ"),
}


@memo_ttl(3600)
def _us_secid(ticker: str) -> str:
    # 美股代码不带交易所，不能只靠首字母猜测市场。
    matches = _em_quotes([f"{exchange}.{ticker}" for exchange in (105, 106, 107)])
    if len(matches) != 1:
        raise ValueError("无法唯一确认美股交易所")
    return next(iter(matches))


def _security(code: str, market: str) -> tuple[str, str]:
    """Resolve EastMoney secid and market together. 000001 exists on both exchanges."""
    if code in _GLOBAL_INDEX_SYMBOLS:
        return code, _GLOBAL_INDEX_SYMBOLS[code][0]
    if market == "hk" and re.fullmatch(r"[0-9]{5}", code):
        return "116." + code, market
    if market == "us" and re.fullmatch(r"[A-Za-z][A-Za-z0-9.-]{0,14}", code):
        try:
            return _us_secid(code.upper()), market
        except (requests.RequestsError, ValueError, TypeError, AttributeError):
            return "", ""
    prefix, sep, number = code.rpartition(".")
    if len(number) != 6 or not number.isdigit():
        return "", ""
    if sep:
        if prefix not in ("0", "1"):
            return "", ""
        return code, "sh" if prefix == "1" else "sz"
    if market.lower() not in ("", "sz", "sh"):
        return "", ""
    if market.lower() == "sh" or code.startswith(("6", "9")):
        return "1." + code, "sh"
    return "0." + code, "sz"


def _number(value) -> Optional[float]:
    parsed = _safe_float(value, None)
    return parsed if pd.notna(parsed) and abs(parsed) < float("inf") else None


def _quote_time(value) -> Optional[str]:
    """EastMoney sends epoch seconds. Sina sends China-local dates and times."""
    from ..utils.time import iso_utc

    if not value:
        return None
    try:
        ts = (pd.Timestamp(value, tz="Asia/Shanghai") if isinstance(value, str) and not value.isdigit()
              else pd.Timestamp(int(value), unit="s", tz="UTC"))
        return iso_utc(ts.to_pydatetime()) if pd.notna(ts) else None
    except (ValueError, TypeError, OverflowError):
        return None


def _em_quotes(secids: list[str]) -> dict[str, dict]:
    """fltt=2 already returns decimal prices. Match f13 (exchange) as well as f12 (code)."""
    params = {
        "fltt": 2, "fields": "f2,f3,f4,f5,f6,f8,f12,f13,f14,f15,f16,f17,f18,f124",
        "secids": ",".join(secids),
    }
    r = requests.get("https://push2.eastmoney.com/api/qt/ulist.np/get", params=params,
                     headers={"Referer": "https://quote.eastmoney.com"}, timeout=8)
    r.raise_for_status()
    results = {}
    for item in (r.json().get("data") or {}).get("diff") or []:
        secid = f"{item.get('f13')}.{item.get('f12')}"
        if secid not in secids:
            continue
        price, pct, change = (_number(item.get(key)) for key in ("f2", "f3", "f4"))
        if not price or price < 0 or pct is None or change is None:
            continue
        results[secid] = {
            "name": str(item.get("f14", "")), "price": price,
            "change_pct": pct, "change_amount": change,
            "volume": _number(item.get("f5")), "amount": _number(item.get("f6")),
            "turnover": _number(item.get("f8")), "high": _number(item.get("f15")),
            "low": _number(item.get("f16")), "open": _number(item.get("f17")),
            "pre_close": _number(item.get("f18")),
            "source": "东方财富", "as_of": _quote_time(item.get("f124")),
        }
    return results


def _sina_quote(secid: str, market: str, *, allow_pre_close: bool = False) -> Optional[dict]:
    domestic = market in ("sh", "sz")
    if not domestic and secid not in _GLOBAL_INDEX_SYMBOLS:
        return None
    symbol = market + secid[2:] if domestic else _GLOBAL_INDEX_SYMBOLS[secid][1]
    r = requests.get(f"https://hq.sinajs.cn/list={symbol}",
                     headers={"Referer": "https://finance.sina.com.cn"}, timeout=8)
    r.raise_for_status()
    row = r.content.decode("gb18030").strip()
    if not row.startswith(f'var hq_str_{symbol}="'):
        return None
    fields = row.split('"')[1].split(",")
    opened = high = low = volume = amount = timestamp = None
    if domestic:
        # Full SH/SZ quotes include actual OHLC and timestamps for indices as well.
        name = fields[0]
        opened, prev, price, high, low = map(_number, fields[1:6])
        # 盘前最新价可能为零。昨收只供持仓估值，不推送为实时成交价。
        if allow_pre_close and not price and prev and prev > 0:
            return {"name": name, "price": prev, "pre_close": prev, "as_of": None,
                    "change_amount": None, "change_pct": None, "source": "新浪财经 · 昨收价"}
        if not price or not prev:
            return None
        change, pct = price - prev, (price - prev) / prev * 100
        volume, amount = map(_number, fields[8:10])
        if volume is not None and not symbol.startswith("sh000"):
            volume /= 100  # Sina SH indices use lots, SZ indices and equities use shares.
        if len(fields) > 31:
            timestamp = _quote_time(f"{fields[30]} {fields[31]}")
    elif symbol.startswith("rt_"):
        name = fields[1]
        opened, prev, high, low, price, change, pct = map(_number, fields[2:9])
        if len(fields) > 18:
            timestamp = _quote_time(f"{fields[17]} {fields[18]}")
    else:
        name = fields[0]
        price, change, pct = map(_number, fields[1:4])
        prev = round(price - change, 4) if price and change is not None else None
        if symbol.startswith("znb_") and len(fields) >= 12:
            opened, prev, high, low = map(_number, fields[8:12])
            timestamp = _quote_time(f"{fields[6]} {fields[7]}")
    if not price or price < 0 or change is None or pct is None:
        return None
    return {
        "name": name, "price": price, "change_pct": round(pct, 2), "change_amount": round(change, 4),
        "volume": volume, "amount": amount, "high": high, "low": low, "open": opened,
        "pre_close": prev, "turnover": None, "source": "新浪财经", "as_of": timestamp,
    }


def get_batch_quotes(codes: list[str], *, allow_pre_close: bool = False) -> dict[str, dict]:
    """Preserve each input key, including sh:000001 and sz:000001 in the same batch."""
    targets = {}
    for key in codes:
        market, _, code = key.rpartition(":")
        secid, market = _security(code, market)
        if secid:
            targets[key] = (code, market, secid)
    secids = list(dict.fromkeys(item[2] for item in targets.values()))
    quotes = {}
    for start in range(0, len(secids), QUOTE_POLL_CHUNK_SIZE):
        try:
            quotes.update(_em_quotes(secids[start:start + QUOTE_POLL_CHUNK_SIZE]))
        except (requests.RequestsError, ValueError, TypeError, AttributeError):
            pass  # Retry missing instruments independently on Sina.
    results = {}
    for key, (code, market, secid) in targets.items():
        if secid not in quotes:
            try:
                quotes[secid] = _sina_quote(secid, market, allow_pre_close=allow_pre_close)
            except (requests.RequestsError, ValueError, IndexError, TypeError):
                quotes[secid] = None
        if quotes[secid]:
            results[key] = {**quotes[secid], "code": code, "market": market}
    return results


@memo_ttl(5)
def get_realtime_quote(code: str, market: str = "sz") -> Optional[dict]:
    key = f"{market}:{code}"
    return get_batch_quotes([key]).get(key)


def _bar(date, opened, close, high, low, volume, amount, source: str) -> dict:
    numbers = [_number(v) for v in (opened, close, high, low, volume)]
    opened, close, high, low, volume = numbers
    if None in numbers or volume < 0 or not 0 < low <= min(opened, close) <= max(opened, close) <= high:
        raise ValueError("无效 K 线数据")
    return {
        "date": str(date), "open": opened, "close": close,
        "high": high, "low": low, "volume": volume,
        "amount": _number(amount), "source": source,
    }


_SINA_SCALES = {"5": "5", "15": "15", "30": "30", "60": "60",
                "101": "240", "102": "1200", "103": "7200"}
_PERIODS = {"101": "day", "102": "week", "103": "month"}


def _fetch_tencent_kline(symbol: str, period: str, limit: int) -> list[dict]:
    """腾讯前复权行情包括交易中的最新一根。指数使用原始行情。"""
    try:
        r = requests.get("https://web.ifzq.gtimg.cn/appstock/app/fqkline/get",
                         params={"param": f"{symbol},{period},,,{min(limit, 1000)},qfq"}, timeout=5)
        r.raise_for_status()
        series = (r.json().get("data") or {}).get(symbol, {})
        rows = series.get("qfq" + period) or series.get(period) or []
        # 长期分红会使早期前复权价格非正。只保留从最新一期向前连续有效的区间。
        bars = []
        for row in reversed(rows[-limit:]):
            if min(float(v) for v in row[1:5]) <= 0:
                break
            bars.append(_bar(*row[:6], None, "腾讯财经"))
        return bars[::-1]
    except (requests.RequestsError, ValueError, TypeError, AttributeError, IndexError):
        return []


def _fetch_sina_kline(symbol: str, scale: str, limit: int) -> list[dict]:
    """Sina returns shares, not lots, and does not supply turnover in this feed."""
    try:
        r = requests.get(
            "https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData",
            params={"symbol": symbol, "scale": scale, "ma": "no", "datalen": limit},
            headers={"Referer": "https://finance.sina.com.cn"}, timeout=10,
        )
        r.raise_for_status()
        raw = r.json()
        if not isinstance(raw, list):
            return []
        return [_bar(row["day"], row["open"], row["close"], row["high"], row["low"],
                     float(row["volume"]) / 100, row.get("amount"), "新浪财经") for row in raw[-limit:]]
    except (requests.RequestsError, ValueError, TypeError, KeyError):
        return []


def _em_rows(secid: str, klt: str, limit: int) -> list[str]:
    params = {"secid": secid, "fields1": "f1,f2,f3,f4,f5,f6",
              "fields2": "f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61"}
    if klt == "1":
        endpoint = "trends2"
        params.update(ndays="5", fields2="f51,f52,f53,f54,f55,f56,f57,f58")
    else:
        endpoint = "kline"
        params.update(klt=klt, fqt="1", end="20500101", lmt=str(limit))
    r = requests.get(f"https://push2his.eastmoney.com/api/qt/stock/{endpoint}/get", params=params,
                     headers={"Referer": "https://quote.eastmoney.com"}, timeout=10)
    r.raise_for_status()
    data = r.json().get("data") or {}
    if "market" in data and "code" in data and f"{data['market']}.{data['code']}" != secid:
        return []
    return (data.get("trends" if klt == "1" else "klines") or [])[-limit:]


@memo_ttl(30)
def _minute_rows(secid: str) -> list[list[str]]:
    return [line.split(",") for line in _em_rows(secid, "1", 5000)]


def _fetch_em_latest(code: str, market: str, klt: str, limit: int = 5) -> list[dict]:
    """只取东财原始行情，跨源校验不能在这里回退到新浪。"""
    secid, _ = _security(code, market)
    if not secid:
        return []
    rows = (_minute_rows(secid)[-limit:] if klt == "1" else
            [line.split(",") for line in _em_rows(secid, klt, limit)])
    bars = []
    # 早期前复权价格可能非正，历史分时也可能缺开盘价。只取最新连续有效区间。
    for values in reversed(rows):
        if len(values) < 7:
            break
        try:
            bar = _bar(*values[:7], "东方财富")
        except ValueError:
            break
        if klt == "1" and len(values) >= 8:
            bar["avg_price"] = _number(values[7])
        bars.append(bar)
    return bars[::-1]


@memo_ttl(120)
def verify_kline_consistency(code: str, market: str = "sz", klt: str = "101") -> dict:
    """Cross-check the newest bar across two independent market-data sources.

    A single-source system cannot tell a stale or wrong bar from a real one. This
    returns a `data_quality` descriptor that the agent (and the self-correction pass)
    can read before drawing conclusions from the data.

    Never raises and never blocks the caller: an unavailable source degrades to
    checked=False with a reason rather than an error.
    """
    if klt not in ("101", "102", "103"):
        return {"checked": False, "verdict": "未校验", "reason": "仅日/周/月线做跨源校验"}
    secid, exchange = _security(code, market)
    if exchange not in ("sh", "sz"):
        return {"checked": False, "verdict": "未校验", "reason": "海外标的暂不做跨源校验"}

    try:
        primary = _fetch_em_latest(code, market, klt, 5)
    except Exception:
        primary = []
    try:
        secondary = _fetch_sina_kline(exchange + secid[2:], _SINA_SCALES[klt], 5)
    except Exception:
        secondary = []

    sources = [{"name": name, "last_date": bars[-1]["date"], "close": bars[-1]["close"]}
               for name, bars in (("eastmoney", primary), ("sina", secondary)) if bars]
    if not primary:
        return {"checked": False, "verdict": "未校验", "reason": "主源(东财)不可用，无法交叉验证",
                "sources": sources}
    if not secondary:
        return {"checked": False, "verdict": "未校验", "reason": "次源(新浪)不可用",
                "sources": sources}

    last_p = primary[-1]
    sec = secondary[-1]
    if sec["date"] != last_p["date"]:
        return {"checked": False, "verdict": "未校验", "reason": "两源最新交易日不一致",
                "sources": sources}

    base = last_p["close"] or 0
    dev = round(abs(sec["close"] - base) / base * 100, 3) if base else 0.0
    if dev <= KLINE_TOLERANCE_PCT:
        verdict = "一致"
    elif dev <= KLINE_TOLERANCE_PCT * 4:
        verdict = "轻微偏差"
    else:
        verdict = "冲突"
    return {
        "checked": True,
        "verdict": verdict,
        "max_deviation_pct": dev,
        "tolerance_pct": KLINE_TOLERANCE_PCT,
        "preferred": "eastmoney" if verdict != "冲突" else None,
        "sources": sources,
    }


@memo_ttl(30)
def get_kline_data(code: str, market: str = "sz", days: int = 10000, klt: str = "101") -> list[dict]:
    secid, exchange = _security(code, market)
    if not secid or days <= 0:
        return []
    limit = min(days, 10000)
    try:
        bars = _fetch_em_latest(code, market, klt, limit)
        if bars:
            return bars
    except (requests.RequestsError, ValueError, TypeError, AttributeError):
        pass

    # Never label daily prices as minute, quarterly or yearly bars.
    if klt not in _SINA_SCALES:
        return []
    if exchange not in ("sh", "sz"):
        symbol = {"100.HSI": "hkHSI", "100.HSCEI": "hkHSCEI", "100.N225": "nikkei225"}.get(secid)
        return _fetch_sina_kline(symbol, _SINA_SCALES[klt], limit) if symbol else []
    digits = secid[2:]
    if klt in _PERIODS:
        bars = _fetch_tencent_kline(exchange + digits, _PERIODS[klt], limit)
        if bars:
            return bars
    bars = _fetch_sina_kline(exchange + digits, _SINA_SCALES[klt], limit)
    if bars:
        return bars

    # The akshare fallback accepts only A-share stock codes, not exchange-qualified indices.
    period = {"101": "daily", "102": "weekly", "103": "monthly"}.get(klt)
    is_equity = (exchange == "sh" and digits.startswith("6")) or (
        exchange == "sz" and digits.startswith(("00", "30")))
    if not period or not is_equity:
        return []
    try:
        df = ak.stock_zh_a_hist(symbol=digits, period=period, adjust="qfq")
        return [_bar(row["日期"], row["开盘"], row["收盘"], row["最高"], row["最低"],
                     row["成交量"], row["成交额"], "东方财富（AKShare）") for _, row in df.tail(limit).iterrows()]
    except Exception:
        return []


def get_intraday(code: str, date: str = "", klt: str = "5", market: str = "sz") -> list[dict]:
    """Only return real intraday bars. A specific historical date must match exactly."""
    if klt not in ("1", "5", "15", "30", "60", "120"):
        return []
    if klt == "1":
        # 分时线只需要成交价和成交量，缺失开盘价的点仍可用于查看历史成交。
        secid, _ = _security(code, market)
        if not secid:
            return []
        try:
            rows = _minute_rows(secid)
        except (requests.RequestsError, ValueError, TypeError, AttributeError):
            return []
        bars = []
        for row in rows:
            if len(row) < 6:
                continue
            price, volume = _number(row[2]), _number(row[5])
            if price is not None and price > 0 and volume is not None and volume >= 0:
                bars.append({"date": row[0], "close": price, "volume": volume,
                             "avg_price": _number(row[7]) if len(row) >= 8 else None, "source": "东方财富"})
    else:
        bars = get_kline_data(code, market, 5000, klt)
    if not bars:
        return []
    target = date or bars[-1]["date"][:10]
    fallback = not date and target != str(pd.Timestamp.now(tz="Asia/Shanghai").date())
    result = []
    for bar in bars:
        if not bar["date"].startswith(target + " "):
            continue
        item = {"time": bar["date"], "price": bar["close"], "volume": bar["volume"],
                "avg_price": bar.get("avg_price"), "source": bar.get("source")}
        if fallback:
            item["fallback_date"] = target
        result.append(item)
    return result


@memo_ttl(10)
def get_market_indices() -> list[dict]:
    quotes = get_batch_quotes(list(_CN_INDICES))
    return [{**q, "code": secid[2:]} for secid, q in quotes.items()]

# ── News ──────────────────────────────────────────────
def _news_text(value, limit: int) -> str:
    return " ".join(re.sub(r"<[^>]*>", "", unescape(str(value or ""))).split())[:limit]


def _article(title, url, intro, source, published) -> dict | None:
    title = _news_text(title, 250)
    try:
        parts = urlsplit(url)
    except ValueError:
        return None
    if not title or parts.scheme not in ("https", "http") or not parts.hostname:
        return None
    return {"title": title, "url": url, "intro": _news_text(intro, 600),
            "source": _news_text(source, 80), "published_at": _quote_time(published)}


@memo_ttl(120)
def get_stock_news(code: str, market: str) -> list[dict]:
    # 用公开行情中的名称检索，避免同码指数、账号自定义名称混入查询。
    name = (get_realtime_quote(code, market) or {}).get("name")
    if not name:
        raise RuntimeError("暂时无法核对股票名称")
    query = {
        "keyword": name, "type": ["cmsArticleWebOld"], "client": "web",
        "clientType": "web", "clientVersion": "curr",
        "param": {"cmsArticleWebOld": {"searchScope": "default", "sort": "time",
                                       "pageIndex": 1, "pageSize": 12, "preTag": "", "postTag": ""}},
    }
    try:
        response = requests.get("https://search-api-web.eastmoney.com/search/jsonp",
                                params={"cb": "news", "param": json.dumps(query, ensure_ascii=False)},
                                headers={"Referer": "https://so.eastmoney.com/"}, timeout=6)
        response.raise_for_status()
        payload = response.text.strip().removeprefix("news(").removesuffix(";").removesuffix(")")
        rows = json.loads(payload)["result"]["cmsArticleWebOld"]
        items = []
        for row in rows:
            article_id = str(row.get("code", ""))
            if not article_id.isdigit():
                continue
            item = _article(row.get("title"), f"https://finance.eastmoney.com/a/{article_id}.html",
                            row.get("content"), row.get("mediaName") or "东方财富", row.get("date"))
            if item and (name in item["title"] or name in item["intro"]):
                items.append(item)
        return sorted(items, key=lambda i: i["published_at"] or "", reverse=True)
    except (requests.RequestsError, ValueError, KeyError, TypeError, AttributeError) as exc:
        raise RuntimeError("个股新闻源暂时不可用") from exc


@memo_ttl(30)
def get_news(page: int = 1, limit: int = 20) -> dict:
    try:
        response = requests.get("https://feed.mix.sina.com.cn/api/roll/get",
                                params={"pageid": 153, "lid": 2509, "num": limit, "page": page},
                                headers={"Referer": "https://finance.sina.com.cn"}, timeout=8)
        response.raise_for_status()
        result = response.json()["result"]
        rows = result["data"]
        items = []
        for row in rows:
            item = _article(row.get("title"), str(row.get("url") or "").strip(), row.get("intro"),
                            row.get("source") or "新浪财经", row.get("ctime"))
            if item:
                items.append({**item, "ctime": row.get("ctime")})
        total = int(result.get("total") or 0)
        return {"news": items, "total": total, "has_more": bool(rows) and (
            page * limit < total if total else len(rows) == limit)}
    except (requests.RequestsError, ValueError, KeyError, TypeError, AttributeError) as exc:
        raise RuntimeError("市场资讯源暂时不可用") from exc


# ── Global Indices ─────────────────────────────────────
@memo_ttl(30)
def get_global_indices() -> list[dict]:
    groups = [
        ("中国", _CN_INDICES),
        ("港股", ("100.HSI", "100.HSCEI")),
        ("美股", ("100.DJIA", "100.NDX", "100.SPX")),
        ("日本", ("100.N225",)),
        ("韩国", ("100.KS11",)),
        ("欧洲", ("100.FTSE", "100.GDAXI")),
        ("台湾", ("100.TWII",)),
    ]
    quotes = get_batch_quotes([secid for _, codes in groups for secid in codes])
    results = []
    for country, codes in groups:
        items = [quotes[secid] for secid in codes if secid in quotes]
        if items:
            results.append({"country": country, "indices": items})
    return results
