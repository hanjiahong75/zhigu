from fastapi import APIRouter, Depends, HTTPException, Query, UploadFile, File, Request
from fastapi.responses import StreamingResponse
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from pydantic import BaseModel, ConfigDict, Field, model_validator
from datetime import date, datetime, timezone
from typing import Literal
from sqlalchemy.dialects.sqlite import insert
from sqlalchemy.orm import Session
from ..models.database import get_db, SessionLocal
from ..models.stock import WatchlistItem, AnalysisCache, ChatThread, ChatMessage, ChatThreadWatch, Portfolio, PortfolioItem, User, RecentResearch
from ..services.stock_data import (
    search_stocks, get_realtime_quote, get_batch_quotes, get_kline_data, get_market_indices, get_intraday,
    get_news, get_stock_news, search_funds, get_fund_nav, get_fund_recommendations, get_fund_holdings,
    get_global_indices, verify_kline_consistency, get_stock_industry,
)
from ..services.fund_data import FundDataError
from ..services.stock_financials import get_stock_financials, is_a_share
from ..services.ai_analysis import get_analysis, summarize_kline
from ..services.technical import calc_all_indicators
from ..services.signal_service import compute_signal
from ..services.watch_service import (
    register_watch, list_watches, delete_watch,
    list_conclusions, diff_conclusions,
)
from ..services.signal_monitor import get_signal_hub, get_signal_monitor
from ..services.retrieval import build_context_prompt
from ..services.memory import store_memory
from ..services.summarizer import should_summarize, generate_summary
from ..services.chat_service import generate_title, chat_agent, chat_agent_stream
from ..services.report_history import owned_reports, previous_report, report_comparison, report_snapshot
from ..services.auth_service import create_user, authenticate_user, update_profile as update_user_profile, change_password, get_user_by_id, create_access_token, decode_access_token
from ..services.user_profile_service import get_or_create_profile, update_profile, build_profile_context
from ..services.global_data import (
    get_global_quote, search_global_stocks, get_global_kline,
    get_global_indicators, get_global_indices as _get_global_indices,
)
from ..services.global_symbols import search_popular
from ..services.portfolio_service import (
    recognize_portfolio, remove_portfolio_item, holding_market, get_portfolio_with_prices, calc_portfolio_risk,
    build_portfolio_context, save_portfolio_items, delete_portfolio, calc_portfolio_diagnosis
)
from ..config import DEEPSEEK_API_KEY
from ..utils.time import iso_utc
import json
import uuid
import asyncio
import time

router = APIRouter(prefix='/api')
_security = HTTPBearer(auto_error=False)


def get_current_user(creds: HTTPAuthorizationCredentials = Depends(_security),
                     db: Session = Depends(get_db)) -> User:
    """从 Authorization: Bearer 解析 JWT 并返回当前用户，失败一律 401。"""
    if not creds or creds.scheme.lower() != "bearer":
        raise HTTPException(status_code=401, detail="未提供登录凭证，请先登录")
    payload = decode_access_token(creds.credentials)
    if not payload or "sub" not in payload:
        raise HTTPException(status_code=401, detail="登录凭证无效或已过期，请重新登录")
    user = db.query(User).filter(User.id == int(payload["sub"])).first()
    if not user:
        raise HTTPException(status_code=401, detail="用户不存在")
    return user


def _owned_thread(db: Session, thread_id: str, user_id: int) -> ChatThread:
    thread = db.query(ChatThread).filter_by(id=thread_id, user_id=user_id).first()
    if not thread:
        raise HTTPException(status_code=404, detail="对话不存在")
    return thread


# Simple in-memory cache for quotes (5s TTL)
_quote_simple_cache: dict = {}
_quote_simple_cache_ts: dict = {}

def _get_cached_quote(code: str, market: str):
    key = f"{code}:{market}"
    now = __import__("time").time()
    if key in _quote_simple_cache and _quote_simple_cache_ts.get(key, 0) > now - 5:
        return _quote_simple_cache[key]
    return None

def _set_cached_quote(code: str, market: str, data):
    key = f"{code}:{market}"
    _quote_simple_cache[key] = data
    _quote_simple_cache_ts[key] = __import__("time").time()




# --- Pydantic models ---
class ReportStock(BaseModel):
    code: str = Field(pattern=r"^[0-9]{6}$")
    market: Literal["sh", "sz"]


