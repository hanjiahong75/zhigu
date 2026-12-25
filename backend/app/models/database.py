from sqlalchemy import create_engine, inspect, event
from sqlalchemy.schema import CreateTable
from sqlalchemy.orm import sessionmaker, DeclarativeBase
import sqlalchemy, os

SQLALCHEMY_DATABASE_URL = "sqlite:///./data/zhigu.db"

engine = create_engine(SQLALCHEMY_DATABASE_URL, connect_args={"check_same_thread": False})


@event.listens_for(engine, "connect")
def _sqlite_pragmas(dbapi_conn, _record):
    """Turn on WAL.

    Without it the background writers (quote poller, signal monitor) can collide with
    request handlers and raise "database is locked"; busy_timeout makes a brief overlap
    wait instead of failing immediately.
    """
    cur = dbapi_conn.cursor()
    try:
        cur.execute("PRAGMA journal_mode=WAL")
        cur.execute("PRAGMA synchronous=NORMAL")
        cur.execute("PRAGMA busy_timeout=5000")
    finally:
        cur.close()


SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

class Base(DeclarativeBase):
    pass

def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()

def _rebuild_table(conn, name):
    """SQLite 修改唯一约束需要重建表。仅用于没有外部引用的表。"""
    table = Base.metadata.tables[name]
    metadata = sqlalchemy.MetaData()
    Base.metadata.tables["users"].to_metadata(metadata)
    temp = table.to_metadata(metadata, name=name + "_new")
    cols = ", ".join(c["name"] for c in inspect(conn).get_columns(name))
    conn.execute(CreateTable(temp))
    conn.exec_driver_sql(f"INSERT INTO {temp.name} ({cols}) SELECT {cols} FROM {name}")
    conn.exec_driver_sql(f"DROP TABLE {name}")
    conn.exec_driver_sql(f"ALTER TABLE {temp.name} RENAME TO {name}")
    for index in table.indexes:
        index.create(conn)


def _migrate_owners():
    # 旧版没有记录操作者。保留原行和主键，NULL 不属于任何登录账号。
    with engine.begin() as conn:
        conn.exec_driver_sql("BEGIN IMMEDIATE")
        schema = inspect(conn)
        for name in ("chat_threads", "portfolios", "analysis_cache", "investment_summaries"):
            if "user_id" not in {c["name"] for c in schema.get_columns(name)}:
                conn.exec_driver_sql(f"ALTER TABLE {name} ADD COLUMN user_id INTEGER REFERENCES users(id)")
                conn.exec_driver_sql(f"CREATE INDEX ix_{name}_user_id ON {name}(user_id)")
        if "user_id" not in {c["name"] for c in schema.get_columns("watchlist")}:
            _rebuild_table(conn, "watchlist")
        if any(u["column_names"] == ["thread_id", "code"]
               for u in schema.get_unique_constraints("chat_thread_watches")):
            _rebuild_table(conn, "chat_thread_watches")
        if any(c["name"] == "user_id" and not c["nullable"]
               for c in schema.get_columns("user_profiles")):
            # 旧画像接口把所有账号都写入了默认用户 1。
            _rebuild_table(conn, "user_profiles")
            conn.exec_driver_sql("UPDATE user_profiles SET user_id=NULL WHERE user_id=1")


def init_db():
    os.makedirs("data", exist_ok=True)
    Base.metadata.create_all(bind=engine)
    insp = inspect(engine)
    if "analysis_cache" in insp.get_table_names():
        cols = [c["name"] for c in insp.get_columns("analysis_cache")]
        if "user_message" not in cols:
            with engine.connect() as conn:
                sql = "ALTER TABLE analysis_cache ADD COLUMN user_message TEXT DEFAULT ''"
                conn.execute(sqlalchemy.text(sql))
                conn.commit()
    # Migrate portfolio_items: add fund-specific columns
    if "portfolio_items" in insp.get_table_names():
        pi_cols = [c["name"] for c in insp.get_columns("portfolio_items")]
        fund_fields = {
            "holding_amount": "FLOAT DEFAULT 0",
            "cost_amount": "FLOAT DEFAULT 0",
            "holding_return": "FLOAT DEFAULT 0",
            "daily_return": "FLOAT DEFAULT 0",
            "daily_date": "VARCHAR(10)",
            "daily_return_pct": "FLOAT DEFAULT 0",
            "sector": "VARCHAR(50) DEFAULT ''",
        }
        with engine.connect() as conn:
            for field, typedef in fund_fields.items():
                if field not in pi_cols:
                    sql = f"ALTER TABLE portfolio_items ADD COLUMN {field} {typedef}"
                    conn.execute(sqlalchemy.text(sql))
            conn.commit()
    # Migrate chat_thread_watches: live signal-board state (advice moved off the chat
    # timeline onto the watch row).
    if "chat_thread_watches" in insp.get_table_names():
        ctw_cols = [c["name"] for c in insp.get_columns("chat_thread_watches")]
        board_fields = {
            "last_score": "FLOAT DEFAULT 0",
            "last_confidence": "FLOAT DEFAULT 0",
            "last_rating_ts": "FLOAT DEFAULT 0",
            "last_advice": "TEXT DEFAULT ''",
            "last_advice_ts": "FLOAT DEFAULT 0",
            "last_advice_trigger": "VARCHAR(20) DEFAULT ''",
        }
        with engine.connect() as conn:
            for field, typedef in board_fields.items():
                if field not in ctw_cols:
                    sql = f"ALTER TABLE chat_thread_watches ADD COLUMN {field} {typedef}"
                    conn.execute(sqlalchemy.text(sql))
            conn.commit()
    _migrate_owners()
