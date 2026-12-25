"""Exercise the model stream without calling a paid endpoint."""
import json
import unittest
from contextlib import asynccontextmanager
from unittest.mock import patch

from app.services import chat_service as chat
from app.services import research


class ChatStreamTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.enterContext(patch.object(chat, "DEEPSEEK_API_KEY", "local-test"))
        self.enterContext(patch.object(chat.requests, "post", side_effect=AssertionError("重复请求")))
        self.rounds = []
        self.requests = []

        @asynccontextmanager
        async def stream(session, method, url, **kwargs):
            self.assertTrue(kwargs["json"]["stream"])
            self.requests.append(kwargs["json"])
            yield self

        self.enterContext(patch.object(chat.requests.AsyncSession, "stream", stream))

    def raise_for_status(self):
        pass

    async def aiter_lines(self):
        for delta in self.rounds.pop(0):
            if isinstance(delta, Exception):
                raise delta
            yield b"data: " + json.dumps({"choices": [{"delta": delta}]}).encode()
        yield b"data: [DONE]"

    async def test_first_text_is_forwarded_before_next_fragment(self):
        def fragments():
            yield {"content": "第一段"}
            self.assertTrue(seen_first)
            yield {"content": "第二段"}

        self.rounds = [fragments()]
        seen_first = False
        async for frame in chat.chat_agent_stream("你好"):
            if frame.startswith("data: {"):
                chunk = json.loads(frame[6:])
                if chunk.get("choices"):
                    seen_first |= chunk["choices"][0]["delta"]["content"] == "第一段"
        self.assertTrue(seen_first)
        self.assertEqual(len(self.requests), 1)
        self.assertEqual(json.loads(frame.split("__meta__")[1])["full_reply"], "第一段第二段")

    async def test_split_tool_arguments_and_verified_answer(self):
        self.rounds = [[
            {"tool_calls": [{"index": 0, "id": "call1", "function": {
                "name": "get_market_overview", "arguments": '{"limit":'}}]},
            {"tool_calls": [{"index": 0, "function": {"arguments": "2}"}}]},
        ], [{"content": "原稿"}]]
        with patch.object(chat, "execute_tool", return_value="行情") as tool, \
             patch.object(chat, "_self_check", return_value={"checked": True, "verdict": "revise"}), \
             patch.object(chat, "_revise_once", return_value="已核对的回答"):
            frames = [f async for f in chat.chat_agent_stream("看看市场")]
        tool.assert_called_once_with("get_market_overview", {"limit": 2})
        self.assertEqual(len(self.requests), 2)
        self.assertEqual(self.requests[1]["messages"][-1]["tool_call_id"], "call1")
        meta = json.loads(frames[-1].split("__meta__")[1])
        self.assertTrue(meta["verification"]["revised"])
        self.assertEqual(meta["full_reply"], "已核对的回答")

    async def test_interruption_never_persists_partial_text(self):
        self.rounds = [[{"content": "未写完"}, ConnectionError("断开")]]
        frames = [f async for f in chat.chat_agent_stream("你好")]
        self.assertFalse(any(f.startswith(":__meta__") for f in frames))
        self.assertTrue(any('"error"' in f for f in frames))

    async def test_report_stream_uses_one_draft_and_checks_the_same_evidence(self):
        self.rounds = [[{"content": "综合分析"}]]
        evidence = {"day": {"last_date": "2026-03-12"}, "week": {}, "month": {}}
        with patch.object(chat, "prepare_report", return_value={"evidence": evidence}), \
             patch.object(chat, "_self_check", return_value={"checked": False}) as review:
            frames = [f async for f in chat.chat_agent_stream("分析", report={"market": "sz", "code": "000001"})]
        self.assertEqual(len(self.requests), 1)
        self.assertNotIn("tools", self.requests[0])
        self.assertIn("## 月线", self.requests[0]["messages"][0]["content"])
        self.assertEqual(json.loads(review.call_args.args[1]), evidence)
        self.assertEqual(json.loads(frames[-1].split("__meta__")[1])["evidence"], evidence)

    async def test_no_bars_skips_model(self):
        with patch.object(chat, "prepare_report", return_value={"evidence": {"day": {}, "week": {}, "month": {}}}):
            frames = [f async for f in chat.chat_agent_stream("分析", report={"market": "sh", "code": "000001"})]
        self.assertFalse(self.requests)
        self.assertIn("未生成报告", "".join(frames))

    async def test_periods_keep_market_and_do_not_fill_missing_month_with_daily_data(self):
        def tool(name, args):
            self.assertEqual(name, "get_kline_data")
            self.assertEqual((args["market"], args["code"]), ("sh", "000001"))
            if args["klt"] == "103":
                return '{"error":"无月线"}'
            day = args["klt"] == "101"
            return json.dumps({
                "last_date": "2026-03-12", "latest_close": 10 if day else 15,
                "data_quality": {"checked": True, "verdict": "一致" if day else "冲突",
                                 "sources": [{"last_date": "2026-03-11" if day else "2026-03-12", "close": 15}]},
            })

        with patch.object(research, "execute_tool", side_effect=tool) as calls, \
             patch.object(research, "get_kline_data", return_value=[{"date": "2026-03-12", "close": 10}]), \
             patch.object(research, "get_stock_financials", return_value={"supported": False, "periods": []}), \
             patch.object(research, "get_realtime_quote", return_value=None):
            data = (await research.prepare_report("000001", "sh"))["evidence"]
        self.assertEqual(calls.call_count, 3)
        self.assertFalse(data["day"]["data_quality"]["checked"])
        self.assertEqual(data["week"]["data_quality"]["verdict"], "冲突")
        self.assertIn("error", data["month"])
        self.assertEqual(data["daily_indicators"], {})
