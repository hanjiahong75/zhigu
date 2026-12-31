"""Offline checks for market-qualified symbols, prices and bar dates."""
import json
import unittest
from unittest.mock import Mock, patch

from app.services import stock_data as stocks


def response(data):
    result = Mock()
    result.json.return_value = {"data": data}
    return result


def quote(exchange, name, price):
    return {"f13": exchange, "f12": "000001", "f14": name, "f2": price, "f3": 1, "f4": 0.1,
            "f8": 2.3, "f15": "-", "f16": float("nan"), "f124": 1717200000}


class SearchTests(unittest.TestCase):
    @patch.object(stocks, "_suggest_a_shares")
    def test_exchange_qualified_search(self, suggest):
        suggest.return_value = [{"code": "000001", "name": "上证指数", "market": "sh"},
                                {"code": "000001", "name": "平安银行", "market": "sz"}]
        self.assertEqual(len(stocks.search_stocks("000001")), 2)
        self.assertEqual(stocks.search_stocks("SH000001")[0]["name"], "上证指数")
        self.assertEqual(stocks.search_stocks("000001.SZ")[0]["name"], "平安银行")
        suggest.assert_called_with("000001")

    @patch.object(stocks, "_a_share_directory")
    @patch.object(stocks, "_suggest_a_shares", return_value=[])
    def test_empty_suggestion_does_not_download_directory(self, suggest, directory):
        self.assertEqual(stocks.search_stocks("GZMT"), [])
        suggest.assert_called_once_with("gzmt")
        directory.assert_not_called()

    @patch.object(stocks, "get_realtime_quote", return_value={"name": "平安银行"})
    @patch.object(stocks.requests, "get")
    def test_news_filters_unrelated_symbols_and_invalid_urls(self, feed, quote_api):
        rows = [{"title": title, "code": code, "date": "2025-01-02 10:30:00", "content": "<em>公告摘要</em>"}
                for title, code in [("平安银行年报", "12345"), ("上证指数", "12346"), ("平安银行", "invalid")]]
        feed.return_value.text = "news(" + json.dumps({"result": {"cmsArticleWebOld": rows}}) + ")"
        news = stocks.get_stock_news.__wrapped__("000001", "sz")
        self.assertEqual(json.loads(feed.call_args.kwargs["params"]["param"])["keyword"], "平安银行")
        self.assertEqual([n["title"] for n in news], ["平安银行年报"])
        self.assertEqual(news[0]["published_at"], "2025-01-02T02:30:00+00:00")
        self.assertEqual(news[0]["intro"], "公告摘要")
        self.assertEqual(news[0]["url"], "https://finance.eastmoney.com/a/12345.html")

    @patch.object(stocks.requests, "get")
    def test_news_paging_uses_source_size_and_distinguishes_failures(self, feed):
        rows = [{"title": title, "url": url, "ctime": "1717200000"} for title, url in
                [("市场动态", "https://example.com/story"), ("无效", "javascript:alert(1)")]]
        feed.return_value.json.return_value = {"result": {"total": "3", "data": rows}}
        page = stocks.get_news.__wrapped__(1, 2)
        self.assertTrue(page["has_more"])
        self.assertEqual(len(page["news"]), 1)
        self.assertIn("+00:00", page["news"][0]["published_at"])
        feed.return_value.json.return_value = {"result": {"data": []}}
        self.assertFalse(stocks.get_news.__wrapped__(2, 2)["has_more"])
        feed.return_value.json.return_value = {"error": "missing"}
        with self.assertRaises(RuntimeError):
            stocks.get_news.__wrapped__(1, 2)


