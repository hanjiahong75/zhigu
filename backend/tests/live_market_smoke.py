"""在 backend 下运行 python -m tests.live_market_smoke，只取公开行情，使用临时数据库。"""

import asyncio
import json
import os
import tempfile
import time
from contextlib import aclosing
from pathlib import Path

from sqlalchemy import create_engine, event
from sqlalchemy.engine import URL


async def check():
    from app.api.routes import api_quotes_stream
    from app.models.database import SessionLocal
    from app.models.stock import ChatMessage, ChatThread, ConclusionVersion, User
    from app.services import signal_monitor as live, watch_service
    from app.services.quote_poller import get_quote_poller

    with SessionLocal.begin() as db:
        db.add_all(User(id=i, username=f"sample{i}", password_hash="unused") for i in (1, 2))
        db.add(ChatThread(id="sample", user_id=1))
    watch_service.register_watch("sample", "000001", "sz", "平安银行")
    poller = get_quote_poller()
    monitor = live.get_signal_monitor()
    hub = live.get_signal_hub()
    queue = hub.subscribe(1)
    other = hub.subscribe(2)
    keys = ("sh:000001", "sz:000001")
    timestamps = {key: set() for key in keys}
    in_session = live.is_trading_hours()
    start = time.monotonic()
    response = await api_quotes_stream(",".join(keys), 5)
    poller.start()
    try:
        async with aclosing(response.body_iterator) as stream:
            await anext(stream)  # 跳过连接时的缓存，只考察新轮询。
            for _ in range(4 if in_session else 1):
                frame = await anext(stream)
                if not frame.startswith("data: "):
                    raise RuntimeError("行情等待超时，只收到心跳")
                quotes = json.loads(frame[6:])["quotes"]
                batch = {f"{q['market']}:{q['code']}": q for q in quotes}
                if set(batch) != set(keys) or len(quotes) != len(keys):
                    raise RuntimeError("沪深同码标的缺失或重复")
                for key, quote in batch.items():
                    if live._fresh_quote(quote):
                        timestamps[key].add(quote["as_of"])
                    print(f"{time.monotonic() - start:.2f} 秒  {key}  {quote['name']}  {quote.get('as_of')}")
        if poller._queues or poller._codes:
            raise RuntimeError("行情订阅未释放")
        await monitor._tick()
        if queue.empty() or not queue.get_nowait()["signals"] or not other.empty():
            raise RuntimeError("未收到策略信号")
        with SessionLocal() as db:
            versions = db.query(ConclusionVersion).count()
            if db.query(ChatMessage).count():
                raise RuntimeError("主动提醒进入了聊天记录")
        if not in_session or not live.is_trading_hours():
            if not live.is_trading_hours() and versions:
                raise RuntimeError("休市期间产生了自动提醒")
            print("行情与信号链路通过。未覆盖完整交易时段采样，不计入盘中验收。")
            return
        if any(len(times) < 2 for times in timestamps.values()):
            raise RuntimeError("未观察到两市报价时间推进，请检查休市、停牌或数据延迟")
        if versions != 1 or queue.empty() or queue.get_nowait()["type"] != "advice":
            raise RuntimeError("首次盯盘结论未按预期入库和推送")
        await monitor._tick()
        if queue.empty() or queue.get_nowait()["type"] != "signals" or not other.empty():
            raise RuntimeError("第二轮信号推送或账号隔离异常")
        with SessionLocal() as db:
            if db.query(ChatMessage).count() or db.query(ConclusionVersion).count() != 1 or not queue.empty():
                raise RuntimeError("出现额外提醒，请核对是否发生新异动或重复推送")
        print("盘中验收通过。两市报价时间均已推进，两轮信号只产生一次提醒，未进入对话或其他账号。")
    finally:
        hub.unsubscribe(queue)
        hub.unsubscribe(other)
        await poller.stop()


def run(directory):
    os.environ.update(PYTHON_DOTENV_DISABLED="1", DEEPSEEK_API_KEY="", DEEP_ANALYSIS_ENABLED="0",
                      CHROMA_DB_PATH=str(directory / "chroma"))
    from app.models import database

    engine = create_engine(URL.create("sqlite", database=str(directory / "session.db")),
                           connect_args={"check_same_thread": False})
    event.listen(engine, "connect", database._sqlite_pragmas)
    database.engine = engine
    database.SessionLocal.configure(bind=engine)
    try:
        database.init_db()
        asyncio.run(check())
    finally:
        engine.dispose()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="zhigu-live-") as folder:
        run(Path(folder))
