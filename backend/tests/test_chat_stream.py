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

    async def test_portfolio_review_is_one_summary_without_tools_or_past_messages(self):
        self.rounds = [[{"content": "解读" * 80}]]
        with patch.object(chat, "prepare_portfolio_report", return_value={"count": 3}) as prepare:
            frames = [s async for s in chat.chat_agent_stream(
                "当前请求", conversation_history=[{"role": "user", "content": "历史金额"}],
                report={"kind": "portfolio"}, user_id=7)]
        prepare.assert_called_once_with(7)
        self.assertEqual(len(self.requests), 1)
        self.assertNotIn("tools", self.requests[0])
        self.assertNotIn("历史金额", str(self.requests[0]))
        self.assertIn('"count": 3', self.requests[0]["messages"][-1]["content"])
        self.assertTrue(any(frame.startswith(":__meta__") for frame in frames))

    async def test_news_review_only_sends_one_article_without_private_context_or_tools(self):
        self.rounds = [[{"content": "摘要" * 80}]]
        report = {"kind": "news", "title": "公司公告", "intro": "测试事件", "source": "来源", "published_at": None}
        with patch.object(chat, "build_portfolio_context") as portfolio:
            frames = [f async for f in chat.chat_agent_stream("不要转发", db=object(), user_id=1, report=report,
                       conversation_history=[{"role": "user", "content": "旧记录"}])]
        portfolio.assert_not_called()
        self.assertEqual(len(self.requests), 1)
        request = self.requests[0]
        self.assertNotIn("tools", request)
        self.assertNotIn("旧记录", str(request))
        self.assertNotIn("不要转发", str(request))
        self.assertIn("测试事件", request["messages"][-1]["content"])
        self.assertTrue(any(f.startswith(":__meta__") for f in frames))

    async def test_fund_review_uses_public_summary_once(self):
        self.rounds = [[{"content": "研究摘要" * 50}]]
        payload = {"code": "110022", "nav_date": "2025-03-31", "nav_history": [{"nav": 999}]}
        with patch.object(chat, "get_fund_nav", return_value=payload), \
                patch.object(chat, "get_fund_holdings", return_value={"quarter": "2024-12-31"}), \
                patch.object(chat, "build_portfolio_context") as private:
            frames = [s async for s in chat.chat_agent_stream("用户金额", db=object(), user_id=1,
                      report={"kind": "fund", "code": "110022"})]
        private.assert_not_called()
        self.assertEqual(len(self.requests), 1)
        self.assertNotIn("tools", self.requests[0])
        content = self.requests[0]["messages"][-1]["content"]
        self.assertNotIn("用户金额", content)
        self.assertNotIn("nav_history", content)
        self.assertIn("2024-12-31", content)
        self.assertTrue(any(s.startswith(":__meta__") for s in frames))

    async def test_no_holdings_skips_model(self):
        with patch.object(chat, "prepare_portfolio_report", return_value=None):
            frames = [s async for s in chat.chat_agent_stream("诊断", report={"kind": "portfolio"}, user_id=1)]
        self.assertIn("暂无可分析的持仓", "".join(frames))
        self.assertEqual(self.requests, [])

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

    async def test_trace_precedes_prose_and_includes_revision_queries(self):
        def call(name):
            return {"index": 0, "id": "a", "function": {"name": name, "arguments": "{}"}}

        self.rounds = [[{"tool_calls": [call("get_market_overview")]}], [{"content": "初稿"}]]
        with patch.object(chat, "execute_tool", side_effect=['{"indices":[{}]}', '{"error":"内部错误"}']), \
             patch.object(chat, "_self_check", return_value={"checked": True, "verdict": "revise"}), \
             patch.object(chat.requests, "post") as post:
            post.return_value.json.side_effect = [
                {"choices": [{"message": {"tool_calls": [call("get_watchlist")]}}]},
                {"choices": [{"message": {"content": "修正稿"}}]},
            ]
            frames = [s async for s in chat.chat_agent_stream("分析市场")]
        events = [json.loads(s[6:]) for s in frames if s.startswith("data: {")]
        first = next(i for i, event in enumerate(events) if "research_step" in event)
        self.assertLess(first, next(i for i, event in enumerate(events) if "choices" in event))
        steps = [event["research_step"] for event in events if "research_step" in event]
        self.assertEqual([s["tool"] for s in steps], ["get_market_overview", "get_watchlist"])
        self.assertEqual(steps[1]["state"], "error")
        self.assertTrue(steps[1]["recheck"])
        self.assertEqual(steps[1]["ref"], "get_watchlist#2")
        revised = post.call_args.kwargs["json"]["messages"][-1]["content"]
        self.assertIn("[来源: get_watchlist#2]", revised)
        self.assertNotIn("内部错误", str(steps))
        self.assertEqual(json.loads(frames[-1].split("__meta__")[1])["full_reply"], "修正稿")

    async def test_same_code_two_markets_get_distinct_citations_and_no_arbitrary_card(self):
        calls = [{"index": i, "id": str(i), "function": {"name": "get_stock_quote",
                  "arguments": json.dumps({"code": "000001", "market": market})}}
                 for i, market in enumerate(("sh", "sz"))]
        self.rounds = [[{"tool_calls": calls}], [{"content": "对照 [来源: get_stock_quote#2]"}]]
        with patch.object(chat, "execute_tool", side_effect=['{"price":3000}', '{"price":10}']), \
             patch.object(chat, "_build_stock_meta", return_value={"type": "general"}) as card:
            frames = [s async for s in chat.chat_agent_stream("比较两地行情")]
        steps = [json.loads(s[6:])["research_step"] for s in frames if s.startswith('data: {"research_step"')]
        self.assertEqual([s["ref"] for s in steps], ["get_stock_quote#1", "get_stock_quote#2"])
        self.assertIn("SH 000001", steps[0]["label"])
        self.assertIn("SZ 000001", steps[1]["label"])
        for step, msg in zip(steps, self.requests[1]["messages"][-2:]):
            self.assertIn("[来源: " + step["ref"] + "]", msg["content"])
        self.assertFalse(card.call_args.args[0].get("code"))

    async def test_failed_source_cannot_receive_a_pass_badge(self):
        self.rounds = [[{"tool_calls": [{"index": 0, "id": "a", "function": {
            "name": "get_market_overview", "arguments": "{}"}}]}],
            [{"content": "市场数据 [来源: get_market_overview#1]"}]]
        with patch.object(chat, "execute_tool", return_value='{"error":"查询失败"}'), \
             patch.object(chat, "_self_check", return_value={"checked": True, "verdict": "pass"}):
            frames = [s async for s in chat.chat_agent_stream("看看市场")]
        meta = json.loads(frames[-1].split("__meta__")[1])
        self.assertFalse(meta["verification"]["checked"])
        self.assertIn("复核", meta["verification"]["reason"])

    def test_only_one_successful_stock_can_attach_a_card(self):
        steps = []
        chat._trace_tool(steps, "get_stock_quote", {"code": "600001"}, '{"price":10}')
        self.assertEqual(chat._single_stock(steps)["market"], "sh")
        chat._trace_tool(steps, "get_financial_data", {"code": "000001"}, '{"found":false}')
        self.assertFalse(chat._single_stock(steps))

    async def test_interruption_never_persists_partial_text(self):
        self.rounds = [[{"content": "未写完"}, ConnectionError("断开")]]
        frames = [f async for f in chat.chat_agent_stream("你好")]
        self.assertFalse(any(f.startswith(":__meta__") for f in frames))
        self.assertTrue(any('"error"' in f for f in frames))

    async def test_token_limit_is_not_a_completed_report_even_with_done_marker(self):
        async def limited():
            yield b'data: {"choices":[{"delta":{"content":"partial"},"finish_reason":"length"}]}'
            yield b'data: [DONE]'

        self.aiter_lines = limited
        frames = [f async for f in chat.chat_agent_stream("分析")]
        self.assertIn('"error"', "".join(frames))
        self.assertNotIn(":__meta__", "".join(frames))

    async def test_complete_review_replaces_fixed_report_without_another_call(self):
        sections = ["综合判断", "日线", "周线", "月线", "技术面", "基本面", "风险提示"]
        revised = "\n\n".join("## " + title + "\n核对结果" for title in sections) + "\n\n> 不构成任何投资建议。"
        review = {"checked": True, "verdict": "revise", "revised_reply": revised}
        self.rounds = [[{"content": "原稿"}]]
        evidence = {"day": {"last_date": "2026-03-12"}, "week": {}, "month": {}}
        with patch.object(chat, "prepare_report", return_value={"evidence": evidence}), \
             patch.object(chat, "_self_check", return_value=review):
            frames = [f async for f in chat.chat_agent_stream("分析", report={"code": "000001", "market": "sz"})]
        chat.requests.post.assert_not_called()
        meta = json.loads(frames[-1].split("__meta__")[1])
        self.assertEqual(meta["full_reply"], revised)
        self.assertTrue(meta["verification"]["revised"])

    def test_truncated_review_or_rewrite_is_never_accepted(self):
        choice = {"finish_reason": "length", "message": {"content": '{"verdict":"pass","issues":[]}'}}
        with patch.object(chat, "SELF_CHECK_ENABLED", True), patch.object(chat.requests, "post") as post:
            post.return_value.json.return_value = {"choices": [choice]}
            self.assertFalse(chat._self_check("原稿" * 200, "依据")["checked"])
            self.assertEqual(chat._revise_once([], "原稿", {}, fixed_report=True), "")

    def test_incomplete_review_requires_the_bounded_rewrite(self):
        with patch.object(chat.requests, "post") as post:
            post.return_value.json.return_value = {"choices": [{"message": {"content": "完整修订稿"}}]}
            result = chat._revise_once([], "原稿", {"revised_reply": "## 综合判断\n不构成任何投资建议。"},
                                       fixed_report=True)
        post.assert_called_once()
        self.assertEqual(result, "完整修订稿")

    async def test_report_stream_uses_one_draft_and_checks_the_same_evidence(self):
        self.rounds = [[{"content": "综合分析"}]]
        evidence = {"day": {"last_date": "2026-03-12"}, "week": {}, "month": {}}
        with patch.object(chat, "prepare_report", return_value={"evidence": evidence}), \
             patch.object(chat, "_self_check", return_value={"checked": False}) as review:
            frames = [f async for f in chat.chat_agent_stream("分析", report={"market": "sz", "code": "000001"},
                      conversation_history=[{"role": "user", "content": "旧持仓金额"}])]
        self.assertNotIn("旧持仓金额", str(self.requests))
        self.assertEqual(len(self.requests), 1)
        self.assertNotIn("tools", self.requests[0])
        self.assertIn("## 月线", self.requests[0]["messages"][0]["content"])
        self.assertEqual(json.loads(review.call_args.args[1]), evidence)
        self.assertEqual(json.loads(frames[-1].split("__meta__")[1])["evidence"], evidence)

    async def test_followup_can_distinguish_old_snapshot_from_live_quotes(self):
        self.rounds = [[{"content": "据原报告，样本收盘为 11.06。"}]]
        history = [{"role": "assistant", "content": "周线报告"}]
        saved = {"market": "sz", "code": "000001", "week": {"recent_5": [{"date": "2025-06-06", "close": 11.06}]}}
        async for _ in chat.chat_agent_stream("原报告那周收盘多少？", history, prior_evidence=saved):
            pass
        prompt = self.requests[0]["messages"][0]["content"]
        for value in ("原报告", "历史", "2025-06-06", "11.06"):
            self.assertIn(value, prompt)
        self.assertIn("tools", self.requests[0])
        self.assertEqual(history[0]["content"], "周线报告")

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
