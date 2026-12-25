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
from app.models.stock import PortfolioItem, User
from app.services import portfolio_service as service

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

    def test_reject_invalid_inputs(self):
        for item in [dict(STOCK, stock_code="abc"), dict(STOCK, quantity=-2),
                     dict(STOCK, cost_price=float("inf")), dict(FUND, cost_amount=0),
                     dict(FUND, holding_amount=-2), dict(FUND, stock_name="  ")]:
            with self.subTest(item=item), self.assertRaises(ValidationError):
                routes.PortfolioUpdateRequest(items=[item])
