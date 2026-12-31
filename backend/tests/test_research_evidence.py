"""Offline research exercise. All prices and source responses are fictional."""
import json
import unittest
from unittest.mock import patch

from app.services import agent_tools, chat_service, research, stock_data


async def sample_report(daily_peer=10.8, weekly_peer=10.8, chart=None):
    def bar(date, close):
        return {"date": date, "close": close, "volume": 100, "source": "东方财富"}

    day = [bar(f"2025-06-{n}", p) for n, p in enumerate([10, 10.2, 10.1, 10.5, 10.8], 16)]
    week = [bar("2025-" + d, p) for d, p in zip(
        ["05-23", "05-30", "06-06", "06-13", "06-20"], [10, 10.5, 11, 11.5, 12])]

    def primary(code, market, klt, limit):
        return {"101": day, "102": week, "103": []}[klt]

    def peer(symbol, scale, limit):
        price = {"240": daily_peer, "1200": weekly_peer}[scale]
        return [{"date": "2025-06-20", "close": price}] if price else []

    # Keep real tool execution and verification, bypassing the shared market-data cache.
    with patch.object(agent_tools, "SessionLocal"), \
         patch.object(agent_tools, "get_kline_data", side_effect=lambda c, m, n, k: primary(c, m, k, n)), \
         patch.object(agent_tools, "verify_kline_consistency", stock_data.verify_kline_consistency.__wrapped__), \
         patch.object(stock_data, "_fetch_em_latest", side_effect=primary), \
         patch.object(stock_data, "_fetch_sina_kline", side_effect=peer), \
         patch.object(stock_data, "KLINE_TOLERANCE_PCT", 0.5), \
         patch.object(research, "get_kline_data", return_value=day if chart is None else chart), \
         patch.object(research, "get_realtime_quote", return_value=None), \
         patch.object(research, "get_stock_financials", return_value={"supported": False, "periods": []}):
        return await research.prepare_report("000000", "sz")


class ResearchEvidenceTests(unittest.IsolatedAsyncioTestCase):
    async def test_report_window_uses_exact_endpoints_and_preserves_original_volumes(self):
        evidence = (await sample_report(weekly_peer=12))["evidence"]
        prepared = json.loads(research.report_inputs(evidence))
        self.assertEqual(prepared["week"]["window"], {
            "start": "2025-05-23", "end": "2025-06-20", "start_close": 10, "end_close": 12, "change_pct": 20,
        })
        self.assertNotIn("volume", prepared["week"]["recent_5"][-1])
        self.assertEqual(evidence["week"]["recent_5"][-1]["volume"], 100)
        self.assertEqual(prepared["day"]["recent_5"][-1]["volume"], 100)
        self.assertNotIn("window", prepared["month"])

    async def test_mixed_periods_preserve_observations_and_limit_inference(self):
        data = (await sample_report())["evidence"]
        self.assertEqual(data["day"]["data_quality"]["verdict"], "一致")
        self.assertEqual([b["close"] for b in data["day"]["recent_5"]], [10, 10.2, 10.1, 10.5, 10.8])
        quality = data["week"]["data_quality"]
        self.assertEqual([s["close"] for s in quality["sources"]], [12, 10.8])
        self.assertEqual(quality["max_deviation_pct"], 10)
        self.assertEqual(quality["verdict"], "冲突")
        self.assertIsNone(quality["preferred"])
        self.assertEqual(data["month"], {"error": "暂无数据"})

    async def test_conflict_stream_emits_one_data_summary_without_model_or_critic(self):
        report = await sample_report()
        with patch.object(chat_service, "DEEPSEEK_API_KEY", "offline"), \
             patch.object(chat_service, "prepare_report", return_value=report), \
             patch.object(chat_service.requests.AsyncSession, "stream") as stream, \
             patch.object(chat_service, "_self_check") as review:
            frames = [f async for f in chat_service.chat_agent_stream(
                "多周期投研报告", report={"code": "000000", "market": "sz"})]
        stream.assert_not_called()
        review.assert_not_called()
        steps = [json.loads(f[6:])["research_step"] for f in frames if f.startswith('data: {"research_step"')]
        self.assertEqual([(s["label"], s["state"]) for s in steps[1:4]],
                         [("日线", "ok"), ("周线", "conflict"), ("月线", "empty")])
        meta = json.loads(frames[-1].split("__meta__")[1])
        self.assertEqual(meta["evidence"]["mode"], "data_only")
        self.assertFalse(meta["verification"]["checked"])
        self.assertEqual(frames[-2], "data: [DONE]\n\n")
        self.assertEqual(json.loads(frames[-3][6:])["choices"][0]["delta"]["content"], meta["full_reply"])
        for fact in ("+8.00%", "东方财富 12", "新浪财经 10.8", "暂不判断走势", "暂无行情"):
            self.assertIn(fact, meta["full_reply"])

    async def test_missing_peer_does_not_block_normal_report(self):
        data = (await sample_report(daily_peer=None, weekly_peer=12))["evidence"]
        self.assertEqual(data["day"]["data_quality"]["verdict"], "未校验")
        self.assertEqual(research.conflict_summary(data), "")

    async def test_conflicting_daily_data_or_changed_chart_never_supplies_indicators(self):
        for report in (await sample_report(daily_peer=12),
                       await sample_report(chart=[{"date": "2025-06-20", "close": 11}] * 5)):
            self.assertIsNone(report["kline"])
            self.assertIsNone(report["indicators"])
            self.assertEqual(report["evidence"]["daily_indicators"], {})

    def test_stale_sample_keeps_prices_but_loses_checked_status(self):
        sources = [{"name": "eastmoney", "last_date": "2025-06-20", "close": 10},
                   {"name": "sina", "last_date": "2025-06-20", "close": 10.01}]
        raw = {"last_date": "2025-06-20", "source": "东方财富", "latest_close": 10.01,
               "data_quality": {"checked": True, "verdict": "一致", "sources": sources}}
        with patch.object(research, "execute_tool", return_value=json.dumps(raw)):
            result = research._period("000000", "sz", "101")["data_quality"]
        self.assertFalse(result["checked"])
        self.assertEqual(result["sources"], sources)
