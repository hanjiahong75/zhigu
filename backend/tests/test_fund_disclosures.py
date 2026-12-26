import json
import unittest
from unittest.mock import Mock, patch

from app.services import fund_disclosures as funds


def block(day, pct):
    return f"""<div class="boxitem"><h4><a href="/110022.html">测试</a><font>{day}</font></h4>
        <table><thead><tr><th>股票代码</th><th>股票名称</th><th>占净值比例</th></tr></thead>
        <tbody><tr><td><a href="/0.000001">000001</a></td><td>样本</td><td>{pct}</td></tr>
        </tbody></table></div>"""


class DisclosureTests(unittest.TestCase):
    @patch.object(funds.requests, "get")
    def test_two_independent_dates_and_no_nan(self, get):
        stocks = Mock(text=block("2024-03-31", "1%") + block("2024-09-30", "NaN") + block("2024-06-30", "2%"))
        row = dict(BZDM="110022", HYMC="制造业", ZJZBL="6.8", FSRQ="2024-03-31")
        sectors = Mock()
        sectors.json.return_value = {"Data": {"FundCode": "110022", "QuarterInfos": [
            {"JZRQ": "2024-03-31", "HYPZInfo": [row, dict(row, FSRQ="2023-12-31"), dict(row, ZJZBL="inf")]}]}}
        get.side_effect = [stocks, sectors]
        result = funds.get_fund_holdings.__wrapped__("110022")
        self.assertEqual(result["quarter"], "2024-06-30")
        self.assertEqual(result["stocks"][0]["pct"], 2)
        self.assertEqual(result["stocks"][0]["market"], "sz")
        self.assertEqual(result["industry_date"], "2024-03-31")
        self.assertEqual(result["industries"], [{"name": "制造业", "pct": 6.8}])
        json.dumps(result, allow_nan=False)

    @patch.object(funds.requests, "get")
    def test_invalid_code_and_partial_outage(self, get):
        funds.get_fund_holdings.__wrapped__("abc")
        get.assert_not_called()
        get.side_effect = [Mock(text='var apidata={content:""};'), ValueError()]
        result = funds.get_fund_holdings.__wrapped__("110022")
        self.assertIn("暂无可用的股票持仓披露", result["warning"])
        self.assertIn("行业配置数据源暂时不可用", result["warning"])