class RecentStock(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    code: str = Field(min_length=1, max_length=20)
    market: str = Field(min_length=1, max_length=10)
    name: str = Field(min_length=1, max_length=100)


class ChatRequest(BaseModel):
    message: str
    thread_id: str = ""


class PortfolioReport(BaseModel):
    kind: Literal["portfolio"]


class FundReport(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["fund"]
    code: str = Field(pattern=r"^[0-9]{6}$")


class NewsReport(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")
    kind: Literal["news"]
    title: str = Field(min_length=1, max_length=250)
    intro: str = Field(default="", max_length=600)
    source: str = Field(max_length=80)
    published_at: str | None = Field(default=None, max_length=40)


class StreamRequest(ChatRequest):
    report: NewsReport | FundReport | ReportStock | PortfolioReport | None = None


class WatchRequest(BaseModel):
    code: str
    market: str = "sz"
    name: str = ""


class RefreshRequest(BaseModel):
    code: str
    market: str

class PortfolioItemUpdate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, allow_inf_nan=False)

    id: int | None = Field(default=None, gt=0)
    stock_code: str = Field(default="", pattern=r"^([0-9]{6})?$")
    stock_name: str = Field(min_length=1, max_length=50)
    asset_type: Literal["stock", "etf", "fund"] = "fund"
    quantity: int = Field(default=0, ge=0, le=1_000_000_000)
    cost_price: float = Field(default=0, ge=0, lt=10_000_000)
    current_price: float = Field(default=0, ge=0, lt=10_000_000)
    holding_amount: float = Field(default=0, ge=0, lt=1e15)
    cost_amount: float = Field(default=0, ge=0, lt=1e15)
    daily_return: float | None = Field(default=None, gt=-1e15, lt=1e15)
    daily_date: date | None = None
    sector: str = Field(default="", max_length=50)

    @model_validator(mode="after")
    def check_holding(self):
        if self.asset_type == "fund":
            if self.holding_amount < 0.01 or self.cost_amount < 0.01:
                raise ValueError("请填写持有金额与持仓成本")
            if self.daily_return is not None and self.daily_date is None:
                raise ValueError("请核对基金收益对应日期")
            if self.daily_return is None:
                self.daily_date = None
            self.quantity = self.cost_price = self.current_price = 0
        else:
            prefixes = ("00", "30", "60", "68") if self.asset_type == "stock" else ("5", "15", "16")
            if not self.stock_code.startswith(prefixes):
                raise ValueError("请核对沪深股票或 ETF 代码")
            if not self.quantity or self.cost_price < 0.001 or self.current_price < 0.001:
                raise ValueError("请填写持有数量、单位成本和参考现价")
            self.daily_return = self.daily_date = None
            self.holding_amount = self.cost_amount = 0
        return self


class PortfolioUpdateRequest(BaseModel):
    items: list[PortfolioItemUpdate] = Field(min_length=1)


class UserProfileUpdate(BaseModel):
    investment_style: str | None = None
    risk_preference: str | None = None
    focus_industries: str | None = None
    focus_stocks: str | None = None


# --- Stock endpoints ---
@router.get('/search')
def api_search(keyword: str = Query(..., min_length=1)):
    keyword = keyword.strip()
    if not keyword:
        return {'results': []}
    results = search_stocks(keyword)  # A-shares
    # Also search global popular stocks (static list, instant)
    for mkt in ['kr', 'jp', 'us', 'hk']:
        try:
            for s in search_popular(keyword, mkt):
                results.append({
                    'code': s['code'], 'name': s['name'],
                    'market': mkt,
                })
        except Exception:
            pass
    # 同一代码可能同时属于上交所指数和深交所股票。
    seen = set()
    deduped = []
    for r in results:
        key = (r['code'], r.get('market'))
        if key not in seen:
            seen.add(key)
            deduped.append(r)
    term = keyword.casefold()
    deduped.sort(key=lambda r: term not in (r["code"].casefold(), r["name"].casefold()))
    return {'results': deduped[:20]}


@router.get('/indices')
def api_indices():
    indices = get_market_indices()
    return {'indices': indices}


@router.get('/global-indices')
async def api_global_indices():
    """Get global market indices grouped by country."""
    return get_global_indices()

@router.get('/financials')
def api_financials(code: str, market: str):
    return get_stock_financials(code, market)


@router.get('/stock-news')
def api_stock_news(code: str, market: str):
    if not is_a_share(code, market):
        return {"supported": False, "news": []}
    try:
        return {"supported": True, "news": get_stock_news(code, market.lower())}
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail="个股新闻源暂时不可用") from exc


@router.get('/news')
def api_news(page: int = Query(1, ge=1), limit: int = Query(20, ge=1, le=50)):
    try:
        return get_news(page, limit)
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail="市场资讯源暂时不可用") from exc


