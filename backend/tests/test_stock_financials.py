"""Isolated fixtures for annual totals and independent valuation dates."""
import json
import unittest
from unittest.mock import Mock, patch

from app.services import stock_financials as finance


def response(*rows):
    data = Mock()
    data.json.return_value = {"result": {"data": rows}}
    return data


def annual(date, **changes):
    return {"SECUCODE": "000001.SZ", "CURRENCY": "CNY", "REPORT_TYPE": "年报",
            "REPORT_DATE": date + " 00:00:00", "TOTALOPERATEREVE": 9000000,
            "PARENTNETPROFIT": -123456, "NETCASH_OPERATE_PK": 0, **changes}


@patch.object(finance.requests, "get")
class FinancialTests(unittest.TestCase):
    def test_index_overseas_and_fund_skipped(self, get):
        for code, market in [("000001", "sh"), ("399001", "sz"), ("100.HSI", "hk"),
                             ("510300", "sh"), ("600519", "us"), ("60051X", "sh")]:
            result = finance.get_stock_financials.__wrapped__(code, market)
            self.assertFalse(result["supported"])
            self.assertEqual(result["periods"], [])
        get.assert_not_called()

    def test_chronological_reporting_and_valuation(self, get):
        get.side_effect = [
            response(*(annual(f"{year}-12-31") for year in range(2025, 2021, -1))),
            response({"SECUCODE": "000001.SZ", "TRADE_DATE": "2026-06-18 00:00:00",
                      "PE_TTM": "7.8", "PB_MRQ": 0.64, "PE_LAR": 11}),
        ]
        result = finance.get_stock_financials.__wrapped__("000001", "sz")
        self.assertTrue(result["supported"])
        self.assertEqual(get.call_args_list[0].kwargs["params"]["filter"], '(SECUCODE="000001.SZ")(REPORT_TYPE="年报")')
        self.assertEqual([p["date"] for p in result["periods"]], [f"{year}-12-31" for year in range(2022, 2026)])
        self.assertEqual(result["periods"][-1], {"date": "2025-12-31", "revenue": 9000000,
                                               "net_profit": -123456, "operating_cash_flow": 0})
        self.assertEqual(result["valuation"], {"date": "2026-06-18", "pe_ttm": 7.8, "pb": 0.64,
                                              "source": "东方财富"})

    def test_missing_values_and_failed_valuation(self, get):
        get.side_effect = [
            response(annual("2025-12-31", TOTALOPERATEREVE="-", PARENTNETPROFIT=float("nan")),
                     annual("2025-09-30", REPORT_TYPE="三季报"),
                     annual("2024-12-31", CURRENCY="USD"), annual("2023-12-31", SECUCODE="000001.SH")),
            finance.requests.RequestsError("offline"),
        ]
        result = finance.get_stock_financials.__wrapped__("000001", "SZ")
        self.assertEqual(len(result["periods"]), 1)
        self.assertIsNone(result["periods"][0]["net_profit"])
        self.assertIsNone(result["periods"][0]["revenue"])
        self.assertIsNone(result["valuation"]["date"])
        json.dumps(result, allow_nan=False)
