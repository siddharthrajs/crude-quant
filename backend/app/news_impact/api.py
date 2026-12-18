"""HTTP API of the news-impact study (bursts in the front CL / CO outright, traced to headlines). See lag.py.

Read-only: the bursts, attributions and reactions are built elsewhere and read from the news_impact tables."""

import json
from datetime import datetime, timezone

import asyncpg
import numpy as np
import pandas as pd
from fastapi import APIRouter, Depends, HTTPException, Query

from app.auth.dependencies import get_current_user
from app.db.models import User
from app.config import settings
from app.news_impact import keywords
from app.news_impact.lag import LAG_MAX, LAG_MIN

router = APIRouter(prefix="/api/news-impact", tags=["news-impact"])
TRACE_BEFORE, TRACE_AFTER = 300, 300


async def _conn() -> asyncpg.Connection:
    return await asyncpg.connect(settings.database_url.replace("postgresql+asyncpg://", "postgresql://"))


def _iso(ts: datetime | None) -> str | None:
    if ts is None:
        return None
    if ts.tzinfo is None:  # cns.headlines: timestamp without time zone, always UTC
        ts = ts.replace(tzinfo=timezone.utc)
    return ts.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


async def _latest_build(conn: asyncpg.Connection) -> asyncpg.Record | None:
    return await conn.fetchrow("SELECT id, built_at, first_day, last_day, days, params FROM news_impact.builds ORDER BY id DESC LIMIT 1")


@router.get("/status")
async def status(user: User = Depends(get_current_user)) -> dict:
    conn = await _conn()
    try:
        b = await _latest_build(conn)
        counts = await conn.fetch("SELECT product, count(*) n, count(*) FILTER (WHERE scheduled) sched FROM news_impact.events GROUP BY 1")
    finally:
        await conn.close()
    return {
        "build": None if b is None else {
            "id": b["id"], "built_at": _iso(b["built_at"]), "first_day": b["first_day"].isoformat() if b["first_day"] else None,
            "last_day": b["last_day"].isoformat() if b["last_day"] else None,
            "days": {k: len(v) for k, v in json.loads(b["days"]).items()},
            "params": json.loads(b["params"]),
        },
        "events": {r["product"]: {"total": r["n"], "scheduled": r["sched"]} for r in counts},
        "lag_window": [LAG_MIN, LAG_MAX],
    }


def _headline(r: asyncpg.Record) -> dict:
    return {
        "id": r["headline_id"], "title": r["title"], "category": r["category"], "kind": r["kind"], "link": r["link"],
        "published_at": _iso(r["published_at"]), "lag_s": r["lag_s"], "weight": r["weight"], "is_primary": r["is_primary"],
    }


def _event(r: asyncpg.Record) -> dict:
    return {k: (_iso(r[k]) if k in ("onset", "peak", "burst_end") else r[k]) for k in (
        "id", "product", "contract", "onset", "peak", "burst_end", "price_before", "direction", "move_ticks", "peak_ticks",
        "range_ticks", "volume", "sweeps", "net_aggr", "range_ratio", "vol_ratio", "score", "scheduled")}


_CANDS = """SELECT eh.event_id, eh.headline_id, eh.lag_s, eh.weight, eh.is_primary, h.title, h.category, h.kind, h.link,
                   h.published_at
            FROM news_impact.event_headlines eh JOIN cns.headlines h ON h.id = eh.headline_id"""


@router.get("/events")
async def events(
    product: str = Query("all", pattern="^(all|CL|CO)$"),
    term: str | None = Query(None, max_length=80),
    user: User = Depends(get_current_user),
) -> list[dict]:
    conn = await _conn()
    try:
        rows = await conn.fetch("SELECT * FROM news_impact.events WHERE ($1 = 'all' OR product = $1) ORDER BY onset DESC", product)
        cands = await conn.fetch(_CANDS + " ORDER BY eh.event_id, eh.lag_s")
    finally:
        await conn.close()
    by_event: dict[int, list[dict]] = {}
    for c in cands:
        by_event.setdefault(c["event_id"], []).append(_headline(c))
    want = term.lower().strip() if term else None
    out = []
    for r in rows:
        hs = by_event.get(r["id"], [])
        if want and not any(want in keywords.tokens(h["title"]) for h in hs):
            continue
        e = _event(r)
        e["primary"] = next((h for h in hs if h["is_primary"]), None)
        e["n_headlines"] = len(hs)
        out.append(e)
    return out


@router.get("/events/{event_id}")
async def event_detail(event_id: int, user: User = Depends(get_current_user)) -> dict:
    conn = await _conn()
    try:
        r = await conn.fetchrow("SELECT * FROM news_impact.events WHERE id = $1", event_id)
        if r is None:
            raise HTTPException(404, "No such event")
        cands = await conn.fetch(_CANDS + " WHERE eh.event_id = $1 ORDER BY eh.lag_s", event_id)
        onset = int(r["onset"].timestamp())
        # Every narrative / calendar headline around the trace, matched or not, for the chart.
        nearby = await conn.fetch(
            """SELECT id, title, category, kind, published_at FROM cns.headlines
               WHERE kind IN ('narrative', 'calendar') AND published_at BETWEEN $1 AND $2 ORDER BY published_at""",
            datetime.fromtimestamp(onset - TRACE_BEFORE, timezone.utc).replace(tzinfo=None),
            datetime.fromtimestamp(onset + TRACE_AFTER, timezone.utc).replace(tzinfo=None))
    finally:
        await conn.close()
    e = _event(r)
    e["headlines"] = [_headline(c) for c in cands]
    e["nearby"] = [{"id": h["id"], "title": h["title"], "category": h["category"], "kind": h["kind"],
                    "published_at": _iso(h["published_at"]),
                    "offset_s": int(h["published_at"].replace(tzinfo=timezone.utc).timestamp()) - onset} for h in nearby]
    return e


@router.get("/keywords")
async def keyword_table(
    product: str = Query("CL", pattern="^(CL|CO)$"),
    scope: str = Query("relevant", pattern="^(relevant|all)$"),
    min_n: int = Query(8, ge=2, le=500),
    user: User = Depends(get_current_user),
) -> dict:
    conn = await _conn()
    try:
        b = await _latest_build(conn)
        if b is None:
            return {"n_headlines": 0, "base_rate": None, "terms": []}
        return await keywords.keyword_table(conn, b["id"], product, scope, min_n)
    finally:
        await conn.close()


@router.get("/headlines")
async def term_headlines(
    term: str = Query(..., min_length=1, max_length=80),
    product: str = Query("CL", pattern="^(CL|CO)$"),
    scope: str = Query("relevant", pattern="^(relevant|all)$"),
    user: User = Depends(get_current_user),
) -> list[dict]:
    """Every headline containing `term`, newest first, with what the market did in the window before it."""
    conn = await _conn()
    try:
        df = await keywords.load(conn, product, scope)
    finally:
        await conn.close()
    want = term.lower().strip()
    df = df[[want in keywords.tokens(t) for t in df["title"]]].sort_values("published_at", ascending=False)
    return [{
        "id": int(r.id), "title": r.title, "category": r.category, "published_at": _iso(r.published_at),
        "event_id": None if pd.isna(r.event_id) else int(r.event_id),
        "lag_s": None if pd.isna(r.lag_s) else int(r.lag_s),
        "event_move": None if pd.isna(r.ev_move) else float(r.ev_move),
        "range_ratio": float(r.range_ratio) if np.isfinite(r.range_ratio) else None,
    } for r in df.itertuples()]