@router.get('/news/interests')
def api_news_interests(db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    """只返回匹配资讯需要的标的信息，不查询价格或返回持仓金额。"""
    symbols = {}

    def add(market, code, name, group):
        market = market.lower()
        key = (market, code or name)
        item = symbols.setdefault(key, {"code": code, "market": market, "name": name,
                                       "watchlist": False, "holding": False,
                                       "targeted": is_a_share(code, market)})
        item[group] = True

    for item in api_watchlist(db, current_user):
        add(item["market"], item["code"], item["name"], "watchlist")
    rows = db.query(PortfolioItem).join(Portfolio).filter(Portfolio.user_id == current_user.id)
    for row in rows:
        add(holding_market(row), row.stock_code or "", row.stock_name, "holding")
    return list(symbols.values())


def _fund_query(loader, *args):
    try:
        return loader(*args)
    except FundDataError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.get('/funds/search')
def api_fund_search(keyword: str = Query('', min_length=1, max_length=80)):
    return _fund_query(search_funds, keyword)


@router.get('/funds/nav')
def api_fund_nav(code: str = Query(..., pattern=r"^[0-9]{6}$")):
    return _fund_query(get_fund_nav, code)


@router.get('/funds/recommend')
def api_fund_recommend():
    return _fund_query(get_fund_recommendations)


@router.get('/funds/holdings')
def api_fund_holdings(code: str = Query(..., pattern=r"^[0-9]{6}$")):
    return get_fund_holdings(code)


@router.get('/stock-industry')
def api_stock_industry(code: str = Query(..., pattern=r"^(00|30|60|68)[0-9]{4}$")):
    return {"sector": get_stock_industry(code)}


@router.get('/quote')
def api_quote(code: str = Query(...), market: str = Query('sz'), allow_pre_close: bool = False):
    # Check cache first
    cached = _get_cached_quote(code, market)
    if cached is not None:
        return cached

    if allow_pre_close and market in ("sh", "sz"):
        key = f"{market}:{code}"
        price = get_batch_quotes([key], allow_pre_close=True).get(key)
        if not price:
            raise HTTPException(status_code=404, detail="暂未取得参考价格")
        return price

    quote = get_realtime_quote(code, market)
    if quote is None and "." in code:
        # Fallback to cached global indices for codes like "100.HSI"
        try:
            cached = get_global_indices()
            for group in cached:
                for idx in group["indices"]:
                    if idx["code"] == code:
                        p = idx["price"]
                        quote = {
                            "code": code, "name": idx["name"],
                            "price": p, "change_pct": idx["change_pct"], "change_amount": None,
                            "volume": None, "amount": None, "market": idx["market"],
                            "high": None, "low": None, "open": None, "pre_close": None,
                            "turnover": None, "source": "指数概览缓存", "as_of": idx.get("as_of"),
                        }
                        break
        except Exception:
            pass
    if quote is None:
        _set_cached_quote(code, market, None)
        raise HTTPException(status_code=404, detail='Stock not found')
    _set_cached_quote(code, market, quote)
    return quote


@router.get('/kline')
def api_kline(code: str = Query(...), market: str = Query('sz'), days: int = Query(60), klt: str = Query('101')):
    data = get_kline_data(code, market, days, klt)
    return {'kline': data}


@router.get('/kline/verify')
def api_kline_verify(code: str = Query(...), market: str = Query('sz'), klt: str = Query('101')):
    """Cross-source consistency verdict for the newest bar (L3: multi-source check)."""
    return verify_kline_consistency(code, market, klt)


@router.get("/intraday")
def api_intraday(code: str = Query(...), date: str = Query(""), klt: str = Query("5"), market: str = Query("sz")):
    data = get_intraday(code, date, klt, market)
    if not data:
        return {"bars": [], "date": date, "synthetic": False, "empty": True}
    fallback = data[0].get("fallback_date", "")
    return {"bars": data, "date": fallback or data[0]["time"][:10],
            "synthetic": False,
            "fallback_date": fallback}

@router.get('/indicators')
def api_indicators(code: str = Query(...), market: str = Query('sz'), days: int = Query(60), klt: str = Query('101')):
    kline = get_kline_data(code, market, days, klt)
    if not kline:
        raise HTTPException(status_code=404, detail='No K-line data')
    indicators = calc_all_indicators(kline)
    return {'kline': kline, 'indicators': indicators}


@router.get('/signal')
def api_signal(code: str = Query(...), market: str = Query('sz')):
    """Composite buy/sell signal for a stock (M3)."""
    return compute_signal(code, market)


@router.get('/analyze')
async def api_analyze(
    code: str = Query(...),
    market: str = Query('sz'),
    klt: str = Query('101'),
    user_message: str = Query(''),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    if not DEEPSEEK_API_KEY:
        raise HTTPException(status_code=400, detail='DeepSeek API key not configured')

    quote = get_realtime_quote(code, market)
    if quote is None:
        raise HTTPException(status_code=404, detail='Stock not found')

    kline = get_kline_data(code, market, 10000, klt)
    summary = summarize_kline(kline)
    indicators = calc_all_indicators(kline) if klt == '101' else {}

    memory_context = build_context_prompt(code, user_message, max_items=5, user_id=current_user.id)

    analysis = await get_analysis(
        quote['name'], code, summary, quote, indicators, memory_context
    )

    cache = AnalysisCache(
        user_id=current_user.id,
        stock_code=code,
        stock_name=quote['name'],
        user_message=user_message,
        content=analysis,
    )
    db.add(cache)
    db.commit()

    try:
        store_memory(stock_code=code, stock_name=quote['name'],
                     user_message=user_message, analysis_content=analysis, user_id=current_user.id)
    except Exception:
        pass

    summary_text = ""
    if should_summarize(code, user_id=current_user.id):
        summary_text = generate_summary(code, quote['name'], user_id=current_user.id)

    return {
        'quote': quote, 'kline': kline, 'analysis': analysis,
        'memory_context': memory_context, 'summary': summary_text,
    }


# --- Chat endpoints ---
@router.post('/chat')
async def api_chat(req: ChatRequest, db: Session = Depends(get_db),
                   current_user: User = Depends(get_current_user)):
    """Unified chat: natural language -> stock detection -> full analysis."""
    if not req.message.strip():
        raise HTTPException(status_code=400, detail='Message cannot be empty')

    user_id = current_user.id
    thread_id = req.thread_id
    if not thread_id:
        thread_id = str(uuid.uuid4())
        thread = ChatThread(id=thread_id, user_id=user_id, title=req.message[:50])
        db.add(thread)
        db.commit()
    else:
        thread = _owned_thread(db, thread_id, user_id)

    # Load conversation history
    history = []
    if thread_id:
        past = db.query(ChatMessage).filter(
            ChatMessage.thread_id == thread_id
        ).order_by(ChatMessage.created_at.asc(), ChatMessage.id.asc()).all()
        for m in past:
            history.append({"role": m.role, "content": m.content})

    # Save user message
    user_msg = ChatMessage(thread_id=thread_id, role="user", content=req.message)
    db.add(user_msg)
    db.commit()

    result = await chat_agent(
        user_message=req.message,
        conversation_history=history,
        thread_id=thread_id,
        db=db, user_id=user_id,
    )

    reply = result.get("reply", "")
    msg_type = result.get("type", "general")

    # Auto-generate title for new threads
    if thread and (not thread.title or thread.title == req.message[:50]):
        try:
            title = await generate_title(req.message, reply)
            thread.title = title
        except Exception:
            pass

    # Save assistant message
    assistant_msg = ChatMessage(
        thread_id=thread_id,
        role="assistant",
        content=reply,
        stock_code=result.get("stock_code", ""),
        stock_name=result.get("stock_name", ""),
        stock_data=json.dumps({
            "stock_code": result.get("stock_code", ""),
            "stock_name": result.get("stock_name", ""),
            "market": result.get("market", ""),
            "quote": result.get("quote"),
            "kline": result.get("kline"),
            "indicators": result.get("indicators"),
        }, ensure_ascii=False) if msg_type == "stock" else "",
    )
    db.add(assistant_msg)
    db.commit()

    return {
        "reply": reply,
        "type": msg_type,
        "thread_id": thread_id,
        "stock_code": result.get("stock_code", ""),
        "stock_name": result.get("stock_name", ""),
        "market": result.get("market", ""),
        "quote": result.get("quote"),
        "kline": result.get("kline"),
        "indicators": result.get("indicators"),
    }


@router.post('/chat/stream')
async def api_chat_stream(req: StreamRequest, db: Session = Depends(get_db),
                          creds: HTTPAuthorizationCredentials = Depends(_security)):
    """Translate agent status and text deltas, then persist the verified answer."""
    if not req.message.strip():
        raise HTTPException(status_code=400, detail='Message cannot be empty')

    user_id = get_current_user(creds, db).id
    if req.report and req.thread_id:
        raise HTTPException(status_code=400, detail="请新建独立对话进行解读")
    thread_id = req.thread_id
    if not thread_id:
        thread_id = str(uuid.uuid4())
        thread = ChatThread(id=thread_id, user_id=user_id, title=req.message[:50])
        db.add(thread)
        db.commit()
    else:
        thread = _owned_thread(db, thread_id, user_id)

    # Load conversation history
    history = []
    prior_evidence = None
    if thread_id:
        past = db.query(ChatMessage).filter(
            ChatMessage.thread_id == thread_id
        ).order_by(ChatMessage.created_at.desc(), ChatMessage.id.desc()).limit(20).all()
        for m in reversed(past):
            history.append({"role": m.role, "content": m.content})
            if m.role == "assistant" and m.stock_data and '"evidence"' in m.stock_data:
                snapshot = report_snapshot(m)
                if snapshot:
                    prior_evidence = snapshot["evidence"]

    # Save user message
    user_msg = ChatMessage(thread_id=thread_id, role="user", content=req.message)
    db.add(user_msg)
    db.commit()

    async def gen():
        meta = {}
        steps = []
        try:
            yield _sse({"type": "meta", "thread_id": thread_id})
            async for frame in chat_agent_stream(
                user_message=req.message,
                conversation_history=history,
                thread_id=thread_id,
                db=db, user_id=user_id,
                report=req.report.model_dump() if req.report else None,
                prior_evidence=prior_evidence,
            ):
                if frame.startswith(":__meta__"):
                    try:
                        meta = json.loads(frame[len(":__meta__"):].strip())
                    except json.JSONDecodeError:
                        meta = {}
                    continue
                if frame.startswith("data: [DONE]"):
                    continue
                if not frame.startswith("data: "):
                    continue
                try:
                    chunk = json.loads(frame[len("data: "):].strip())
                    if chunk.get("error"):
                        yield _sse({"type": "error", "message": chunk["error"]})
                        yield "data: [DONE]\n\n"
                        return
                    if chunk.get("status"):
                        yield _sse({"type": "status", "message": chunk["status"]})
                        continue
                    if chunk.get("research_step"):
                        steps.append(chunk["research_step"])
                        yield _sse({"type": "research_step", "step": steps[-1]})
                        continue
                    choices = chunk.get("choices") or []
                    if choices:
                        delta = choices[0].get("delta", {}) or {}
                        content = delta.get("content", "")
                        if content:
                            yield _sse({"type": "delta", "content": content})
                except (json.JSONDecodeError, KeyError, IndexError):
                    continue

            reply = meta.get("full_reply", "")
            if reply:
                msg_type = meta.get("type", "general")
                stock_payload = {}
                verification = {k: v for k, v in (meta.get("verification") or {}).items()
                                if k in ("checked", "verdict", "revised", "reason")}
                if msg_type == "stock":
                    stock_payload = {
                        "stock_code": meta.get("stock_code", ""),
                        "stock_name": meta.get("stock_name", ""),
                        "market": meta.get("market", ""),
                        "quote": meta.get("quote"),
                        "kline": meta.get("kline"),
                        "indicators": meta.get("indicators"),
                    }
                    if meta.get("evidence"):
                        stock_payload["evidence"] = meta["evidence"]
                if steps or (not req.report and "[来源" in reply):
                    stock_payload["research_steps"] = steps
                if verification and stock_payload:
                    stock_payload["verification"] = verification
                if stock_payload:
                    yield _sse({"type": "stock_data", "stock_data": stock_payload})
                if msg_type == "stock":
                    try:
                        register_watch(thread_id, meta.get("stock_code", ""),
                                       meta.get("market", "sz"), meta.get("stock_name", ""))
                    except Exception:
                        pass
                assistant_msg = ChatMessage(
                    thread_id=thread_id,
                    role="assistant",
                    content=reply,
                    stock_code=meta.get("stock_code", ""),
                    stock_name=meta.get("stock_name", ""),
                    stock_data=json.dumps(stock_payload, ensure_ascii=False) if stock_payload else "",
                )
                db.add(assistant_msg)
                if isinstance(req.report, ReportStock) and msg_type == "stock":
                    db.flush()
                    _record_research(db, user_id, req.report.market, req.report.code,
                                     assistant_msg.stock_name or req.report.code, assistant_msg.id)
                db.commit()
                if not req.report and thread and (not thread.title or thread.title == req.message[:50]):
                    try:
                        title = await generate_title(req.message, reply)
                        thread.title = title
                        db.commit()
                    except Exception:
                        db.rollback()
                done = {"type": "done", "message_id": assistant_msg.id, "thread_id": thread_id,
                        "content": reply, "verification": verification or None}
                if isinstance(req.report, ReportStock) and stock_payload.get("evidence"):
                    done["comparison"] = report_comparison(db, user_id, assistant_msg, stock_payload)
                yield _sse(done)
            else:
                yield _sse({"type": "done", "thread_id": thread_id})
            yield "data: [DONE]\n\n"
        except Exception:
            db.rollback()
            yield _sse({"type": "error", "message": "服务暂时不可用，请稍后再试"})
            yield "data: [DONE]\n\n"

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "X-Accel-Buffering": "no",
            "Connection": "keep-alive",
        },
    )


