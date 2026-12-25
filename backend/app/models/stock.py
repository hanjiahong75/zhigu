from sqlalchemy import Column, Integer, String, Float, DateTime, Boolean, Text, ForeignKey
from sqlalchemy.orm import relationship
from sqlalchemy import UniqueConstraint
from sqlalchemy.sql import func
from .database import Base

class WatchlistItem(Base):
    __tablename__ = 'watchlist'
    user_id = Column(Integer, ForeignKey('users.id'), index=True)
    id = Column(Integer, primary_key=True, autoincrement=True)
    __table_args__ = (UniqueConstraint('user_id', 'market', 'code', name='uq_user_watchlist'),)
    code = Column(String(20), nullable=False, index=True)
    name = Column(String(50), nullable=False)
    market = Column(String(10), nullable=False)
    added_at = Column(DateTime(timezone=True), server_default=func.now())
    is_active = Column(Boolean, default=True)

class AnalysisCache(Base):
    __tablename__ = 'analysis_cache'
    user_id = Column(Integer, ForeignKey('users.id'), index=True)
    id = Column(Integer, primary_key=True, autoincrement=True)
    stock_code = Column(String(20), nullable=False, index=True)
    stock_name = Column(String(50))
    analysis_type = Column(String(20), default='comprehensive')
    user_message = Column(Text, default='')
    content = Column(String, nullable=False)
    created_at = Column(DateTime(timezone=True), server_default=func.now())

class InvestmentSummary(Base):
    __tablename__ = 'investment_summaries'
    user_id = Column(Integer, ForeignKey('users.id'), index=True)
    id = Column(Integer, primary_key=True, autoincrement=True)
    stock_code = Column(String(20), nullable=False, index=True)
    stock_name = Column(String(50))
    summary = Column(Text, nullable=False)
    source_count = Column(Integer, default=0)
    created_at = Column(DateTime(timezone=True), server_default=func.now())

class ChatThread(Base):
    __tablename__ = 'chat_threads'
    user_id = Column(Integer, ForeignKey('users.id'), index=True)
    id = Column(String(36), primary_key=True)
    title = Column(String(100), default='')
    pinned = Column(Boolean, default=False)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())

class ChatMessage(Base):
    __tablename__ = 'chat_messages'
    id = Column(Integer, primary_key=True, autoincrement=True)
    thread_id = Column(String(36), nullable=False, index=True)
    role = Column(String(20), nullable=False)
    content = Column(Text, nullable=False)
    stock_code = Column(String(20), default='')
    stock_name = Column(String(50), default='')
    stock_data = Column(Text, default='')
    created_at = Column(DateTime(timezone=True), server_default=func.now())

class RecentResearch(Base):
    __tablename__ = 'recent_research'
    user_id = Column(Integer, ForeignKey('users.id'), primary_key=True)
    market = Column(String(10), primary_key=True)
    code = Column(String(20), primary_key=True)
    name = Column(String(100), nullable=False)
    viewed_at = Column(DateTime(timezone=True), nullable=False)
    report_id = Column(Integer, ForeignKey('chat_messages.id', ondelete='SET NULL'), index=True)

class ChatThreadWatch(Base):
    __tablename__ = 'chat_thread_watches'
    __table_args__ = (UniqueConstraint('thread_id', 'market', 'code', name='uq_thread_watch'),)
    id = Column(Integer, primary_key=True, autoincrement=True)
    thread_id = Column(String(36), nullable=False, index=True)
    code = Column(String(20), nullable=False)
    name = Column(String(50), default='')
    market = Column(String(10), default='sz')
    last_rating = Column(String(20), default='')
    last_price = Column(Float, default=0)
    last_signal_ts = Column(Float, default=0)
    # Live signal board state: the latest advice lives on the watch row instead of being
    # appended to the chat timeline.
    last_score = Column(Float, default=0)
    last_confidence = Column(Float, default=0)
    last_rating_ts = Column(Float, default=0)
    last_advice = Column(Text, default='')
    last_advice_ts = Column(Float, default=0)
    last_advice_trigger = Column(String(20), default='')
    created_at = Column(DateTime(timezone=True), server_default=func.now())

class Portfolio(Base):
    __tablename__ = 'portfolios'
    user_id = Column(Integer, ForeignKey('users.id'), index=True)
    id = Column(Integer, primary_key=True, autoincrement=True)
    name = Column(String(50), default='默认持仓')
    image_path = Column(String(200), default='')
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())
    items = relationship('PortfolioItem', backref='portfolio', cascade='all, delete-orphan')

class PortfolioItem(Base):
    __tablename__ = 'portfolio_items'
    id = Column(Integer, primary_key=True, autoincrement=True)
    portfolio_id = Column(Integer, ForeignKey('portfolios.id'), nullable=False, index=True)
    stock_code = Column(String(20), nullable=False)
    stock_name = Column(String(50), nullable=False)
    asset_type = Column(String(20), default='fund')
    quantity = Column(Float, default=0)
    cost_price = Column(Float, default=0)
    current_price = Column(Float, default=0)
    holding_amount = Column(Float, default=0)
    cost_amount = Column(Float, default=0)
    holding_return = Column(Float, default=0)
    daily_return = Column(Float, default=0)
    daily_date = Column(String(10))  # 基金收益对应的交易日，旧数据日期未知
    daily_return_pct = Column(Float, default=0)
    sector = Column(String(50), default='')
    created_at = Column(DateTime(timezone=True), server_default=func.now())
class User(Base):
    __tablename__ = 'users'
    id = Column(Integer, primary_key=True, autoincrement=True)
    username = Column(String(50), nullable=False, unique=True, index=True)
    password_hash = Column(String(128), nullable=False)
    nickname = Column(String(50), default='')
    avatar = Column(String(200), default='')
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())

class UserProfile(Base):
    __tablename__ = 'user_profiles'
    id = Column(Integer, primary_key=True, autoincrement=True)
    user_id = Column(Integer, ForeignKey('users.id'), nullable=True, unique=True)
    investment_style = Column(String(20), default='medium_term')  # short_term / medium_term / long_term
    risk_preference = Column(String(20), default='moderate')      # conservative / moderate / aggressive
    focus_industries = Column(String(200), default='')            # Comma-separated industry names
    focus_stocks = Column(String(200), default='')                # Comma-separated stock codes
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())

class ConclusionVersion(Base):
    """One immutable conclusion per advice/deep-analysis event, for version diffing.

    Rows are append-only: nothing is ever updated, so 'how did the view change over
    time' stays answerable. `components_json` stores the five factor scores so a diff
    can name exactly which factor flipped.
    """
    __tablename__ = 'conclusion_versions'
    id = Column(Integer, primary_key=True, autoincrement=True)
    thread_id = Column(String(36), default='', index=True)   # '' for watchlist-wide
    code = Column(String(20), nullable=False, index=True)
    name = Column(String(50), default='')
    market = Column(String(10), default='sz')
    rating = Column(String(20), default='')
    score = Column(Float, default=0)
    confidence = Column(Float, default=0)
    summary = Column(Text, default='')        # advice text shown on the board
    reason = Column(Text, default='')         # deterministic rule text behind it
    components_json = Column(Text, default='')  # [{"name","score","detail"}...]
    trigger = Column(String(20), default='')   # rating_change / price_move / manual / deep_analysis
    source = Column(String(20), default='monitor')  # monitor / agent
    created_at = Column(DateTime(timezone=True), server_default=func.now(), index=True)
