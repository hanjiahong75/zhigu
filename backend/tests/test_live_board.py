"""Unit tests for the live signal board and the L3 additions.

Covers the parts that are pure decision logic (so they run without network or an LLM):
  * the advice policy gate -- when the board stays quiet vs. speaks vs. escalates
  * trading-hours gating
  * cross-source K-line consistency, including every degradation path
  * self-check gating (it must not spend an LLM call it does not need)
"""

import datetime as dt
import json
import unittest
from unittest import mock

from app.config import (
    DEEP_ANALYSIS_SCORE_JUMP,
    KLINE_TOLERANCE_PCT,
    RATING_STABLE_SECONDS,
)
from app.services import chat_service, signal_monitor, stock_data
from app.services.watch_service import decide_action


class DecideActionTests(unittest.TestCase):
    NOW = 1_800_000_000.0

    def _decide(self, prev_rating, prev_rating_ts, prev_score, rating, score,
                price=10.0, prev_price=10.0):
        return decide_action(prev_rating, prev_rating_ts, prev_score,
                             {"rating": rating, "score": score},
                             price=price, prev_price=prev_price, now=self.NOW)

    def test_quiet_watch_is_left_alone(self):
        self.assertEqual(self._decide("观望", self.NOW - 9999, 0.10, "观望", 0.10),
                         ("none", ""))

    def test_rating_change_inside_stability_window_is_suppressed(self):
        """A rating sitting on a band boundary must not spam the board."""
        action, _ = self._decide("观望", self.NOW - 10, 0.10, "买入", 0.25)
        self.assertEqual(action, "none")

    def test_rating_change_after_stability_window_advises(self):
        action, trigger = self._decide("观望", self.NOW - RATING_STABLE_SECONDS - 1, 0.10, "买入", 0.25)
        self.assertEqual((action, trigger), ("advice", "rating_change"))

    def test_entering_strong_band_escalates_to_deep(self):
        action, trigger = self._decide("买入", self.NOW - 10, 0.25, "强烈买入", 0.60)
        self.assertEqual((action, trigger), ("deep", "strong_band"))

    def test_large_score_jump_escalates_to_deep(self):
        action, trigger = self._decide("观望", self.NOW - 9999, 0.0, "观望",
                                       DEEP_ANALYSIS_SCORE_JUMP + 0.01)
        self.assertEqual((action, trigger), ("deep", "score_jump"))

    def test_price_move_advises_without_rating_change(self):
        action, trigger = self._decide("观望", self.NOW - 9999, 0.10, "观望", 0.10,
                                       price=10.5, prev_price=10.0)
        self.assertEqual((action, trigger), ("advice", "price_move"))

    def test_small_price_move_does_not_advise(self):
        action, _ = self._decide("观望", self.NOW - 9999, 0.10, "观望", 0.10,
                                 price=10.05, prev_price=10.0)
        self.assertEqual(action, "none")

    def test_first_seen_watch_emits_once_then_settles(self):
        """A brand-new watch row emits one initial advice, then goes quiet.

        Emitting once is deliberate: the board should not sit empty for a freshly added
        stock. The guard that matters is that it does not repeat on every tick -- so the
        second call, with a rating now stored, must return none.
        """
        action, trigger = decide_action("", 0, 0, {"rating": "观望", "score": 0.0},
                                        price=10.0, prev_price=0, now=self.NOW)
        self.assertEqual((action, trigger), ("advice", "rating_change"))

        action2, _ = decide_action("观望", self.NOW, 0.0, {"rating": "观望", "score": 0.0},
                                   price=10.0, prev_price=10.0, now=self.NOW + 30)
        self.assertEqual(action2, "none")


class TradingHoursTests(unittest.TestCase):
    def test_sessions_are_in_beijing_even_on_a_utc_server(self):
        utc = dt.timezone.utc
        self.assertTrue(signal_monitor.is_trading_hours(dt.datetime(2026, 9, 28, 1, 30, tzinfo=utc)))
        self.assertFalse(signal_monitor.is_trading_hours(dt.datetime(2026, 9, 28, 10, 0, tzinfo=utc)))

    def test_weekend_is_closed(self):
        self.assertFalse(signal_monitor.is_trading_hours(dt.datetime(2026, 9, 26, 10, 30)))

    def test_session_boundaries(self):
        # 2026-09-28 is a Monday
        cases = [(9, 29, False), (9, 30, True), (11, 30, True), (11, 31, False),
                 (12, 0, False), (13, 0, True), (15, 0, True), (15, 1, False)]
        for h, m, expected in cases:
            with self.subTest(t=f"{h:02d}:{m:02d}"):
                self.assertEqual(
                    signal_monitor.is_trading_hours(dt.datetime(2026, 9, 28, h, m)), expected)


def _bar(date, close):
    return {"date": date, "open": close, "high": close, "low": close,
            "close": close, "volume": 1000}


