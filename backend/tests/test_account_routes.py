"""覆盖账号边界和旧版 SQLite 自选表迁移，不调用行情或模型。"""
import unittest
from unittest.mock import patch

from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.api import routes
from app.models import database
from app.models.stock import ChatThread, ChatThreadWatch, User, WatchlistItem


class AccountRoutesTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        engine = create_engine("sqlite://")
        self.addCleanup(engine.dispose)
        with engine.begin() as conn:
            conn.exec_driver_sql("""CREATE TABLE watchlist (
                id INTEGER PRIMARY KEY, code TEXT UNIQUE, name TEXT, market TEXT,
                added_at DATETIME DEFAULT CURRENT_TIMESTAMP, is_active BOOLEAN)""")
            conn.exec_driver_sql("""INSERT INTO watchlist (id, code, name, market, is_active)
                VALUES (7, '000001', '旧自选', 'sz', 1)""")
        with patch.object(database, "engine", engine):
            database.init_db()
            database.init_db()
        self.db = self.enterContext(Session(engine))
        self.a = User(username="a", password_hash="unused")
        self.b = User(username="b", password_hash="unused")
        self.db.add_all([self.a, self.b])
        self.db.commit()

    def test_watchlist_isolation_and_migration(self):
        for user in (self.a, self.b):
            self.assertEqual(routes.api_watchlist(self.db, user), [])
            for market in ("sh", "sz"):
                routes.api_add_watchlist("000001", user.username, market, self.db, user)
        routes.api_remove_watchlist("000001", "sz", self.db, self.a)
        self.assertEqual([i["market"] for i in routes.api_watchlist(self.db, self.a)], ["sh"])
        self.assertCountEqual([i["market"] for i in routes.api_watchlist(self.db, self.b)], ["sh", "sz"])
        old = self.db.get(WatchlistItem, 7)
        self.assertEqual((old.user_id, old.name, old.is_active), (None, "旧自选", True))

    async def test_other_and_unowned_threads_are_inaccessible(self):
        self.db.add_all([ChatThread(id="old"), ChatThread(id="a", user_id=self.a.id),
                         ChatThreadWatch(thread_id="a", market="sh", code="600000")])
        self.db.commit()
        self.assertEqual(routes.api_chat_threads(self.db, self.b), [])
        for tid in ("old", "a"):
            for action in (routes.api_chat_thread_messages, routes.api_chat_thread_delete, routes.api_thread_watches):
                with self.assertRaises(HTTPException) as err:
                    action(tid, self.db, self.b)
                self.assertEqual(err.exception.status_code, 404)
            with self.assertRaises(HTTPException) as err:
                await routes.api_chat(routes.ChatRequest(message="测试", thread_id=tid), self.db, self.b)
            self.assertEqual(err.exception.status_code, 404)
        self.assertEqual(self.db.query(ChatThreadWatch).count(), 1)
        routes.api_chat_thread_delete("a", self.db, self.a)
        self.assertEqual(self.db.query(ChatThreadWatch).count(), 0)
        self.assertIsNotNone(self.db.get(ChatThread, "old"))
