"""Timestamp helpers: the one place that knows how this project stores and emits time.

Policy: time is stored in UTC and emitted with an explicit offset, so the browser can
localise it correctly. This matters because the two supported backends behave differently
-- PostgreSQL keeps a real `timestamptz` (and its server here runs Asia/Shanghai), while
SQLite has no timezone support at all, so values read back from it are naive. Those naive
values ARE UTC (that is what `CURRENT_TIMESTAMP` wrote), which is why they are normalised
to UTC here rather than assumed local.
"""

from datetime import datetime, timezone


def as_utc(dt: datetime | None) -> datetime | None:
    """Return an aware UTC datetime; naive input is interpreted as UTC."""
    if not isinstance(dt, datetime):
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def iso_utc(dt: datetime | None) -> str:
    """Offset-bearing UTC ISO-8601 string ('' for falsy/invalid input).

    The offset is what makes the frontend's `new Date(...)` localise correctly; a naive
    string would be parsed as local time and silently displayed hours off.
    """
    aware = as_utc(dt)
    return aware.isoformat() if aware else ""