class QuoteTests(unittest.TestCase):
    @patch.object(stocks.requests, "get")
    def test_foreign_quotes_and_bars_use_the_exchange_returned_by_the_feed(self, get):
        from app.services import global_data

        def feed(url, *, params, **kwargs):
            if "secids" in params:
                quotes = [{**quote(116, "港股样本", 15), "f12": "00700"},
                          {**quote(106, "美股样本", 30), "f12": "DEMO"}]
                return response({"diff": quotes})
            market, code = params["secid"].split(".")
            return response({"market": int(market), "code": code,
                             "klines": ["2025-01-03,10,11,12,9,100,10000"]})

        get.side_effect = feed
        with patch.object(global_data, "_akshare_quote", return_value=None), \
             patch.object(global_data, "_get_tv_analysis", return_value=None):
            for market, code, price, secid in (("hk", "00700", 15, "116.00700"), ("us", "DEMO", 30, "106.DEMO")):
                result = global_data.get_global_quote(code, market)
                self.assertEqual((result["market"], result["price"]), (market, price))
                bars = global_data.get_global_kline(code, market, 30, "102")
                self.assertEqual(bars[-1]["close"], 11)
                params = get.call_args.kwargs["params"]
                self.assertEqual((params["secid"], params["klt"]), (secid, "102"))

    @patch.object(stocks.requests, "get")
    def test_same_digits_different_market_in_batch(self, get):
        get.return_value = response({"diff": [quote(0, "平安银行", 10.1), quote(1, "上证指数", 3010.1)]})
        keys = ["sh:000001", "sz:000001", "1.000001", "000001"]
        quotes = stocks.get_batch_quotes(keys)
        self.assertEqual(get.call_args.kwargs["params"]["secids"], "1.000001,0.000001")
        self.assertEqual(quotes["sh:000001"]["price"], 3010.1)
        self.assertEqual(quotes["sz:000001"]["name"], "平安银行")
        self.assertEqual(quotes["000001"]["market"], "sz")
        self.assertEqual(quotes["1.000001"]["code"], "1.000001")
        self.assertEqual(quotes["1.000001"]["market"], "sh")
        self.assertEqual(quotes["1.000001"]["as_of"], "2024-06-01T00:00:00+00:00")
        self.assertEqual(quotes["1.000001"]["turnover"], 2.3)
        self.assertIsNone(quotes["1.000001"]["high"])
        self.assertIsNone(quotes["1.000001"]["low"])
        json.dumps(quotes, allow_nan=False)

    @patch.object(stocks.requests, "get")
    def test_missing_exchange_falls_back_to_full_sina_quote(self, get):
        fields = ["上证指数", "3100", "3090", "3110", "3120", "3080", "0", "0", "50", "2000"]
        fields += ["0"] * 20 + ["2024-06-01", "08:00:00"]
        sina = Mock(content=('var hq_str_sh000001="' + ",".join(fields) + '";').encode("gb18030"))
        get.side_effect = [response({"diff": [quote(0, "平安银行", 10)]}), sina]
        q = stocks.get_realtime_quote.__wrapped__("000001", "sh")
        self.assertTrue(get.call_args.args[0].endswith("list=sh000001"))
        self.assertEqual((q["name"], q["source"], q["open"]), ("上证指数", "新浪财经", 3100))
        self.assertEqual(q["as_of"], "2024-06-01T00:00:00+00:00")
        self.assertIsNone(q["turnover"])

    @patch.object(stocks.requests, "get")
    def test_pre_open_valuation_never_enters_live_quotes(self, get):
        row = 'var hq_str_sh510300="沪深300ETF,0,4.20,0,0,0";'
        sina = Mock(content=row.encode("gb18030"))
        get.side_effect = [response(None), sina, response(None), sina]
        key = "sh:510300"
        self.assertEqual(stocks.get_batch_quotes([key]), {})
        q = stocks.get_batch_quotes([key], allow_pre_close=True)[key]
        self.assertEqual(q["price"], 4.2)
        self.assertIn("昨收", q["source"])
        self.assertIsNone(q["change_pct"])
        self.assertIsNone(q["as_of"])

    @patch.object(stocks.requests, "get")
    def test_hong_kong_index_price_is_not_open(self, get):
        row = 'var hq_str_rt_hkHSI="HSI,恒生指数,18000,17980,18300,17800,18100,120,0.67";'
        get.side_effect = [response(None), Mock(content=row.encode("gb18030"))]
        q = stocks.get_realtime_quote.__wrapped__("100.HSI", "hk")
        self.assertEqual((q["price"], q["open"]), (18100, 18000))

    @patch.object(stocks, "_sina_quote", return_value=None)
    @patch.object(stocks.requests, "get")
    def test_overviews_use_decimal_prices_and_keep_qualified_index_codes(self, get, _sina):
        get.return_value = response({"diff": [quote(1, "上证指数", 3200)]})
        cn = stocks.get_market_indices.__wrapped__()[0]
        self.assertEqual((cn["code"], cn["market"], cn["price"]), ("000001", "sh", 3200))
        item = stocks.get_global_indices.__wrapped__()[0]["indices"][0]
        self.assertEqual((item["code"], item["market"]), ("1.000001", "sh"))


