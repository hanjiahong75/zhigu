"""在 backend 目录运行 python -m tests.defense_smoke。仅使用临时数据。"""
import asyncio
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
from threading import Thread
from unittest.mock import patch

import uvicorn
from sqlalchemy import create_engine, event
from sqlalchemy.engine import URL


def run(directory):
    os.environ.update(JWT_SECRET_KEY=secrets.token_urlsafe(48), DEEPSEEK_API_KEY="offline",
                      PYTHON_DOTENV_DISABLED="1", CHROMA_DB_PATH=str(directory / "chroma"))
    from app.models import database

    engine = create_engine(URL.create("sqlite", database=str(directory / "sample.db")),
                           connect_args={"check_same_thread": False})
    event.listen(engine, "connect", database._sqlite_pragmas)
    database.engine = engine
    database.SessionLocal.configure(bind=engine)

    from app.api import routes
    from app.main import app
    from app.services import chat_service
    from tests.test_research_evidence import sample_report

    database.init_db()
    report = asyncio.run(sample_report(chart=[]))
    report["stock_name"] = "示例科技"
    stock = {"market": "sz", "code": "000000", "name": report["stock_name"]}
    quote = {**stock, "price": 10.8, "pre_close": 10.5, "change_pct": 2.86, "change_amount": 0.3,
             "open": 10.5, "low": 10.4, "high": 10.9, "volume": 100, "amount": 1080,
             "as_of": "2025-06-20T07:00:00Z", "source": "离线样本"}
    bars = [{**bar, "open": bar["close"], "high": bar["close"] + .1, "low": bar["close"] - .1,
             "volume": 100} for bar in report["evidence"]["day"]["recent_5"]]

    # 复用双源冲突样本。保留真实的登录、流式响应、报告入库和盯盘注册。
    async def prepared(code, market):
        assert (code, market) == (stock["code"], stock["market"])
        return report

    routes.search_stocks = lambda keyword: [stock] if keyword in (stock["name"], stock["code"]) else []
    routes.get_market_indices = routes.get_global_indices = lambda: []
    routes._get_cached_quote = lambda code, market: quote
    routes.get_batch_quotes = lambda codes: {"sz:000000": quote}
    routes.get_kline_data = lambda code, market, days, klt: bars
    chat_service.prepare_report = prepared

    # 不启动生产环境的行情轮询、预热或自主分析。
    config = uvicorn.Config(app, lifespan="off", log_level="warning", access_log=False)
    server = uvicorn.Server(config)
    frontend = Path(__file__).resolve().parents[2] / "frontend"
    with socket.socket() as listener, patch.object(chat_service.requests.AsyncSession, "stream",
                                                   side_effect=AssertionError("验收禁止访问模型")) as model:
        listener.bind(("127.0.0.1", 0))
        thread = Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
        thread.start()
        try:
            subprocess.run(["node", "tests/defense-smoke.mjs", str(listener.getsockname()[1])],
                           cwd=frontend, check=True, timeout=120)
            model.assert_not_called()
        finally:
            server.should_exit = True
            thread.join(timeout=8)
            engine.dispose()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="zhigu-") as folder:
        run(Path(folder))
