"""Compare two fixed report snapshots without requesting market data or a model."""

import json
import unittest

from app.services.report_history import compare_evidence


def evidence(day="2026-04-21", price=10.8, source="东方财富", **indicators):
    return {
        "day": {"last_date": day, "latest_close": price, "source": source,
                "data_quality": {"checked": True, "verdict": "一致"}},
        "week": {"last_date": day, "latest_close": price, "source": source},
        "month": {"error": "暂无数据"},
        "daily_indicators": indicators,
    }


class ComparisonTests(unittest.TestCase):
    def test_new_signals_cross_only_when_both_samples_support_them(self):
        old = evidence(ma5=10.6, ma20=10.5, macd=0.15, rsi14=51)
        new = evidence("2026-04-22", 10.1, ma5=10.4, ma20=10.5, macd=-0.05, rsi14=30)
        diff = compare_evidence(old, new)
        self.assertEqual([m["delta"] for m in diff["metrics"]], [-0.7, -0.2, 0, -0.2, -21])
        self.assertEqual(len(diff["new_risks"]), 3)
        for name in ("MA5", "MACD", "RSI14"):
            self.assertIn(name, " ".join(diff["new_risks"]))
        self.assertEqual(compare_evidence(new, new)["new_risks"], [])
        self.assertEqual(len(compare_evidence(new, evidence("2026-04-23", **old["daily_indicators"]))["changes"]), 3)

    def test_same_day_changes_and_upper_boundary(self):
        diff = compare_evidence(evidence(rsi14=69.99), evidence(rsi14=70))
        self.assertIn("70", diff["new_risks"][0])
        self.assertIn("同一交易日", diff["note"])

    def test_gaps_and_non_finite_values_are_not_zero(self):
        old = evidence(ma5=10, ma20=None, macd=float("nan"), rsi14=None)
        new = evidence(ma5=9, ma20=10, macd=-0.2, rsi14=80)
        diff = compare_evidence(old, new)
        self.assertEqual(diff["new_risks"], [])
        self.assertEqual([m["delta"] for m in diff["metrics"] if m["delta"] is not None], [0, -1])
        json.dumps(diff, allow_nan=False)

    def test_unusable_day_blocks_numbers_but_keeps_other_period_changes(self):
        old = evidence(ma5=11, ma20=10)
        for new in (evidence("2026-04-20"), evidence(source="新浪财经"), evidence(source=None),
                    {"day": {"error": "暂无数据"}}, evidence(price=None), evidence(day="缺失")):
            with self.subTest(day=new["day"]):
                diff = compare_evidence(old, new)
                self.assertFalse(diff["metrics"])
                self.assertTrue(diff["note"])
        new = evidence(ma5=9, ma20=10)
        new["day"]["data_quality"]["verdict"] = "冲突"
        new["week"]["data_quality"] = {"checked": True, "verdict": "一致"}
        diff = compare_evidence(old, new)
        self.assertFalse(diff["new_risks"])
        self.assertFalse(diff["metrics"])
        self.assertIn("日线", diff["note"])
        self.assertTrue(any("周线" in item for item in diff["changes"]))

    def test_weekly_conflict_does_not_hide_valid_daily_measurements(self):
        old, new = evidence(), evidence(price=10.9)
        new["week"]["data_quality"] = {"checked": True, "verdict": "冲突"}
        diff = compare_evidence(old, new)
        self.assertEqual(diff["metrics"][0]["delta"], 0.1)
        self.assertTrue(any("周线" in item and "冲突" in item for item in diff["changes"]))