class BarTests(unittest.TestCase):
    @patch.object(stocks, "get_kline_data", return_value=[])
    @patch("akshare.stock_hk_hist", return_value=None)
    def test_foreign_fallback_preserves_period_or_returns_empty(self, history, _primary):
        from app.services.global_data import get_global_kline

        self.assertEqual(get_global_kline("00700", "hk", 30, "102"), [])
        self.assertEqual(get_global_kline("00700", "hk", 30, "106"), [])
        history.assert_called_once_with(symbol="00700", period="weekly", adjust="qfq")

    @patch.object(stocks, "_fetch_em_latest", return_value=[])
    @patch.object(stocks.requests, "get")
    def test_qualified_tencent_fallback_and_period(self, get, primary):
        get.return_value = response({"sz000001": {"qfqweek": [
            ["2024-12-27", "-2", "-1", "-1", "-3", "20"],
            ["2025-01-03", "10", "11", "12", "9", "20"],
        ]}})
        bars = stocks.get_kline_data.__wrapped__("000001", "sz", 5, "102")
        self.assertEqual(get.call_args.kwargs["params"]["param"], "sz000001,week,,,5,qfq")
        self.assertEqual(len(bars), 1)
        self.assertEqual(bars[0]["close"], 11)
        self.assertIsNone(bars[0]["amount"])
        self.assertEqual(stocks._fetch_tencent_kline("sh000001", "week", 5), [])

    @patch.object(stocks.requests, "get")
    def test_exchange_preserved_in_kline_and_independent_sources(self, get):
        for code in ("000001", "000300", "000688"):
            for exchange, prefix in (("sh", "1"), ("sz", "0")):
                with self.subTest(code=code, market=exchange):
                    secid = prefix + "." + code
                    get.return_value = response({"klines": ["2025-01-02,8,10,11,7,100,95000"]})
                    bars = stocks.get_kline_data.__wrapped__(code, exchange, 5, "101")
                    self.assertEqual(get.call_args.kwargs["params"]["secid"], secid)
                    self.assertEqual(bars[0]["amount"], 95000)
                    with patch.object(stocks, "_fetch_sina_kline", return_value=bars) as sina:
                        result = stocks.verify_kline_consistency.__wrapped__(secid, "sz")
                        self.assertEqual(get.call_args.kwargs["params"]["secid"], secid)
                        sina.assert_called_once_with(exchange + code, "240", 5)
                        self.assertTrue(result["checked"])

    @patch.object(stocks.ak, "stock_zh_a_hist")
    @patch.object(stocks, "_fetch_sina_kline", return_value=[])
    @patch.object(stocks.requests, "get")
    def test_no_equity_or_daily_fallback_for_an_index_or_wrong_period(self, get, sina, ak):
        get.return_value = response({"market": 0, "code": "000001", "klines": ["2025-01-02,8,10,11,7,100,95000"]})
        self.assertEqual(stocks.get_kline_data.__wrapped__("000001", "sh", 30, "101"), [])
        sina.assert_called_once_with("sh000001", "240", 30)
        get.return_value = response(None)
        self.assertEqual(stocks.get_kline_data.__wrapped__("600519", "sh", 30, "104"), [])
        sina.assert_called_once()
        ak.assert_not_called()

    @patch.object(stocks, "get_kline_data")
    def test_intraday_never_substitutes_another_session_or_fabricates_prices(self, get):
        get.return_value = [{"date": "2025-01-02 10:00", "close": 12, "volume": 10}]
        self.assertEqual(stocks.get_intraday("000001", "2025-01-03", "5", "sh"), [])
        get.assert_called_once_with("000001", "sh", 5000, "5")
        self.assertEqual(stocks.get_intraday("000001", "2025-01-02")[0]["price"], 12)
        get.return_value = []
        self.assertEqual(stocks.get_intraday("000001", "2025-01-03"), [])

    @patch.object(stocks.requests, "get")
    def test_one_minute_feed(self, get):
        get.return_value = response({"trends": ["2025-01-02 10:00,8,10,11,7,100,95000,9.5"]})
        bar = stocks.get_kline_data.__wrapped__("0.000001", "sh", 30, "1")[0]
        self.assertEqual(get.call_args.kwargs["params"]["secid"], "0.000001")
        self.assertEqual((bar["close"], bar["avg_price"]), (10, 9.5))

    @patch.object(stocks.requests, "get")
    def test_missing_minute_open_is_usable_for_price_line_only(self, get):
        get.return_value = response({"trends": [
            "2025-01-02 15:00,0,10,11,9,100,95000,9.5",
            "2025-01-03 09:30,10,10,10,10,20,20000,10",
        ]})
        bars = stocks.get_kline_data.__wrapped__("600519", "sh", 500, "1")
        self.assertEqual([b["date"] for b in bars], ["2025-01-03 09:30"])
        line = stocks.get_intraday("600519", "2025-01-02", "1", "sh")
        self.assertEqual([(p["price"], p["avg_price"]) for p in line], [(10, 9.5)])

    @patch.object(stocks.requests, "get")
    def test_nonpositive_adjusted_history_keeps_only_valid_recent_bars(self, get):
        get.return_value = response({"klines": [
            "2014-12-31,9,10,11,8,200,190000",
            "2015-12-31,-3,-2,-1,-4,200,190000",
            "2016-12-30,2,10,11,-1,200,190000",
            "2017-12-29,10,11,12,9,200,190000",
            "2018-12-28,11,12,13,10,200,190000",
        ]})
        for klt in ("104", "106"):
            bars = stocks.get_kline_data.__wrapped__("600519", "sh", 500, klt)
            self.assertEqual([b["date"] for b in bars], ["2017-12-29", "2018-12-28"])
            self.assertEqual(get.call_args.kwargs["params"]["klt"], klt)
        get.return_value = response({"klines": [
            "2018-12-28,11,12,13,10,200,190000", "2019-12-31,11,15,13,10,200,190000",
        ]})
        self.assertEqual(stocks.get_kline_data.__wrapped__("600519", "sh", 500, "106"), [])

    @patch.object(stocks.requests, "get")
    def test_minute_fallback_uses_minutes_and_converts_shares_to_lots(self, get):
        sina = Mock()
        sina.json.return_value = [{"day": "2025-01-02 10:00:00", "open": 8, "close": 10,
                                   "high": 11, "low": 7, "volume": 12000}]
        get.side_effect = [response(None), sina]
        bar = stocks.get_kline_data.__wrapped__("000001", "sz", 30, "5")[0]
        self.assertEqual(get.call_args.kwargs["params"]["scale"], "5")
        self.assertEqual((bar["volume"], bar["source"]), (120, "新浪财经"))
        self.assertIsNone(bar["amount"])

    def test_stale_primary_is_not_compared_with_an_older_secondary_bar(self):
        old = {"date": "2025-01-02", "close": 10}
        new = {"date": "2025-01-03", "close": 11}
        with patch.object(stocks, "_fetch_em_latest", return_value=[old]), \
             patch.object(stocks, "_fetch_sina_kline", return_value=[old, new]):
            result = stocks.verify_kline_consistency.__wrapped__("000001", "sh")
        self.assertFalse(result["checked"])
        self.assertIn("交易日", result["reason"])
