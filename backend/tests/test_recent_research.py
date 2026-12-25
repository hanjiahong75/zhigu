"""近期研究仅使用内存数据库和模拟的模型帧。"""
import json
import unittest
from unittest.mock import patch

from fastapi import HTTPException
from fastapi.security import HTTPAuthorizationCredentials
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.api import routes
from app.models.database import Base
from app.models.stock import ChatMessage, User


class RecentResearchTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        engine = create_engine("sqlite://")
        self.addCleanup(engine.dispose)
        Base.metadata.create_all(engine)
        self.db = self.enterContext(Session(engine))
        self.owner = User(username="one", password_hash="unused")
        self.other = User(username="two", password_hash="unused")
        self.db.add_all([self.owner, self.other])
        self.db.commit()
        self.creds = HTTPAuthorizationCredentials(scheme="Bearer", credentials="test")
        self.enterContext(patch.object(routes, "decode_access_token", return_value={"sub": str(self.owner.id)}))
        self.enterContext(patch.object(routes, "register_watch"))

    def visit(self, code, market="sz", user=None):
        stock = routes.RecentStock(code=code, name="名称" + code, market=market)
        routes.api_research_visit(stock, user or self.owner, self.db)

    async def generate(self, code, interrupted=False):
        req = routes.StreamRequest(message="投研报告", report={"market": "sz", "code": code})

        async def stream(**kwargs):
            if interrupted:
                yield 'data: {"error":"中断"}\n\n'
                return
            yield ":__meta__" + json.dumps({
                "full_reply": "原始报告", "type": "stock", "stock_code": code,
                "stock_name": "原名", "market": "sz", "evidence": {"day": {"latest_close": 15}},
                "verification": {"checked": True, "verdict": "pass", "revised_reply": "内部草稿"},
            })

        with patch.object(routes, "chat_agent_stream", stream):
            response = await routes.api_chat_stream(req, self.db, self.creds)
            frames = [f async for f in response.body_iterator]
            self.assertIn('"error"' if interrupted else '"done"', "".join(frames))

    async def test_market_owner_snapshot_and_deletion(self):
        self.visit("000001", "SH")
        self.visit("000001")
        await self.generate("000001")
        self.visit("000001")
        await self.generate("000001", interrupted=True)
        result = routes.api_research_recent(self.owner, self.db)
        self.assertEqual([s["market"] for s in result["stocks"]], ["sz", "sh"])
        self.assertTrue(result["stocks"][0]["viewed_at"].endswith("+00:00"))
        self.assertEqual(len(result["reports"]), 1)
        rid = result["reports"][0]["report_id"]
        report = routes.api_research_report(rid, self.owner, self.db)
        self.assertEqual(report["content"], "原始报告")
        self.assertEqual(report["stock_data"]["evidence"]["day"]["latest_close"], 15)
        self.assertEqual(report["verification"], {"checked": True, "verdict": "pass"})
        self.assertNotIn("内部草稿", json.dumps(report, ensure_ascii=False))
        self.assertEqual(routes.api_research_recent(self.other, self.db), {"stocks": [], "reports": []})
        with self.assertRaises(HTTPException) as error:
            routes.api_research_report(rid, self.other, self.db)
        self.assertEqual(error.exception.status_code, 404)
        routes.api_chat_thread_delete(report["thread_id"], self.db, self.owner)
        self.db.add(ChatMessage(id=rid, thread_id="new", role="assistant", content="无关数据"))
        self.db.commit()
        self.assertFalse(routes.api_research_recent(self.owner, self.db)["reports"])
        with self.assertRaises(HTTPException) as error:
            routes.api_research_report(rid, self.owner, self.db)
        self.assertEqual(error.exception.status_code, 404)

    async def test_independent_order_and_limits(self):
        for i in range(1, 7):
            await self.generate(f"{i:06d}")
        await self.generate("000006")
        self.visit("000001")
        result = routes.api_research_recent(self.owner, self.db)
        self.assertEqual(len(result["stocks"]), 5)
        self.assertEqual(result["stocks"][0]["code"], "000001")
        self.assertEqual([r["code"] for r in result["reports"]], [f"{i:06d}" for i in range(6, 1, -1)])

    async def test_unsigned_report_rejected_before_saving(self):
        req = routes.StreamRequest(message="报告", report={"code": "000001", "market": "sz"})
        with self.assertRaises(HTTPException) as error:
            await routes.api_chat_stream(req, self.db, None)
        self.assertEqual(error.exception.status_code, 401)
        self.assertFalse(self.db.query(ChatMessage).count())
