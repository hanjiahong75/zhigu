import json
import unittest

from app.services.research_trace import citations_supported, period_step, quote_step, tool_step


class ResearchTraceTests(unittest.TestCase):
    def test_citations_require_a_single_matching_usable_call(self):
        calls = [{"tool": "get_stock_quote", "ref": "get_stock_quote#" + str(i), "state": "ok"}
                 for i in (1, 2)]
        self.assertTrue(citations_supported("[来源: get_stock_quote#1，get_stock_quote#2]", calls))
        self.assertTrue(citations_supported("[来源: get_stock_quote]", calls[:1]))
        for token in ("get_stock_quote", "get_stock_quote#3", "get_kline_data#1"):
            self.assertFalse(citations_supported(f"[来源: {token}]", calls))
        for state in ("error", "conflict", "empty"):
            calls[1]["state"] = state
            self.assertFalse(citations_supported("[来源: get_stock_quote#2]", calls))

    def test_daily_close_state_is_not_inferred_from_price(self):
        period = {"last_date": "2025-06-20", "latest_close": 10.8, "source": "东方财富"}
        self.assertEqual(period_step("日线", {})["state"], "empty")
        self.assertEqual(period_step("日线", period)["state"], "unchecked")
        for verdict, state in [("冲突", "conflict"), ("轻微偏差", "warning"), ("一致", "ok")]:
            period["data_quality"] = {"checked": True, "verdict": verdict, "max_deviation_pct": 1}
            step = tool_step("get_kline_data", {"code": "000000", "klt": "102"}, json.dumps(period))
            self.assertEqual(step["state"], state)
            self.assertIn("周线", step["label"])
            self.assertIn("10.8", step["detail"])
            self.assertIn(verdict, step["detail"])
        period["data_quality"]["checked"] = False
        self.assertEqual(period_step("日线", period)["state"], "unchecked")

    def test_quote_retains_source_and_timestamp_only_when_available(self):
        stamp = "2025-06-20T07:00:00+00:00"
        result = quote_step({"price": 10.8, "source": "东方财富", "as_of": stamp})
        self.assertIn(stamp, result["detail"])
        self.assertIn("东方财富", result["detail"])
        self.assertEqual(quote_step(None)["state"], "empty")
        self.assertEqual(quote_step({"price": 10, "source": "新浪财经 · 昨收价"})["state"], "warning")

    def test_private_payloads_and_untrusted_strings_never_appear(self):
        for name, data in [
            ("get_portfolio", {"has_portfolio": True, "items": [{"value": 123456, "name": "隐私"}]}),
            ("get_watchlist", {"stocks": [{"name": "隐私"}]}),
            ("retrieve_stock_memories", {"found": True, "context": "隐私"}),
            ("get_stock_quote", {"price": 10, "as_of": "隐私", "source": "隐私"}),
            ("get_financial_data", {"error": "隐私"}),
        ]:
            step = tool_step(name, {"query": "隐私", "code": "隐私"}, json.dumps(data))
            self.assertEqual(set(step), {"label", "state", "detail"})
            self.assertNotIn("隐私", str(step))
            self.assertNotIn("123456", str(step))

    def test_signal_uses_strongest_available_score_without_free_text(self):
        data = {"score": 0.03, "components": [{"name": "均线", "score": 0.3},
                {"name": "RSI", "score": -0.8, "detail": "隐私"}]}
        step = tool_step("get_strategy_signal", {}, json.dumps(data))
        self.assertIn("RSI 得分 -0.8", step["detail"])
        self.assertNotIn("隐私", step["detail"])

    def test_missing_malformed_and_failed_tools_are_distinct(self):
        for raw, expected in [('{"found":false}', "empty"), ('{"error":"失败"}', "error"),
                              ("{", "error"), ("null", "error"), ('{"price":NaN}', "empty")]:
            self.assertEqual(tool_step("get_stock_quote", {}, raw)["state"], expected)