@router.get('/chat/threads')
def api_chat_threads(db: Session = Depends(get_db),
                     current_user: User = Depends(get_current_user)):
    """List all chat threads."""
    threads = db.query(ChatThread).filter_by(user_id=current_user.id).order_by(
        ChatThread.pinned.desc(),
        ChatThread.updated_at.desc()
    ).all()
    result = []
    for t in threads:
        last_msg = db.query(ChatMessage).filter(
            ChatMessage.thread_id == t.id
        ).order_by(ChatMessage.created_at.desc()).first()
        result.append({
            "id": t.id,
            "title": t.title,
            "pinned": t.pinned,
            "updated_at": iso_utc(t.updated_at),
            "last_message": last_msg.content[:60] if last_msg else "",
        })
    return result


@router.get('/chat/threads/{thread_id}')
def api_chat_thread_messages(thread_id: str, db: Session = Depends(get_db),
                             current_user: User = Depends(get_current_user)):
    """Get messages for a thread."""
    _owned_thread(db, thread_id, current_user.id)
    msgs = db.query(ChatMessage).filter(
        ChatMessage.thread_id == thread_id
    ).order_by(ChatMessage.created_at.asc(), ChatMessage.id.asc()).all()
    return [{
        "id": m.id,
        "role": m.role,
        "content": m.content,
        "stock_code": m.stock_code,
        "stock_name": m.stock_name,
        "stock_data": json.loads(m.stock_data) if m.stock_data else None,
        "created_at": iso_utc(m.created_at),
    } for m in msgs]


