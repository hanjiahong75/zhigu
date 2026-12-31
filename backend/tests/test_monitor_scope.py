"""Exercise the live board with an isolated SQLite database and no network."""

import datetime as dt
import unittest
from unittest.mock import patch

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.models.database import Base
from app.models.stock import ChatMessage, ChatThread, ConclusionVersion, WatchlistItem
from app.services import signal_monitor as live, watch_service as watches
from app.utils.time import iso_utc


class MonitorScopeTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        engine = create_engine("sqlite://", poolclass=StaticPool,
                               connect_args={"check_same_thread": False})
        self.addCleanup(engine.dispose)
        Base.metadata.create_all(engine)
        self.db = sessionmaker(bind=engine)
        for module in (live, watches):
            self.enterContext(patch.object(module, "SessionLocal", self.db))
        self.hub = live.SignalHub()
        self.enterContext(patch.object(live, "_hub", self.hub))
        self.enterContext(patch.object(live, "is_trading_hours", return_value=True))
        self.enterContext(patch.object(live, "compute_signal", side_effect=lambda c, m, _, n: {
            "code": c, "market": m, "rating": "强烈买入", "name": n, "score": 0.8,
        }))
        self.enterContext(patch.object(live, "get_batch_quotes", side_effect=lambda keys: {
            key: {"price": 10 if key.startswith("sz:") else 20, "as_of": iso_utc(dt.datetime.now(dt.timezone.utc))}
            for key in keys
        }))
        self.agent = self.enterContext(patch.object(live, "_run_agent_sync",
                                                    return_value={"reply": "深度结果"}))
        self.polish = self.enterContext(patch.object(watches, "_polish_advice", return_value="润色"))
        self.monitor = live.SignalMonitor()
        with self.db.begin() as db:
            db.add_all([ChatThread(id="a", user_id=1), ChatThread(id="b", user_id=2),
                        ChatThread(id="legacy"), WatchlistItem(code="000003", market="sz", name="旧"),
                        WatchlistItem(user_id=1, code="000001", market="fund", name="基金"),
                        WatchlistItem(user_id=2, code="000002", market="sz", name="仅乙可见")])
        for thread, name in (("a", "甲"), ("b", "乙"), ("legacy", "旧")):
            watches.register_watch(thread, "000001", "sz", name)
        watches.register_watch("a", "000001", "sh", "指数")

    async def test_failed_recalculation_clears_scores_and_cannot_trigger_advice(self):
        queue = self.hub.subscribe(1, deep=True)
        with patch.object(live, "is_trading_hours", return_value=False):
            await self.monitor._tick()
        self.assertTrue(queue.get_nowait()["signals"])
        with patch.object(live, "compute_signal", return_value={"error": "无行情"}):
            await self.monitor._tick()
        self.assertEqual(queue.get_nowait()["signals"], [])
        self.assertFalse(self.monitor.cached(1))
        self.assertFalse(watches.list_conclusions("000001", "sz", 1))
        self.agent.assert_not_called()

    async def test_only_current_quotes_can_trigger_automatic_advice(self):
        self.hub.subscribe(1, deep=True)
        old = iso_utc(dt.datetime.now(dt.timezone.utc) - dt.timedelta(minutes=10))
        for timestamp in (None, "未知", old):
            with patch.object(live, "get_batch_quotes", side_effect=lambda keys: {
                    k: {"price": 10, "as_of": timestamp} for k in keys}):
                await self.monitor._tick()
        self.agent.assert_not_called()
        with self.db() as db:
            self.assertEqual(db.query(ConclusionVersion).count(), 0)

    async def test_repeated_ticks_do_not_duplicate_alerts_or_write_to_chat(self):
        await self.monitor._tick()
        await self.monitor._tick()
        with self.db() as db:
            self.assertEqual(db.query(ConclusionVersion).count(), 3)
            self.assertEqual(db.query(ChatMessage).count(), 0)

    async def test_private_cache_and_delivery(self):
        a, b = self.hub.subscribe(1), self.hub.subscribe(2)
        await self.monitor._tick()
        self.assertEqual({s["name"] for s in a.get_nowait()["signals"]}, {"甲", "指数"})
        self.assertEqual({s["name"] for s in b.get_nowait()["signals"]}, {"乙", "仅乙可见"})
        self.assertEqual([a.get_nowait()["thread_id"] for _ in range(2)], ["a", "a"])
        self.assertEqual(b.get_nowait()["thread_id"], "b")
        self.assertTrue(a.empty() and b.empty())
        self.assertEqual(self.monitor.cached(1, ["sz:000001"])[0]["name"], "甲")
        self.assertFalse(self.monitor.cached(2, ["sh:000001"]))
        self.assertFalse(self.monitor.cached(3))
        self.agent.assert_not_called()
        self.polish.assert_not_called()
        with self.db() as db:
            self.assertEqual(db.query(ConclusionVersion).count(), 3)
            self.assertEqual(db.query(ChatMessage).count(), 0)

    async def test_refresh_history_diff_and_removal(self):
        a, b = self.hub.subscribe(1), self.hub.subscribe(2)
        for thread, market in (("a", "sh"), ("b", "sz"), ("a", "sz"), ("a", "sh")):
            self.assertTrue((await self.monitor.refresh_now(thread, "000001", market))["ok"])
        self.assertEqual([a.get_nowait()["market"] for _ in range(3)], ["sh", "sz", "sh"])
        self.assertEqual(b.get_nowait()["thread_id"], "b")
        self.assertTrue(a.empty() and b.empty())
        self.assertTrue(watches.diff_conclusions("000001", "sh", 1)["has_previous"])
        self.assertFalse(watches.diff_conclusions("000001", "sh", 2)["found"])
        self.assertFalse(watches.diff_conclusions("000001", "sz", 1)["has_previous"])
        self.assertTrue(watches.delete_watch("a", "000001", "sh"))
        self.assertIn("error", await self.monitor.refresh_now("a", "000001", "sh"))
        self.assertEqual(watches.list_watches("a")[0]["last_price"], 10)
        await self.monitor._tick()
        self.assertFalse(self.monitor.cached(1, ["sh:000001"]))
        self.polish.assert_not_called()

    @patch.object(live, "DEEP_ANALYSIS_ENABLED", True)
    async def test_deep_requires_active_owner_subscription(self):
        self.hub.subscribe(2)
        deep = self.hub.subscribe(2, deep=True)
        await self.monitor._tick()
        self.agent.assert_called_once()
        self.assertEqual(self.agent.call_args.args[1:], ("b", 2))
        self.assertEqual(watches.list_watches("b")[0]["last_advice"], "深度结果")
        self.hub.unsubscribe(deep)
        self.assertFalse(self.hub.deep_enabled(2))
        self.polish.assert_not_called()

    @patch.object(live, "DEEP_ANALYSIS_ENABLED", False)
    async def test_server_disable_overrides_client(self):
        self.hub.subscribe(1, deep=True)
        await self.monitor._tick()
        await self.monitor.refresh_now("a", "000001", "sz")
        self.agent.assert_not_called()
        self.polish.assert_not_called()

    @patch.object(live, "DEEP_ANALYSIS_ENABLED", True)
    async def test_removed_watch_cannot_write_to_reused_id(self):
        def replace(*_):
            watches.delete_watch("a", "000001", "sh")
            watches.register_watch("b", "000001", "sh", "另一账号")
            return "甲的报告"

        self.hub.subscribe(1, deep=True)
        self.polish.side_effect = replace
        result = await self.monitor.refresh_now("a", "000001", "sh")
        self.assertIn("error", result)
        self.assertFalse(watches.list_conclusions("000001", "sh", 1))
        self.assertTrue(all(not item["last_advice"] for item in watches.list_watches("b")))
