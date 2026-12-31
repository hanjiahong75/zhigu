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

    async def generate(self, code, interrupted=False, market="sz", text="原始报告"):
        req = routes.StreamRequest(message="投研报告", report={"market": market, "code": code})

        async def stream(**kwargs):
            if interrupted:
                yield 'data: {"error":"中断"}\n\n'
                return
            yield ":__meta__" + json.dumps({
                "full_reply": text, "type": "stock", "stock_code": code,
                "stock_name": "原名", "market": market, "evidence": {"day": {"latest_close": 15}},
                "verification": {"checked": True, "verdict": "pass", "revised_reply": "内部草稿"},
            })

        with patch.object(routes, "chat_agent_stream", stream):
            response = await routes.api_chat_stream(req, self.db, self.creds)
            frames = [f async for f in response.body_iterator]
            self.assertIn('"error"' if interrupted else '"done"', "".join(frames))
            return json.loads(frames[-2][6:])

    async def test_report_chain_uses_only_completed_same_owner_and_market_snapshots(self):
        first = await self.generate("000001", text="## 综合判断\n前次观点\n## 风险提示\n前次风险")
        self.assertIsNone(first["comparison"])
        await self.generate("000001", market="sh")
        await self.generate("000002")
        with patch.object(routes, "decode_access_token", return_value={"sub": str(self.other.id)}):
            other = await self.generate("000001", text="## 综合判断\n其他账号")
            self.assertIsNone(other["comparison"])
        for payload in ('{"evidence":', '{"stock_code":"000001","market":"sz","quote":{}}'):
            self.db.add(ChatMessage(thread_id=first["thread_id"], role="assistant", stock_code="000001",
                                    stock_data=payload, content="普通消息"))
        self.db.commit()
        await self.generate("000001", interrupted=True)
        second = await self.generate("000001", text="## 综合判断\n本次观点\n## 日线\n样本")
        diff = second["comparison"]
        self.assertEqual(diff["previous_id"], first["message_id"])
        self.assertEqual(diff["previous"]["conclusion"], "前次观点")
        self.assertEqual(diff["previous"]["risk"], "前次风险")
        self.assertEqual(diff["current"]["conclusion"], "本次观点")
        self.assertNotIn("其他账号", str(diff))
        self.assertEqual(routes.api_research_report(second["message_id"], self.owner, self.db)["comparison"], diff)
        self.assertIsNone(routes.api_research_report(first["message_id"], self.owner, self.db)["comparison"])
        with self.assertRaises(HTTPException):
            routes.api_research_report(first["message_id"], self.other, self.db)
        third = await self.generate("000001")
        self.assertEqual(third["comparison"]["previous_id"], second["message_id"])
        routes.api_chat_thread_delete(second["thread_id"], self.db, self.owner)
        refreshed = routes.api_research_report(third["message_id"], self.owner, self.db)
        self.assertEqual(refreshed["comparison"]["previous_id"], first["message_id"])
        routes.api_chat_thread_delete(third["thread_id"], self.db, self.owner)
        ids = [r["report_id"] for r in routes.api_research_recent(self.owner, self.db)["reports"]]
        self.assertIn(first["message_id"], ids)

    async def test_followup_uses_only_validated_evidence_from_owned_thread(self):
        saved = await self.generate("000001")
        req = routes.StreamRequest(thread_id=saved["thread_id"], message="原报告收盘多少？")
        received = []

        async def capture(**kwargs):
            received.append(kwargs.get("prior_evidence"))
            yield 'data: {"error":"测试结束"}\n\n'

        with patch.object(routes, "chat_agent_stream", capture):
            with patch.object(routes, "decode_access_token", return_value={"sub": str(self.other.id)}):
                with self.assertRaises(HTTPException):
                    await routes.api_chat_stream(req, self.db, self.creds)
            for valid in (True, False):
                if not valid:
                    message = self.db.get(ChatMessage, saved["message_id"])
                    message.stock_code = "000002"
                    self.db.commit()
                response = await routes.api_chat_stream(req, self.db, self.creds)
                frames = [frame async for frame in response.body_iterator]
                self.assertIn('"error"', "".join(frames))
        self.assertEqual(received, [{"day": {"latest_close": 15}}, None])

    async def test_general_trace_is_private_and_does_not_register_a_stock(self):
        step = {"label": "市场指数", "state": "ok", "detail": "获取 1 项", "tool": "get_market_overview"}

        async def stream(**kwargs):
            yield "data: " + json.dumps({"research_step": step})
            yield ":__meta__" + json.dumps({"type": "general", "full_reply": "市场摘要",
                "verification": {"checked": True, "verdict": "pass", "revised_reply": "内部草稿"}})

        with patch.object(routes, "chat_agent_stream", stream), patch.object(routes, "generate_title", return_value="市场"):
            response = await routes.api_chat_stream(routes.StreamRequest(message="市场如何"), self.db, self.creds)
            frames = [s async for s in response.body_iterator]
        routes.register_watch.assert_not_called()
        self.assertNotIn("内部草稿", "".join(frames))
        events = [json.loads(s[6:]) for s in frames if s.startswith("data: {")]
        self.assertEqual(events[1], {"type": "research_step", "step": step})
        tid = events[0]["thread_id"]
        payload = routes.api_chat_thread_messages(tid, self.db, self.owner)[-1]["stock_data"]
        self.assertEqual(payload["research_steps"], [step])
        self.assertEqual(payload["verification"], {"checked": True, "verdict": "pass"})
        with self.assertRaises(HTTPException) as error:
            routes.api_chat_thread_messages(tid, self.db, self.other)
        self.assertEqual(error.exception.status_code, 404)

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

    async def test_stock_report_rejects_existing_thread_before_writing(self):
        first = await self.generate("000001")
        before = self.db.query(ChatMessage).count()
        req = routes.StreamRequest(message="报告", thread_id=first["thread_id"],
                                   report={"code": "000002", "market": "sz"})
        with self.assertRaises(HTTPException) as error:
            await routes.api_chat_stream(req, self.db, self.creds)
        self.assertEqual(error.exception.status_code, 400)
        self.assertEqual(self.db.query(ChatMessage).count(), before)

    async def test_unsigned_report_rejected_before_saving(self):
        req = routes.StreamRequest(message="报告", report={"code": "000001", "market": "sz"})
        with self.assertRaises(HTTPException) as error:
            await routes.api_chat_stream(req, self.db, None)
        self.assertEqual(error.exception.status_code, 401)
        self.assertFalse(self.db.query(ChatMessage).count())
