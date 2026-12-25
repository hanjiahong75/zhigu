"""知股 - AI投研助手 FastAPI Backend."""
from fastapi import FastAPI
from contextlib import asynccontextmanager
from fastapi.middleware.cors import CORSMiddleware
from .api.routes import router
from .models.database import init_db
from .config import APP_TITLE, APP_VERSION, CORS_ORIGINS
from .services.quote_poller import get_quote_poller
from .services.signal_monitor import get_signal_monitor
from .services.auth_service import SECRET_KEY
import asyncio

@asynccontextmanager
async def lifespan(app: FastAPI):
    if not SECRET_KEY or SECRET_KEY == "zhigu-jwt-secret-change-in-production":
        raise RuntimeError(
            "未配置 JWT_SECRET_KEY，服务拒绝启动。请在 backend/.env 添加强随机密钥，例如：\n"
            'JWT_SECRET_KEY=$(python -c "import secrets;print(secrets.token_urlsafe(48))")'
        )
    init_db()
    poller = get_quote_poller()
    poller.start()
    monitor = get_signal_monitor()
    monitor.start()

    async def _warmup():
        """Prefetch slow first-load endpoints so the first visitor hits a warm cache."""
        try:
            from .services.stock_data import (
                get_fund_recommendations, get_news, get_market_indices,
            )
            from .services.global_data import get_global_indices
            await asyncio.to_thread(get_fund_recommendations)
            await asyncio.to_thread(get_news, 1, 20)
            await asyncio.to_thread(get_global_indices)
            await asyncio.to_thread(get_market_indices)
        except Exception:
            pass

    asyncio.create_task(_warmup())
    try:
        yield
    finally:
        await poller.stop()
        await monitor.stop()


app = FastAPI(title=APP_TITLE, version=APP_VERSION, lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(router)

@app.get("/")
def root():
    return {"app": APP_TITLE, "version": APP_VERSION}
