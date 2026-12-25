"""Application configuration."""
import os
from pathlib import Path
from dotenv import load_dotenv

load_dotenv(Path(__file__).resolve().parent.parent / ".env")

DEEPSEEK_API_KEY = os.getenv("DEEPSEEK_API_KEY", "")
APP_TITLE = "知股 - AI投研助手"
APP_VERSION = "0.1.0"
CORS_ORIGINS = ["http://localhost:5174", "http://127.0.0.1:5174", "http://zhigu.local:5174", "https://zhigu.local:5174", "https://localhost:5174"]

# Phase 6 (M2): Real-time quote polling
QUOTE_POLL_INTERVAL_SECONDS = int(os.getenv("QUOTE_POLL_INTERVAL_SECONDS", "10"))
QUOTE_POLL_CHUNK_SIZE = int(os.getenv("QUOTE_POLL_CHUNK_SIZE", "50"))

# Phase 1: Memory system
SUMMARY_INTERVAL = int(os.getenv("SUMMARY_INTERVAL", "10"))
CHROMA_DB_PATH = os.getenv("CHROMA_DB_PATH", str(Path(__file__).resolve().parent.parent / "chroma_db"))
CHROMA_COLLECTION = os.getenv("CHROMA_COLLECTION", "stock_analyses")
EMBEDDING_MODEL = os.getenv("EMBEDDING_MODEL", "paraphrase-multilingual-MiniLM-L12-v2")

# Live signal board (replaces pushing advice into the chat timeline)
# Factor scores recompute on this cadence (compute_signal memoizes for 30s, so a
# shorter loop would not produce fresher numbers, only more upstream traffic).
SIGNAL_LOOP_INTERVAL_SECONDS = int(os.getenv("SIGNAL_LOOP_INTERVAL_SECONDS", "30"))
# A rating must hold this long before it may trigger advice, so a rating hovering on a
# band boundary cannot spam the board (or the LLM bill).
RATING_STABLE_SECONDS = int(os.getenv("RATING_STABLE_SECONDS", "300"))

# L3: self-correction pass over the agent's own draft answer
SELF_CHECK_ENABLED = os.getenv("SELF_CHECK_ENABLED", "1") != "0"
SELF_CHECK_MIN_CHARS = int(os.getenv("SELF_CHECK_MIN_CHARS", "120"))

# L3: autonomous deep analysis when a watch moves decisively
DEEP_ANALYSIS_ENABLED = os.getenv("DEEP_ANALYSIS_ENABLED", "1") != "0"
DEEP_ANALYSIS_MIN_INTERVAL_SECONDS = int(os.getenv("DEEP_ANALYSIS_MIN_INTERVAL_SECONDS", "1800"))
# |score| jump that counts as decisive, in composite-score units
DEEP_ANALYSIS_SCORE_JUMP = float(os.getenv("DEEP_ANALYSIS_SCORE_JUMP", "0.3"))

# L3: multi-source K-line consistency tolerance (percent)
KLINE_TOLERANCE_PCT = float(os.getenv("KLINE_TOLERANCE_PCT", "0.5"))

