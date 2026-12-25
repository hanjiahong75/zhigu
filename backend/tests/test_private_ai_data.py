"""Account boundaries in AI services. All data stores and embeddings are local fixtures."""
import json
import unittest
from unittest.mock import patch

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.models.database import Base
from app.models.stock import AnalysisCache, InvestmentSummary, WatchlistItem
from app.services import agent_tools, memory, portfolio_service, retrieval, summarizer, user_profile_service


class PrivateDataTests(unittest.TestCase):
    def setUp(self):
        engine = create_engine("sqlite://")
        self.addCleanup(engine.dispose)
        Base.metadata.create_all(engine)
        sessions = sessionmaker(bind=engine)
        self.db = self.enterContext(sessions())
        for module in (agent_tools, retrieval, summarizer):
            self.enterContext(patch.object(module, "SessionLocal", sessions))

    def test_tools_ignore_model_supplied_user_id(self):
        for owner in (None, 1, 2):
            self.db.add(WatchlistItem(user_id=owner, code="600000", market="sh", name=f"自选{owner}"))
        self.db.commit()
        for owner in (1, 2):
            user_profile_service.update_profile(self.db, owner, focus_stocks=f"关注{owner}")
            portfolio_service.save_portfolio_items(
                self.db, [{"stock_name": f"基金{owner}", "stock_code": "000001"}], user_id=owner)
        args = {"user_id": 1}
        stocks = json.loads(agent_tools.execute_tool("get_watchlist", args, user_id=2))["stocks"]
        self.assertEqual([s["name"] for s in stocks], ["自选2"])
        holdings = json.loads(agent_tools.execute_tool("get_portfolio", args, user_id=2))["items"]
        self.assertEqual([h["name"] for h in holdings], ["基金2"])
        self.assertIn("关注2", user_profile_service.build_profile_context(self.db, 2))
        portfolio_service.delete_portfolio(self.db, 2)
        self.assertIn("基金1", portfolio_service.build_portfolio_context(self.db, 1))
        self.assertFalse(portfolio_service.build_portfolio_context(self.db, 2))
        for name in ("get_watchlist", "get_portfolio", "get_portfolio_risk", "retrieve_stock_memories"):
            self.assertIn("error", json.loads(agent_tools.execute_tool(name, args)))

    def test_same_stock_summary_and_analysis_counts(self):
        for owner in (None, 1, 2):
            self.db.add(AnalysisCache(user_id=owner, stock_code="600000", content=f"分析{owner}"))
        self.db.commit()
        with patch.object(summarizer, "SUMMARY_INTERVAL", 2):
            self.assertFalse(summarizer.should_summarize("600000", user_id=2))
        rows = summarizer._get_recent_analyses("600000", 10, user_id=2)
        self.assertEqual([r["content"] for r in rows], ["分析2"])
        summarizer._save_summary("600000", "测试", "个人摘要", 1, user_id=1)
        self.assertEqual(self.db.query(InvestmentSummary).one().user_id, 1)
        with patch.object(retrieval, "_chroma_build_context", return_value="") as vector_search:
            context = retrieval.build_context_prompt("600000", user_id=2)
            vector_search.assert_called_once_with("600000", "", 5, user_id=2)
            self.assertNotIn("个人摘要", context)
            self.assertIn("1 次分析", context)
            self.assertFalse(retrieval.build_context_prompt("600000"))

    def test_vector_search_fallback_count_and_delete(self):
        client = memory.chromadb.EphemeralClient(settings=memory.ChromaSettings(anonymized_telemetry=False))
        collection = client.create_collection("test-private-memories")
        self.addCleanup(client.delete_collection, collection.name)
        self.enterContext(patch.object(memory, "_get_collection", return_value=collection))
        self.enterContext(patch.object(memory, "_embed", return_value=[1.0, 0.0]))
        collection.add(ids=["old"], embeddings=[[1.0, 0.0]], metadatas=[{"stock_code": "600000"}])
        for owner in (1, 2):
            for code in ("600000", "600001"):
                memory.store_memory(code, "测试", f"提问{owner}", "内容", memory_id=code, user_id=owner)
        matches = memory.retrieve_memories("600000", "查询", user_id=2)
        self.assertEqual([m["stock_code"] for m in matches], ["600000", "600001"])
        self.assertEqual({m["user_message"] for m in matches}, {"提问2"})
        self.assertEqual(memory.delete_stock_memories("600000", user_id=2), 1)
        self.assertEqual(memory.get_memory_count(user_id=2), 1)
        self.assertEqual(memory.get_memory_count(user_id=1), 2)
        self.assertEqual(collection.count(), 4)