@router.patch('/chat/threads/{thread_id}')
def api_chat_thread_update(thread_id: str, title: str = Query(None), pinned: bool = Query(None),
                           db: Session = Depends(get_db),
                           current_user: User = Depends(get_current_user)):
    """Update thread title or pinned status."""
    thread = _owned_thread(db, thread_id, current_user.id)
    if title is not None:
        thread.title = title
    if pinned is not None:
        thread.pinned = pinned
    db.commit()
    return {"ok": True}


@router.delete('/chat/threads/{thread_id}')
def api_chat_thread_delete(thread_id: str, db: Session = Depends(get_db),
                           current_user: User = Depends(get_current_user)):
    """Delete a thread and all its messages."""
    _owned_thread(db, thread_id, current_user.id)
    db.query(ChatThreadWatch).filter_by(thread_id=thread_id).delete()
    # SQLite may reuse message IDs and does not always enforce ON DELETE SET NULL.
    ids = db.query(ChatMessage.id).filter(ChatMessage.thread_id == thread_id)
    for recent in db.query(RecentResearch).filter(RecentResearch.user_id == current_user.id,
                                                 RecentResearch.report_id.in_(ids)).all():
        previous = previous_report(db, current_user.id, recent.code, recent.market, recent.report_id, thread_id)
        recent.report_id = previous[0].id if previous else None
    db.flush()
    db.query(ChatMessage).filter(ChatMessage.thread_id == thread_id).delete()
    db.query(ChatThread).filter_by(id=thread_id, user_id=current_user.id).delete()
    db.commit()
    return {"ok": True}



# --- Auth endpoints ---

class RegisterRequest(BaseModel):
    username: str
    password: str
    nickname: str = ""

class LoginRequest(BaseModel):
    username: str
    password: str

class ChangePasswordRequest(BaseModel):
    old_password: str
    new_password: str


# --- JWT 鉴权依赖 ---
def _record_research(db: Session, user_id: int, market: str, code: str, name: str, report_id=None):
    now = datetime.now(timezone.utc)
    stmt = insert(RecentResearch).values(user_id=user_id, market=market, code=code, name=name,
                                         viewed_at=now, report_id=report_id)
    # A report may finish after the user has already opened another stock.
    changes = {"report_id": report_id} if report_id is not None else {"name": name, "viewed_at": now}
    db.execute(stmt.on_conflict_do_update(index_elements=["user_id", "market", "code"], set_=changes))


@router.post('/research/recent')
def api_research_visit(req: RecentStock, current_user: User = Depends(get_current_user),
                       db: Session = Depends(get_db)):
    _record_research(db, current_user.id, req.market.lower(), req.code, req.name)
    db.commit()
    return {"ok": True}


