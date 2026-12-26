"""持仓计算、导入与归属。仅使用内存数据库和本地样本。"""
import unittest
import json
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.api import routes
from app.models.database import Base
from app.models.stock import ChatMessage, ChatThread, ChatThreadWatch, PortfolioItem, User, WatchlistItem
from app.services import portfolio_service as service
from app.services import stock_data, watch_service

STOCK = dict(stock_code="000001", stock_name="测试股票", asset_type="stock",
             quantity=100, cost_price=10.1, current_price=10)
FUND = dict(stock_code="000001", stock_name="测试基金", asset_type="fund",
            holding_amount=900, cost_amount=1000)
TODAY = datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d")


class PortfolioTests(unittest.TestCase):
    def setUp(self):
        engine = create_engine("sqlite://")
        self.addCleanup(engine.dispose)
        Base.metadata.create_all(engine)
        self.db = self.enterContext(Session(engine))
        self.a = User(username="a", password_hash="-")
        self.b = User(username="b", password_hash="-")
        self.db.add_all([self.a, self.b])
        self.db.commit()
        self.quotes = self.enterContext(patch.object(service, "get_batch_quotes", return_value={}))

    def save(self, *items, user=None):
        req = routes.PortfolioUpdateRequest(items=list(items))
        return routes.api_update_portfolio_items(req, self.db, user or self.a)

    def portfolio(self, user=None):
        return routes.api_get_portfolio(self.db, user or self.a)

    def test_stock_and_amount_fund_same_digits(self):
        self.save(STOCK, dict(FUND, daily_return=-3.5, daily_date=TODAY))
        self.quotes.return_value = {"sz:000001": dict(price=12.25, pre_close=12, as_of=TODAY+"T04:00:00+00:00")}
        p = self.portfolio()
        self.quotes.assert_called_once_with(["sz:000001"], allow_pre_close=True)
        self.assertEqual((p["total_value"], p["total_cost"], p["total_profit"]), (2125, 2010, 115))
        self.assertEqual(p["total_profit_pct"], 5.72)
        self.assertEqual(p["total_daily_return"], 21.50)
        fund = next(i for i in p["items"] if i["asset_type"] == "fund")
        self.assertEqual((fund["value"], fund["profit_loss"], fund["profit_pct"]), (900, -100, -10))
        self.assertIn("900.00", service.build_portfolio_context(self.db, self.a.id))

    def test_missing_quotes_dates_and_rounding(self):
        self.save(dict(STOCK, quantity=1, current_price=1.005), dict(FUND, daily_return=21, daily_date="2020-01-01"))
        p = self.portfolio()
        self.assertEqual(p["total_value"], 901.01)
        self.assertIsNone(p["total_daily_return"])
        self.assertTrue(all(i["daily_return"] is None for i in p["items"]))
        self.quotes.return_value = {"sz:000001": dict(price=11, pre_close=10, as_of="2020-01-01T07:00:00Z")}
        self.assertIsNone(self.portfolio()["total_daily_return"])
        self.quotes.return_value = {"sz:000001": dict(price=float("nan"))}
        self.assertEqual(self.portfolio()["total_value"], 901.01)

    def test_upsert_preserves_other_rows_and_checks_ownership(self):
        self.save(STOCK)
        row_id = self.portfolio()["items"][0]["id"]
        self.save(FUND)
        self.save(dict(STOCK, id=row_id, quantity=200))
        self.assertEqual(self.portfolio()["total_value"], 2900)
        self.save(FUND, user=self.b)
        with self.assertRaises(HTTPException):
            self.save(dict(STOCK, id=row_id), user=self.b)
        with self.assertRaises(HTTPException):
            routes.api_remove_portfolio_item(row_id, self.db, self.b)
        self.assertEqual(self.portfolio(self.b)["total_value"], 900)
        routes.api_remove_portfolio_item(row_id, self.db, self.a)
        self.assertEqual(self.portfolio()["total_value"], 900)

    def test_duplicate_import_does_not_partially_save(self):
        self.save(FUND)
        with self.assertRaises(HTTPException):
            self.save(STOCK, FUND)
        self.assertEqual(self.db.query(PortfolioItem).count(), 1)
        self.assertEqual(self.portfolio()["total_value"], 900)

    def test_etf_market_and_combined_weights(self):
        self.save(dict(STOCK, asset_type="etf", stock_code="510300"), FUND)
        self.quotes.return_value = {"sh:510300": dict(price=9)}
        result = service.calc_portfolio_diagnosis(self.db, self.a.id)
        self.quotes.assert_called_once_with(["sh:510300"], allow_pre_close=True)
        self.assertEqual([i["weight_pct"] for i in result["items"]], [50, 50])
        self.assertEqual(result["concentration"]["top3_pct"], 100)

    def test_screenshot_creates_drafts_only(self):
        result = [STOCK, dict(asset_type="fund", stock_name="测试基金", holding_amount="1,111.20",
                              holding_return=-30.5, daily_return=None)]
        with patch.object(service, "DEEPSEEK_API_KEY", "test"), patch.object(service, "_ocr_reader") as reader, \
                patch.object(service.requests, "post") as post:
            reader.return_value.readtext.return_value = ["模拟持仓文字"]
            post.return_value.json.return_value = {"choices": [{"message": {"content": json.dumps(result)}}]}
            rows = service.recognize_portfolio(b"test")
        self.assertEqual([i["asset_type"] for i in rows], ["stock", "fund"])
        self.assertEqual(rows[1]["cost_amount"], 1141.7)
        self.assertNotIn("daily_return", rows[1])
        self.assertEqual(self.portfolio()["items"], [])

    def test_industry_breakdown_uses_all_assets_and_exact_concentration(self):
        self.save(dict(STOCK, sector="银行"), dict(FUND, sector="银行", holding_amount=1000),
                  dict(FUND, stock_code="000002", holding_amount=1000))
        result = self.portfolio()["diagnosis"]
        self.assertEqual(result["concentration"]["top3_pct"], 100)
        self.assertEqual(result["sectors"][0], {"name": "银行", "count": 2, "weight_pct": 66.7})
        self.assertEqual(result["unclassified_pct"], 33.3)
        self.assertNotIn("健康", result["summary"])
        self.assertEqual(service.calc_portfolio_diagnosis(self.db, self.a.id), result)
        self.assertFalse(service.calc_portfolio_diagnosis(self.db, self.b.id)["items"])

    def test_industry_uses_only_verified_code_and_valid_label(self):
        for code, label, expected in [("000001", "银行", "银行"), ("000002", "电子", ""),
                                      ("000001", float("nan"), ""), ("000001", "-", "")]:
            with patch.object(stock_data.requests, "get") as get:
                get.return_value.json.return_value = {"data": {"f57": code, "f127": label}}
                self.assertEqual(stock_data.get_stock_industry.__wrapped__("000001"), expected)
                self.assertEqual(get.call_args.kwargs["params"]["secid"], "0.000001")

    def test_mixed_risk_uses_common_days_not_zero_for_missing_prices(self):
        self.save(STOCK, FUND, dict(FUND, stock_code="", stock_name="无代码基金"))
        dates = [(datetime(2025, 1, 1) + timedelta(days=i)).strftime("%Y-%m-%d") for i in range(33)]
        bars = [{"date": d, "close": 8 if i == 12 else 10} for i, d in enumerate(dates)]
        nav = [{"date": d, "nav": 1.0, "daily_return": 0} for d in dates[1:]]
        nav[4]["nav"] = float("nan")
        bars.append({"date": "无效日期", "close": 1})
        with patch.object(service, "get_kline_data", return_value=bars), \
                patch.object(service, "get_fund_nav", return_value={"nav_history": nav}):
            result = service.calc_portfolio_risk(self.db, self.a.id)
        self.assertEqual(result["trading_days"], 30)
        self.assertEqual(result["start_date"], dates[1])
        self.assertEqual(result["max_drawdown"], 10.53)
        self.assertEqual(len(result["covered_ids"]), 2)
        self.assertEqual(len(result["excluded"]), 1)
        self.assertGreater(result["annual_volatility"], 0)
        json.dumps(result, allow_nan=False)

    def test_fund_distribution_is_not_a_drawdown(self):
        self.save(FUND)
        nav = [{"date": f"2025-01-{d:02}", "nav": 2 if d < 20 else 1.5,
                "daily_return": 10 if d == 20 else 0} for d in range(1, 32)]
        with patch.object(service, "get_fund_nav", return_value={"nav_history": nav}):
            risk = service.calc_portfolio_risk(self.db, self.a.id)
            self.assertEqual(risk["max_drawdown"], 0)
            self.assertGreater(risk["annual_volatility"], 0)
            nav[23]["daily_return"] = None
            self.assertIsNone(service.calc_portfolio_risk(self.db, self.a.id)["max_drawdown"])

    def test_insufficient_overlap_excludes_both_from_coverage(self):
        self.save(STOCK, FUND)
        def history(item):
            month = "01" if item["market"] == "fund" else "03"
            return {f"2025-{month}-{d:02}": 1000 for d in range(1, 32)}
        with patch.object(service, "_holding_history", side_effect=history), \
                patch.object(service, "SessionLocal", return_value=Session(self.db.bind)):
            risk = service.calc_portfolio_risk(self.db, self.a.id)
            self.assertEqual(risk["covered_ids"], [])
            self.assertEqual(len(risk["excluded"]), 2)
            snapshot = service.prepare_portfolio_report(self.a.id)
            self.assertEqual(snapshot["risk"]["coverage_pct"], 0)

    def test_short_history_and_no_volatility(self):
        self.save(STOCK)
        bars = [{"date": f"2025-01-{i:02}", "close": 10} for i in range(1, 32)]
        with patch.object(service, "get_kline_data", return_value=bars[:29]):
            self.assertIsNone(service.calc_portfolio_risk(self.db, self.a.id)["max_drawdown"])
        with patch.object(service, "get_kline_data", return_value=bars):
            r = service.calc_portfolio_risk(self.db, self.a.id)
        self.assertEqual(r["max_drawdown"], 0)
        self.assertIsNone(r["sharpe_ratio"])
        self.assertEqual(r["annual_volatility"], 0)
        self.assertIsNone(service.calc_portfolio_risk(self.db, self.b.id)["max_drawdown"])

    def test_watch_uses_only_own_listed_positions_and_no_chat_message(self):
        self.save(STOCK, FUND)
        self.save(STOCK, user=self.b)
        stock, fund = self.portfolio()["items"]
        other = self.portfolio(self.b)["items"][0]
        with patch.object(watch_service, "SessionLocal", return_value=Session(self.db.bind)):
            with self.assertRaises(HTTPException) as denied:
                routes.api_watch_holding(other["id"], self.db, self.a)
            self.assertEqual(denied.exception.status_code, 404)
            with self.assertRaises(HTTPException) as denied:
                routes.api_watch_holding(fund["id"], self.db, self.a)
            self.assertEqual(denied.exception.status_code, 400)
            first = routes.api_watch_holding(stock["id"], self.db, self.a)
            again = routes.api_watch_holding(stock["id"], self.db, self.a)
            self.assertEqual(again, {"thread_id": first["thread_id"], "added": False})
            self.assertEqual(self.db.query(ChatThreadWatch).count(), 1)
            self.assertEqual(self.db.get(ChatThread, first["thread_id"]).user_id, self.a.id)
            self.assertEqual(self.db.query(ChatMessage).count(), 0)

    def test_review_excludes_money_and_other_accounts(self):
        self.save(dict(FUND, stock_code="", holding_amount=12345.67))
        self.save(STOCK, user=self.b)
        with patch.object(service, "SessionLocal", return_value=Session(self.db.bind)):
            snapshot = service.prepare_portfolio_report(self.a.id)
        data = json.dumps(snapshot, ensure_ascii=False, allow_nan=False)
        self.assertNotIn("12345.67", data)
        self.assertNotIn("quantity", data)
        self.assertNotIn(STOCK["stock_name"], data)
        self.assertIn(FUND["stock_name"], data)
        self.assertEqual(snapshot["risk"]["covered_count"], 0)

    def test_news_merges_only_current_users_matching_listings(self):
        self.save(STOCK, FUND)
        self.save(dict(STOCK, stock_code="600000"), user=self.b)
        for owner, market, code, active in [(self.a.id, "sz", "000001", True), (self.a.id, "sh", "000001", True),
                                             (self.a.id, "sz", "000002", False), (self.b.id, "sh", "600000", True),
                                             (None, "sh", "600001", True)]:
            self.db.add(WatchlistItem(user_id=owner, market=market, code=code, name=market + code, is_active=active))
        self.db.commit()
        items = routes.api_news_interests(self.db, self.a)
        self.assertEqual(len(items), 3)
        self.assertEqual({i["code"] for i in items}, {"000001"})
        self.assertEqual({i["market"]: (i["holding"], i["watchlist"], i["targeted"]) for i in items}, {
            "sz": (True, True, True), "sh": (False, True, False), "fund": (True, False, False)})
        self.assertNotIn("quantity", items[0])
        self.assertNotIn("cost_price", items[0])
        self.quotes.assert_not_called()

    def test_reject_invalid_inputs(self):
        for item in [dict(STOCK, stock_code="abc"), dict(STOCK, quantity=-2),
                     dict(STOCK, cost_price=float("inf")), dict(FUND, cost_amount=0),
                     dict(FUND, holding_amount=-2), dict(FUND, stock_name="  ")]:
            with self.subTest(item=item), self.assertRaises(ValidationError):
                routes.PortfolioUpdateRequest(items=[item])
