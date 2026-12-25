"""Stock data service using akshare + direct eastmoney API."""
import akshare as ak
from curl_cffi import requests
import pandas as pd
import re
from typing import Optional
from ..config import QUOTE_POLL_CHUNK_SIZE, KLINE_TOLERANCE_PCT
from .cache_utils import memo_ttl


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


def _security(code: str, market: str) -> tuple[str, str]:
    """Resolve EastMoney secid and market together. 000001 exists on both exchanges."""
    if code in _GLOBAL_INDEX_SYMBOLS:
        return code, _GLOBAL_INDEX_SYMBOLS[code][0]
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
    if None in numbers or numbers[1] <= 0:
        raise ValueError("无效 K 线数据")
    return {
        "date": str(date), "open": numbers[0], "close": numbers[1],
        "high": numbers[2], "low": numbers[3], "volume": numbers[4],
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


def _fetch_em_latest(code: str, market: str, klt: str, limit: int = 5) -> list[dict]:
    """Direct EastMoney feed only, so the cross-source check never compares Sina to itself."""
    secid, _ = _security(code, market)
    if not secid:
        return []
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
    bars = []
    for line in (data.get("trends" if klt == "1" else "klines") or [])[-limit:]:
        values = line.split(",")
        if len(values) < 7:
            continue
        bar = _bar(*values[:7], "东方财富")
        if klt == "1" and len(values) >= 8:
            bar["avg_price"] = _number(values[7])
        bars.append(bar)
    return bars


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

    if not primary:
        return {"checked": False, "verdict": "未校验", "reason": "主源(东财)不可用，无法交叉验证"}
    if not secondary:
        return {"checked": False, "verdict": "未校验", "reason": "次源(新浪)不可用",
                "sources": [{"name": "eastmoney", "last_date": primary[-1]["date"],
                             "close": primary[-1]["close"]}]}

    last_p = primary[-1]
    sec = secondary[-1]
    if sec["date"] != last_p["date"]:
        return {"checked": False, "verdict": "未校验", "reason": "两源最新交易日不一致",
                "sources": [
                    {"name": "eastmoney", "last_date": last_p["date"], "close": last_p["close"]},
                    {"name": "sina", "last_date": secondary[-1]["date"], "close": secondary[-1]["close"]},
                ]}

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
        "preferred": "eastmoney" if verdict != "冲突" else "majority",
        "sources": [
            {"name": "eastmoney", "last_date": last_p["date"], "close": last_p["close"]},
            {"name": "sina", "last_date": sec["date"], "close": sec["close"]},
        ],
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
@memo_ttl(300)
def get_stock_news(code: str, market: str) -> list[dict]:
    # 用对应的公司名检索，避免六位代码命中其他交易所的同码标的。
    quote = get_realtime_quote(code, market)
    name = (quote or {}).get("name")
    if not name:
        return []
    try:
        frame = ak.stock_news_em(symbol=name)
    except Exception as exc:
        raise RuntimeError("个股新闻源暂时不可用") from exc
    if frame is None or frame.empty:
        return []
    items = []
    for row in frame.fillna("").to_dict("records"):
        title = str(row.get("新闻标题", "")).strip()
        url = str(row.get("新闻链接", ""))
        if not title or not url.startswith(("https://", "http://")):
            continue
        if name not in title and name not in str(row.get("新闻内容", "")):
            continue
        items.append({"title": title, "url": url, "source": row.get("文章来源") or "东方财富",
                      "published_at": _quote_time(str(row.get("发布时间", "")))})
    return sorted(items, key=lambda i: i["published_at"] or "", reverse=True)


@memo_ttl(120)
def get_news(page: int = 1, limit: int = 20) -> dict:
    import time as _t
    url = f"https://feed.mix.sina.com.cn/api/roll/get?pageid=153&lid=2509&k=&num={limit}&page={page}&_={int(_t.time())}"
    try:
        r = requests.get(url, headers={"Referer":"https://finance.sina.com.cn"}, timeout=15)
        data = r.json()
        items = []
        for it in data.get("result",{}).get("data",[]):
            items.append({"title":it.get("title",""),"url":it.get("url",""),"intro":it.get("intro",""),
                          "ctime":it.get("ctime",""),"source":it.get("source","新浪财经")})
        return {"news":items, "total":data.get("result",{}).get("total",0)}
    except Exception as e:
        print(f"get_news err: {e}")
        return {"news":[], "total":0}

# ── Fund Search ────────────────────────────────────────
_fund_cache: dict = {}
_fund_cache_ts: float = 0

@memo_ttl(300)
def search_funds(keyword: str) -> list[dict]:
    global _fund_cache, _fund_cache_ts
    import time as _t
    kw = keyword.strip().lower()
    now = _t.time()
    if not _fund_cache or (now - _fund_cache_ts) > 3600:
        try:
            df = ak.fund_name_em()
            _fund_cache = {row["基金代码"]: {"code":row["基金代码"],"name":row["基金简称"],
                "pinyin":row["拼音全称"],"pinyin_short":row["拼音缩写"],"fund_type":row["基金类型"]}
                for _,row in df.iterrows()}
            _fund_cache_ts = now
        except Exception as e:
            print(f"search_funds err: {e}"); return []
    results = []
    for cd, info in _fund_cache.items():
        if kw in info["code"] or kw in info["name"].lower() or kw in info["pinyin"].lower() or kw in info["pinyin_short"].lower():
            results.append(info)
    results.sort(key=lambda x: (x["code"]!=keyword, x["code"]))
    return results[:30]

# ── Fund NAV ───────────────────────────────────────────
@memo_ttl(300)
def get_fund_nav(code: str) -> dict:
    try:
        df = ak.fund_open_fund_info_em(symbol=code, indicator="单位净值走势")
        if df is None or df.empty: return {"error":"基金未找到"}
        try:
            idf = ak.fund_individual_basic_info_xq(symbol=code)
            info = dict(zip(idf["item"], idf["value"]))
        except Exception:
            info = {}
        df.columns = ["date","nav","daily_return"]
        df["date"] = pd.to_datetime(df["date"]).dt.strftime("%Y-%m-%d")
        df["nav"] = pd.to_numeric(df["nav"], errors="coerce")
        df["daily_return"] = pd.to_numeric(df["daily_return"], errors="coerce")
        df = df.dropna(subset=["nav"]).sort_values("date")
        if df.empty: return {"error":"无净值数据"}
        nl = df.to_dict(orient="records")
        lt = nl[-1]
        def cr(days):
            if len(nl)<2: return None
            si = max(0, len(nl)-1-days)
            sn, en = nl[si]["nav"], lt["nav"]
            if sn and sn>0: return round((en/sn-1)*100,2)
            return None
        periods = {"近1月":cr(22),"近3月":cr(66),"近6月":cr(132),"近1年":cr(252),"近2年":cr(504),"近5年":cr(1260)}
        if len(nl)>1 and nl[0]["nav"] and nl[0]["nav"]>0:
            periods["成立以来"] = round((lt["nav"]/nl[0]["nav"]-1)*100,2)
        return {"code":code,"name":info.get("基金名称",""),"fund_type":info.get("基金类型",""),
                "company":info.get("基金公司",""),"setup_date":info.get("成立时间",""),
                "manager":info.get("基金经理",""),"nav":lt["nav"],"daily_return":lt.get("daily_return"),
                "nav_date":lt["date"],"period_returns":periods,"nav_history":nl}
    except Exception as e:
        print(f"get_fund_nav err {code}: {e}")
        return {"error":str(e)}

# ── Fund Recommendations ───────────────────────────────
import concurrent.futures as _cf
import threading as _threading

_fund_rank_cache: dict = {}
_fund_rank_lock = _threading.Lock()


def _fund_rank(sym: str):
    """Fetch & memoize the akshare fund rank DataFrame for a symbol (2 min)."""
    import time as _t
    now = _t.time()
    with _fund_rank_lock:
        hit = _fund_rank_cache.get(sym)
        if hit and (now - hit[0]) < 120:
            return hit[1]
    df = ak.fund_open_fund_rank_em(symbol=sym)
    with _fund_rank_lock:
        _fund_rank_cache[sym] = (now, df)
    return df


def _fund_card(r) -> dict:
    """Map one fund-rank DataFrame row to a recommendation payload entry.

    Single source of truth for every picker below so the field lists cannot drift.
    Each numeric field is NaN-guarded: a bare NaN would be serialised as the invalid
    JSON literal ``NaN`` and make the browser's JSON.parse throw for the whole page.
    """
    def num(col):
        v = r.get(col)
        return float(v) if pd.notna(v) else None

    fee = r.get("手续费")
    return {
        "code": str(r["基金代码"]),
        "name": str(r["基金简称"]),
        "nav": num("单位净值"),
        "daily_return": num("日增长率"),
        "return_1m": num("近1月"),
        "return_3m": num("近3月"),
        "return_6m": num("近6月"),
        "return_ytd": num("今年来"),
        "return_1y": num("近1年"),
        "fee": str(fee).strip() if pd.notna(fee) else None,
    }


@memo_ttl(300)
def get_fund_recommendations() -> dict:
    import time as _t, random as _rd
    now = _t.time()

    def pick(sym, cnt=8, sc="近1年"):
        try:
            df = _fund_rank(sym)
            df = df.dropna(subset=[sc]).sort_values(sc, ascending=False)
            pool = df.head(30)
            sel = pool.sample(n=min(cnt, len(pool)), random_state=int(now) % 10000)
            return [_fund_card(r) for _, r in sel.iterrows()]
        except Exception as e:
            print(f"pick({sym}) err: {e}"); return []

    def gold_oil(cnt=8):
        try:
            df = _fund_rank("全部")  # reuse the cached "全部" table
            m = df["基金简称"].str.contains("黄金|石油", na=False, case=False)
            go = df[m].dropna(subset=["近1年"]).sort_values("近1年", ascending=False)
            pool = go.head(min(30, len(go)))
            sel = pool.sample(n=min(cnt, len(pool)), random_state=int(now) % 10000 + 1)
            return [_fund_card(r) for _, r in sel.iterrows()]
        except Exception as e:
            print(f"gold_oil err: {e}"); return []

    with _cf.ThreadPoolExecutor(max_workers=4) as ex:
        f_hot = ex.submit(pick, "全部", 8, "近1年")
        f_bond = ex.submit(pick, "债券型", 8, "近1年")
        f_index = ex.submit(pick, "指数型", 8, "近1年")
        f_qdii = ex.submit(pick, "QDII", 8, "近1年")
        f_comm = ex.submit(gold_oil, 8)
        res = {
            "hot": f_hot.result(),
            "bond": f_bond.result(),
            "index": f_index.result(),
            "qdii": f_qdii.result(),
            "commodity": f_comm.result(),
        }
    return res

# ── Fund Holdings ──────────────────────────────────────
@memo_ttl(300)
def get_fund_holdings(code: str) -> dict:
    try:
        sdf = ak.fund_portfolio_hold_em(symbol=code)
        if sdf is None or sdf.empty:
            return {"stocks":[],"industries":[],"quarter":""}
        lq = sdf["季度"].iloc[0]
        ls = sdf[sdf["季度"]==lq].head(10)
        stocks = [{"code":str(r["股票代码"]),"name":str(r["股票名称"]),"pct":float(r["占净值比例"])} for _,r in ls.iterrows()]
        try:
            idf = ak.fund_portfolio_industry_allocation_em(symbol=code)
            li = idf["截止时间"].iloc[0] if not idf.empty else ""
            lid = idf[idf["截止时间"]==li].head(10)
            industries = [{"name":str(r["行业类别"]),"pct":float(r["占净值比例"])} for _,r in lid.iterrows()]
        except Exception:
            industries = []
        return {"quarter":lq,"stocks":stocks,"industries":industries}
    except Exception as e:
        print(f"get_fund_holdings err {code}: {e}")
        return {"stocks":[],"industries":[],"quarter":""}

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