@router.get('/research/recent')
def api_research_recent(current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    recent = db.query(RecentResearch).filter(RecentResearch.user_id == current_user.id)
    stocks = recent.order_by(RecentResearch.viewed_at.desc()).limit(5).all()
    reports = recent.join(ChatMessage, RecentResearch.report_id == ChatMessage.id).join(
        ChatThread, ChatThread.id == ChatMessage.thread_id).filter(ChatThread.user_id == current_user.id).add_columns(
        ChatMessage.created_at).order_by(ChatMessage.created_at.desc(), ChatMessage.id.desc()).limit(5).all()
    return {
        "stocks": [{"code": s.code, "market": s.market, "name": s.name,
                    "viewed_at": iso_utc(s.viewed_at)} for s in stocks],
        "reports": [{"code": s.code, "market": s.market, "name": s.name, "report_id": s.report_id,
                     "created_at": iso_utc(created_at)} for s, created_at in reports],
    }


@router.get('/research/reports/{report_id}')
def api_research_report(report_id: int, current_user: User = Depends(get_current_user),
                        db: Session = Depends(get_db)):
    msg = owned_reports(db, current_user.id).filter(ChatMessage.id == report_id).first()
    snapshot = report_snapshot(msg) if msg else None
    if not snapshot:
        raise HTTPException(status_code=404, detail="未找到该报告")
    verification = snapshot.pop("verification", None)
    return {"id": msg.id, "thread_id": msg.thread_id, "content": msg.content,
            "created_at": iso_utc(msg.created_at), "stock_data": snapshot, "verification": verification,
            "comparison": report_comparison(db, current_user.id, msg, snapshot)}


@router.get('/chat/threads/{thread_id}/watches')
def api_thread_watches(thread_id: str,
                       db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    """List the thread's watch list (M5)."""
    _owned_thread(db, thread_id, current_user.id)
    return list_watches(thread_id)


@router.post('/chat/threads/{thread_id}/watches')
def api_add_thread_watch(thread_id: str, req: WatchRequest,
                         db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    """Register a stock for the thread's watch list (M5)."""
    _owned_thread(db, thread_id, current_user.id)
    return register_watch(thread_id, req.code, req.market, req.name)


@router.delete('/chat/threads/{thread_id}/watches')
def api_delete_thread_watch(thread_id: str, code: str = Query(...), market: str = Query(...),
                            db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    """Remove a stock from the thread's watch list (M5)."""
    _owned_thread(db, thread_id, current_user.id)
    ok = delete_watch(thread_id, code, market)
    if not ok:
        raise HTTPException(status_code=404, detail='盯盘记录不存在')
    return {"ok": True}


@router.post('/chat/threads/{thread_id}/watches/refresh')
async def api_refresh_thread_watch(thread_id: str, req: RefreshRequest,
                                   db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    """Manually re-evaluate one watch and regenerate its advice (M5)."""
    _owned_thread(db, thread_id, current_user.id)
    return await get_signal_monitor().refresh_now(thread_id, req.code, req.market)


@router.get('/signals/stream')
async def api_signals_stream(codes: str = Query(''),
                             deep: int = Query(0, ge=0, le=1),
                             db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    """SSE stream of live factor scores and advice for the signal board.

    Replaces the old per-thread conversation stream: advice is delivered to the board,
    never appended to the chat timeline. Pushes an initial snapshot immediately so the
    panel never renders blank, then one `signals` frame per monitor round plus `advice`
    frames as they are generated. Emits ': ping' heartbeats when idle.
    """
    monitor = get_signal_monitor()
    hub = get_signal_hub()
    user_id = current_user.id
    db.close()  # 长连接不占用数据库连接
    wanted = {c.strip() for c in codes.split(',') if c.strip()}

    def matches(item):
        return not wanted or f"{item['market']}:{item['code']}" in wanted

    async def gen():
        queue = hub.subscribe(user_id, deep=bool(deep))
        try:
            # Initial snapshot from cache (may be empty until the first monitor round)
            yield _sse({"type": "signals", "ts": int(time.time()),
                        "signals": monitor.cached(user_id, list(wanted) or None)})
            while True:
                try:
                    frame = await asyncio.wait_for(queue.get(), timeout=15)
                except asyncio.TimeoutError:
                    yield ": ping\n\n"
                    continue
                if frame.get("type") == "signals":
                    frame = {**frame, "signals": [s for s in frame["signals"] if matches(s)]}
                elif frame.get("type") == "advice" and not matches(frame):
                    continue
                yield _sse(frame)
        finally:
            hub.unsubscribe(queue)

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
            "Connection": "keep-alive",
        },
    )


@router.get('/conclusions')
def api_conclusions(code: str, market: str, limit: int = Query(20, ge=1, le=100),
                    current_user: User = Depends(get_current_user)):
    """Conclusion version history for one stock (L3: traceable view changes)."""
    return {"code": code, "items": list_conclusions(code, market, current_user.id, limit)}


@router.get('/conclusions/diff')
def api_conclusions_diff(code: str, market: str, current_user: User = Depends(get_current_user)):
    """Compare the two most recent conclusions for one stock."""
    return diff_conclusions(code, market, current_user.id)


@router.post('/auth/register')
def api_register(req: RegisterRequest, db: Session = Depends(get_db)):
    """Register a new user."""
    if len(req.username) < 3:
        raise HTTPException(status_code=400, detail="用户名至少3位")
    if len(req.password) < 6:
        raise HTTPException(status_code=400, detail="密码至少6位")
    user = create_user(db, req.username, req.password, req.nickname)
    if not user:
        raise HTTPException(status_code=400, detail="用户名已存在")
    token = create_access_token({"sub": str(user.id), "username": user.username})
    return {
        "token": token,
        "user": {"id": user.id, "username": user.username, "nickname": user.nickname},
    }


@router.post('/auth/login')
def api_login(req: LoginRequest, db: Session = Depends(get_db)):
    """Login and get JWT token."""
    user = authenticate_user(db, req.username, req.password)
    if not user:
        raise HTTPException(status_code=401, detail="用户名或密码错误")
    token = create_access_token({"sub": str(user.id), "username": user.username})
    return {
        "token": token,
        "user": {"id": user.id, "username": user.username, "nickname": user.nickname, "avatar": user.avatar},
    }


@router.get('/auth/profile')
def api_get_profile(current_user: User = Depends(get_current_user),
                    db: Session = Depends(get_db)):
    """获取当前登录用户的资料（身份取自 JWT，不可伪造）。"""
    profile = get_user_by_id(db, current_user.id)
    if not profile:
        raise HTTPException(status_code=404, detail="用户不存在")
    return profile


@router.put('/auth/profile')
def api_update_profile(nickname: str = Query(None),
                       current_user: User = Depends(get_current_user),
                       db: Session = Depends(get_db)):
    """修改当前登录用户的昵称。"""
    ok = update_user_profile(db, current_user.id, nickname=nickname)
    if not ok:
        raise HTTPException(status_code=404, detail="用户不存在")
    return {"ok": True}


@router.post('/auth/change-password')
def api_change_password(req: ChangePasswordRequest,
                        current_user: User = Depends(get_current_user),
                        db: Session = Depends(get_db)):
    """修改当前登录用户的密码。"""
    ok, msg = change_password(db, current_user.id, req.old_password, req.new_password)
    if not ok:
        raise HTTPException(status_code=400, detail=msg)
    return {"ok": True, "message": msg}

# --- Watchlist endpoints ---
@router.get('/watchlist')
def api_watchlist(db: Session = Depends(get_db),
                  current_user: User = Depends(get_current_user)):
    items = db.query(WatchlistItem).filter_by(user_id=current_user.id, is_active=True).order_by(
        WatchlistItem.added_at.desc()).all()
    return [{'id': i.id, 'code': i.code, 'name': i.name, 'market': i.market} for i in items]


@router.post('/watchlist')
def api_add_watchlist(code: str = Query(...), name: str = Query(...), market: str = Query('sz'),
                      db: Session = Depends(get_db),
                      current_user: User = Depends(get_current_user)):
    stmt = insert(WatchlistItem).values(user_id=current_user.id, code=code, name=name, market=market, is_active=True)
    db.execute(stmt.on_conflict_do_update(
        index_elements=["user_id", "market", "code"],
        set_={"name": name, "is_active": True},
    ))
    db.commit()
    return {'ok': True}


@router.get('/watchlist/quotes')
def api_watchlist_quotes(codes: list[str] = Query(...)):
    return list(get_batch_quotes(codes).values())


def _sse(data: dict) -> str:
    """Format an SSE data frame."""
    return f"data: {json.dumps(data, ensure_ascii=False)}\n\n"


@router.get('/quotes/stream')
async def api_quotes_stream(codes: str = Query(''), interval: int = Query(0, ge=0, le=60)):
    """SSE stream of realtime quotes (M2).

    Subscribes the poller to the given codes, pushes an initial snapshot,
    then pushes one frame per poll round. Emits ': ping' heartbeats when idle.
    """
    from ..services.quote_poller import get_quote_poller

    wanted = list(dict.fromkeys(c.strip() for c in codes.split(',') if c.strip()))
    if not wanted:
        raise HTTPException(status_code=400, detail="请指定订阅的行情代码")
    poller = get_quote_poller()

    async def gen():
        poller.register_codes(wanted)
        sub_id, queue = poller.add_subscriber(interval)
        try:
            # Initial snapshot (may be empty until the first poll round fills cache)
            yield _sse(poller.snapshot(wanted))
            while True:
                try:
                    batch = await asyncio.wait_for(queue.get(), timeout=15)
                    quotes = [batch[key] for key in wanted if key in batch]
                    yield _sse({"type": "quotes", "ts": int(time.time()), "quotes": quotes})
                except asyncio.TimeoutError:
                    yield ": ping\n\n"
        finally:
            poller.remove_subscriber(sub_id)
            poller.unregister_codes(wanted)

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
            "Connection": "keep-alive",
        },
    )


@router.get('/history')
def api_history(db: Session = Depends(get_db), limit: int = Query(50, ge=1, le=200),
                current_user: User = Depends(get_current_user)):
    records = db.query(AnalysisCache).filter_by(user_id=current_user.id).order_by(AnalysisCache.created_at.desc()).limit(limit).all()
    return [{"id": r.id, "stock_code": r.stock_code, "stock_name": r.stock_name,
             "user_message": r.user_message or "", "content": r.content,
             "created_at": iso_utc(r.created_at)}
            for r in records]


@router.get('/conversations')
def api_conversations(db: Session = Depends(get_db), limit: int = Query(50, ge=1, le=200),
                      current_user: User = Depends(get_current_user)):
    """Get conversation history."""
    records = db.query(AnalysisCache).filter_by(user_id=current_user.id).order_by(AnalysisCache.created_at.desc()).limit(limit).all()
    return [{"id": r.id, "stock_code": r.stock_code, "stock_name": r.stock_name,
             "user_message": r.user_message or "", "content": r.content,
             "created_at": iso_utc(r.created_at)}
            for r in records]


@router.delete('/watchlist')
def api_remove_watchlist(code: str, market: str, db: Session = Depends(get_db),
                         current_user: User = Depends(get_current_user)):
    item = db.query(WatchlistItem).filter_by(user_id=current_user.id, market=market, code=code).first()
    if item:
        item.is_active = False
        db.commit()
    return {'ok': True}


# --- User profile endpoints ---

@router.get('/user/profile')
def api_get_user_profile(db: Session = Depends(get_db),
                         current_user: User = Depends(get_current_user)):
    """Get user investment profile."""
    profile = get_or_create_profile(db, user_id=current_user.id)
    return {
        "investment_style": profile.investment_style,
        "risk_preference": profile.risk_preference,
        "focus_industries": profile.focus_industries,
        "focus_stocks": profile.focus_stocks,
    }


@router.put('/user/profile')
def api_update_user_profile(req: UserProfileUpdate, db: Session = Depends(get_db),
                            current_user: User = Depends(get_current_user)):
    """Update user investment profile."""
    profile = update_profile(
        db, user_id=current_user.id,
        investment_style=req.investment_style,
        risk_preference=req.risk_preference,
        focus_industries=req.focus_industries,
        focus_stocks=req.focus_stocks,
    )
    return {"ok": True, "investment_style": profile.investment_style}


# --- Global market endpoints ---

@router.get('/global/search')
def api_global_search(keyword: str, market: str = "hk"):
    """Search global stocks."""
    results = search_global_stocks(keyword, market)
    return {"results": results}


@router.get('/global/quote')
def api_global_quote(code: str, market: str = "hk"):
    """Get global stock quote."""
    quote = get_global_quote(code, market)
    if not quote:
        raise HTTPException(status_code=404, detail=f"Quote not found for {market}:{code}")
    return quote


@router.get('/global/kline')
def api_global_kline(code: str, market: str = "hk", days: int = 120, klt: str = "101"):
    """Get global stock K-line data."""
    kline = get_global_kline(code, market, days, klt)
    return {"kline": kline}


@router.get('/global/indicators')
def api_global_indicators(code: str, market: str = "hk", days: int = Query(60), klt: str = Query("101")):
    """Get global stock K-line + technical indicators."""
    kline = get_global_kline(code, market, days, klt)
    if not kline:
        # Fallback: return TradingView snapshot
        tv = get_global_indicators(code, market)
        return {"kline": [], "indicators": tv}
    from ..services.technical import calc_all_indicators
    indicators = calc_all_indicators(kline)
    return {"kline": kline, "indicators": indicators}


@router.get('/global/indices')
def api_global_indices():
    """Get global market indices."""
    indices = _get_global_indices()
    return {"indices": indices}


# --- Portfolio endpoints ---
@router.get('/portfolio')
def api_get_portfolio(db: Session = Depends(get_db),
                      current_user: User = Depends(get_current_user)):
    portfolio = get_portfolio_with_prices(db, user_id=current_user.id)
    if not portfolio:
        return {"id": None, "name": "", "items": [], "total_value": 0, "total_cost": 0,
                "total_profit": 0, "total_profit_pct": None, "total_daily_return": None}
    return portfolio


@router.post('/portfolio/upload')
async def api_upload_portfolio(file: UploadFile = File(...),
                               current_user: User = Depends(get_current_user)):
    if not file.content_type or not file.content_type.startswith('image/'):
        raise HTTPException(status_code=400, detail="请选择一张持仓截图")

    content = await file.read(10 * 1024 * 1024 + 1)
    if len(content) > 10 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="图片不能超过 10 MB")
    try:
        recognized = await asyncio.to_thread(recognize_portfolio, content)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"items": recognized}