class CrossSourceTests(unittest.TestCase):
    """verify_kline_consistency is memoized; call the raw function to bypass the cache."""

    @staticmethod
    def _verify(code="600519", market="sh", klt="101"):
        return stock_data.verify_kline_consistency.__wrapped__(code, market, klt)

    def test_non_daily_period_is_not_checked(self):
        r = self._verify(klt="5")
        self.assertFalse(r["checked"])
        self.assertEqual(r["verdict"], "未校验")

    def test_overseas_symbol_is_not_checked(self):
        r = self._verify(code="100.HSI", market="hk")
        self.assertFalse(r["checked"])

    def test_primary_unavailable_degrades(self):
        with mock.patch.object(stock_data, "_fetch_em_latest", return_value=[]):
            r = self._verify()
        self.assertFalse(r["checked"])
        self.assertIn("主源", r["reason"])

    def test_secondary_unavailable_degrades(self):
        with mock.patch.object(stock_data, "_fetch_em_latest", return_value=[_bar("2026-09-28", 100.0)]), \
             mock.patch.object(stock_data, "_fetch_sina_kline", return_value=[]):
            r = self._verify()
        self.assertFalse(r["checked"])
        self.assertIn("次源", r["reason"])

    def test_mismatched_trading_day_is_not_compared(self):
        with mock.patch.object(stock_data, "_fetch_em_latest", return_value=[_bar("2026-09-28", 100.0)]), \
             mock.patch.object(stock_data, "_fetch_sina_kline", return_value=[_bar("2026-09-25", 100.0)]):
            r = self._verify()
        self.assertFalse(r["checked"])
        self.assertIn("交易日", r["reason"])

    def test_agreement_is_reported(self):
        with mock.patch.object(stock_data, "_fetch_em_latest", return_value=[_bar("2026-09-28", 100.0)]), \
             mock.patch.object(stock_data, "_fetch_sina_kline", return_value=[_bar("2026-09-28", 100.0)]):
            r = self._verify()
        self.assertTrue(r["checked"])
        self.assertEqual(r["verdict"], "一致")

    def test_minor_deviation_band(self):
        drift = 100.0 * (KLINE_TOLERANCE_PCT * 2 / 100)   # 2x tolerance -> within 4x
        with mock.patch.object(stock_data, "_fetch_em_latest", return_value=[_bar("2026-09-28", 100.0)]), \
             mock.patch.object(stock_data, "_fetch_sina_kline", return_value=[_bar("2026-09-28", 100.0 + drift)]):
            r = self._verify()
        self.assertTrue(r["checked"])
        self.assertEqual(r["verdict"], "轻微偏差")

    def test_conflict_is_detected(self):
        with mock.patch.object(stock_data, "_fetch_em_latest", return_value=[_bar("2026-09-28", 100.0)]), \
             mock.patch.object(stock_data, "_fetch_sina_kline", return_value=[_bar("2026-09-28", 120.0)]):
            r = self._verify()
        self.assertTrue(r["checked"])
        self.assertEqual(r["verdict"], "冲突")
        self.assertAlmostEqual(r["max_deviation_pct"], 20.0, places=2)


@mock.patch.multiple(chat_service, DEEPSEEK_API_KEY="test", SELF_CHECK_ENABLED=True, SELF_CHECK_MIN_CHARS=120)
class SelfCheckGateTests(unittest.TestCase):
    """The critic costs an LLM call, so every skip path must be verified."""

    def test_no_tools_used_skips_without_calling_llm(self):
        with mock.patch.object(chat_service, "requests") as req:
            r = chat_service._self_check("很长的回答内容" * 40, "")
        self.assertFalse(r["checked"])
        req.post.assert_not_called()

    def test_short_draft_skips_without_calling_llm(self):
        with mock.patch.object(chat_service, "requests") as req:
            r = chat_service._self_check("短", "tool data")
        self.assertFalse(r["checked"])
        req.post.assert_not_called()

    def test_tool_digest_collects_tool_messages_only(self):
        messages = [
            {"role": "system", "content": "sys"},
            {"role": "tool", "content": "quote-json"},
            {"role": "user", "content": "用户提问"},
            {"role": "tool", "content": "kline-json"},
        ]
        digest = chat_service._tool_digest(messages)
        self.assertIn("quote-json", digest)
        self.assertIn("kline-json", digest)
        self.assertNotIn("用户提问", digest)

    def test_revise_verdict_is_parsed(self):
        payload = {"verdict": "revise",
                   "issues": [{"claim": "涨了5%", "problem": "no_source", "fix": "改为引用行情"}],
                   "revised_reply": "修正后的回答"}
        fake = mock.Mock()
        fake.json.return_value = {"choices": [{"message": {"content": json.dumps(payload)}}]}
        with mock.patch.object(chat_service, "requests") as req:
            req.post.return_value = fake
            r = chat_service._self_check("长" * 200, "tool data")
        self.assertTrue(r["checked"])
        self.assertEqual(r["verdict"], "revise")
        self.assertEqual(r["issues"][0]["problem"], "no_source")
        self.assertEqual(r["revised_reply"], "修正后的回答")

    def test_malformed_json_degrades_instead_of_raising(self):
        fake = mock.Mock()
        fake.json.return_value = {"choices": [{"message": {"content": "not json at all"}}]}
        with mock.patch.object(chat_service, "requests") as req:
            req.post.return_value = fake
            r = chat_service._self_check("长" * 200, "tool data")
        self.assertFalse(r["checked"])

    def test_invalid_or_contradictory_verdict_is_not_a_pass(self):
        for payload in ({}, {"verdict": "unknown"}, {"verdict": "pass", "issues": "异常"},
                        {"verdict": "pass", "issues": [{"problem": "no_source"}]}):
            with self.subTest(payload=payload), mock.patch.object(chat_service, "requests") as req:
                req.post.return_value.json.return_value = {
                    "choices": [{"message": {"content": json.dumps(payload)}}]}
                result = chat_service._self_check("长" * 200, "tool data")
                self.assertFalse(result["checked"])
                self.assertNotIn("verdict", result)

    def test_pass_verdict_is_honoured(self):
        fake = mock.Mock()
        fake.json.return_value = {"choices": [{"message": {
            "content": json.dumps({"verdict": "pass", "issues": [], "revised_reply": ""})}}]}
        with mock.patch.object(chat_service, "requests") as req:
            req.post.return_value = fake
            r = chat_service._self_check("长" * 200, "tool data")
        self.assertTrue(r["checked"])
        self.assertEqual(r["verdict"], "pass")
        self.assertEqual(r["issues"], [])


if __name__ == "__main__":
    unittest.main()
