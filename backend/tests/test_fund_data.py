"""基金目录、单位净值与复合增长率。只使用本地样本。"""
import json
import unittest
from datetime import date, datetime
from unittest.mock import patch

from app.services import fund_data as data


class FundTests(unittest.TestCase):
    def test_history_deduplicates_and_ignores_invalid_or_future_data(self):
        def row(day, nav, change=None):
            stamp = datetime(2025, 1, day, tzinfo=data.CHINA).timestamp() * 1000
            return {"x": stamp, "y": nav, "equityReturn": change}

        history = data._history([row(3, 2), row(1, 1), row(2, 0), row(4, 3), row(3, 1.1, float("nan"))],
                                date(2025, 1, 3))
        self.assertEqual([r["date"] for r in history], ["2025-01-01", "2025-01-03"])
        self.assertEqual(history[1]["nav"], 1.1)
        self.assertIsNone(history[1]["daily_return"])
        json.dumps(history, allow_nan=False)

    def test_compound_official_returns_not_price_changes_across_distributions(self):
        history = [{"date": "2024-02-28", "nav": 2, "daily_return": None},
                   {"date": "2025-01-28", "nav": 1.5, "daily_return": 10},
                   {"date": "2025-02-28", "nav": 1.35, "daily_return": -10}]
        periods = data._periods(history)
        self.assertEqual(periods["近1月"], -10)
        self.assertEqual(periods["近1年"], -1)
        self.assertIsNone(periods["近2年"])
        history[1]["daily_return"] = None
        self.assertIsNone(data._periods(history)["近1年"])

    @patch.object(data, "_fetch")
    def test_wrong_code_and_money_fund_are_not_charted(self, fetch):
        for text in ['var fS_code="000002";', 'var fS_code="000001";var Data_millionCopiesIncome=[];']:
            fetch.return_value = text
            with self.assertRaises(data.FundDataError):
                data.get_fund_nav.__wrapped__("000001")

    @patch.object(data, "_directory", return_value={"000001": {"fund_type": "债券型"}})
    @patch.object(data, "_fetch")
    def test_rank_field_mapping_and_missing_values(self, fetch, directory):
        row = "000001,测试基金,CS,2025-01-01,1.12,,NaN,,3,4,5,6,,,7,,,,,,0.12%"
        fetch.return_value = "var rankData={datas:" + json.dumps([row]) + "};"
        groups = data.get_fund_recommendations.__wrapped__()
        item = groups["bond"][0]
        self.assertIsNone(item["daily_return"])
        self.assertEqual((item["return_1y"], item["return_ytd"], item["fee"]), (6, 7, "0.12%"))
        self.assertFalse(groups["index"])
        json.dumps(groups, allow_nan=False)