@router.put('/portfolio/items')
def api_update_portfolio_items(req: PortfolioUpdateRequest, db: Session = Depends(get_db),
                               current_user: User = Depends(get_current_user)):
    items = [item.model_dump(mode="json") for item in req.items]
    try:
        portfolio = save_portfolio_items(db, items, user_id=current_user.id)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    return {"ok": True, "id": portfolio.id}


@router.delete('/portfolio/items/{item_id}')
def api_remove_portfolio_item(item_id: int, db: Session = Depends(get_db),
                              current_user: User = Depends(get_current_user)):
    if not remove_portfolio_item(db, item_id, user_id=current_user.id):
        raise HTTPException(status_code=404, detail="未找到该持仓")
    return {"ok": True}


@router.post('/portfolio/items/{item_id}/watch')
def api_watch_holding(item_id: int, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    item = db.query(PortfolioItem).join(Portfolio).filter(
        Portfolio.user_id == current_user.id, PortfolioItem.id == item_id).first()
    if not item:
        raise HTTPException(status_code=404, detail="未找到该持仓")
    if item.asset_type not in ("stock", "etf"):
        raise HTTPException(status_code=400, detail="场外基金不支持盘中盯盘")

    code, name = item.stock_code, item.stock_name
    market = holding_market(item)
    # 优先打开本人已有的盯盘，不重复注册或触发模型。
    threads = db.query(ChatThread).filter(ChatThread.user_id == current_user.id)
    existing = threads.join(ChatThreadWatch, ChatThreadWatch.thread_id == ChatThread.id).filter(
        ChatThreadWatch.market == market, ChatThreadWatch.code == code).first()
    if existing:
        return {"thread_id": existing.id, "added": False}
    thread = threads.filter(ChatThread.title == "持仓盯盘").first()
    if not thread:
        thread = ChatThread(id=str(uuid.uuid4()), title="持仓盯盘", user_id=current_user.id)
        db.add(thread)
        db.commit()
    result = register_watch(thread.id, code, market, name)
    if result.get("error"):
        raise HTTPException(status_code=409, detail=result["error"])
    return {"thread_id": thread.id, "added": True}


@router.get('/portfolio/risk')
def api_portfolio_risk(db: Session = Depends(get_db),
                       current_user: User = Depends(get_current_user)):
    """Get portfolio risk metrics: Sharpe ratio and max drawdown."""
    risk = calc_portfolio_risk(db, user_id=current_user.id)
    return risk

@router.get('/portfolio/diagnosis')
def api_portfolio_diagnosis(db: Session = Depends(get_db),
                            current_user: User = Depends(get_current_user)):
    """Get portfolio diagnosis: concentration, per-item signal lights, summary."""
    diagnosis = calc_portfolio_diagnosis(db, user_id=current_user.id)
    return diagnosis


@router.get('/alerts')
def api_get_alerts(current_user: User = Depends(get_current_user)):
    """Get latest monitor alerts from alerts.json."""
    import json as _json
    from pathlib import Path as _Path
    alerts_file = _Path(__file__).resolve().parent.parent.parent / "data" / f"alerts-{current_user.id}.json"
    if not alerts_file.exists():
        return {"alerts": [], "updated_at": None}
    try:
        with open(alerts_file, "r", encoding="utf-8") as f:
            return _json.load(f)
    except Exception:
        return {"alerts": [], "updated_at": None}


@router.delete('/portfolio')
def api_delete_portfolio(db: Session = Depends(get_db),
                         current_user: User = Depends(get_current_user)):
    success = delete_portfolio(db, user_id=current_user.id)
    return {"ok": success}
