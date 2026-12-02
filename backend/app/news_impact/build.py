"""Build (and refresh) the news_impact tables.

`run_update` is the one job: fetch any weekday of the front CL / CO time and sales not cached yet (from the first
headline to yesterday), then rebuild every burst, attribution and headline reaction from the cache. One job at a
time; its progress is in `state`. Also runnable from the command line:

    .venv\\Scripts\\python -m app.news_impact.build            # fetch missing days, then build
    .venv\\Scripts\\python -m app.news_impact.build --no-fetch # build from what is cached
"""

import argparse
import asyncio
import json
import logging
from dataclasses import asdict
from datetime import date, datetime, timedelta, timezone

import asyncpg
import numpy as np
import pandas as pd

from app.config import settings
from app.news_impact import pipeline as P
from app.news_impact import tas_cache as C

logger = logging.getLogger(__name__)

state: dict = {"running": False, "phase": "idle", "detail": None, "error": None, "finished_at": None}


def dsn() -> str:
    return settings.database_url.replace("postgresql+asyncpg://", "postgresql://")


async def load_headlines(conn: asyncpg.Connection) -> pd.DataFrame:
    rows = await conn.fetch("SELECT id, published_at, kind, category FROM cns.headlines WHERE kind IN ('narrative', 'calendar')")
    h = pd.DataFrame([dict(r) for r in rows], columns=["id", "published_at", "kind", "category"])
    # `timestamp without time zone`, always UTC in this table.
    h["t"] = ((pd.to_datetime(h["published_at"]) - pd.Timestamp(0)) // pd.Timedelta(seconds=1)).astype("int64")
    return h.sort_values("t").reset_index(drop=True)


def compute(heads: pd.DataFrame) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame, dict]:
    """Blocking. Bursts, their candidate headlines and every headline's reaction, from the cached days."""
    events, reacts, days = [], [], {}
    ht = heads["t"].to_numpy()
    hid = heads["id"].to_numpy()
    for root in C.PRODUCTS:
        cached = C.cached_days(root)
        days[root] = [d.isoformat() for d in cached]
        for i, (d, path) in enumerate(cached.items()):
            state["detail"] = f"{root} {d} ({i + 1}/{len(cached)})"
            try:
                s = C.per_second(path)
            except Exception as exc:  # a file still being written, or a corrupt one: skip the day this build
                logger.warning("news-impact: skipping %s (%s)", path.name, exc)
                continue
            if len(s) < P.BASE_MIN_S:
                continue
            f = P.features(s)
            contract = path.name.split("_")[0]
            ev = P.detect(root, contract, s, f)
            events += ev
            lo, hi = np.searchsorted(ht, s.index[0]), np.searchsorted(ht, s.index[-1], "right")
            onsets = np.array([e["onset"] for e in ev], dtype="int64")
            reacts += P.reactions(root, s, f, onsets, hid[lo:hi], ht[lo:hi])
    ev = pd.DataFrame(events)
    if ev.empty:
        return ev, pd.DataFrame(), pd.DataFrame(reacts), days
    ev["key"] = ev["product"] + ":" + ev["onset"].astype(str)
    cands = P.attribute(ev, heads)
    ev["scheduled"] = ev["key"].isin(set(cands.loc[cands["is_print"], "event_key"]))
    return ev, cands, pd.DataFrame(reacts), days


def _ts(t: int) -> datetime:
    return datetime.fromtimestamp(int(t), tz=timezone.utc)


async def write(conn: asyncpg.Connection, ev: pd.DataFrame, cands: pd.DataFrame, reacts: pd.DataFrame, days: dict) -> int:
    async with conn.transaction():
        await conn.execute("TRUNCATE news_impact.events, news_impact.event_headlines, news_impact.headline_reactions RESTART IDENTITY")
        ids: dict[str, int] = {}
        for e in ev.itertuples():
            ids[e.key] = await conn.fetchval(
                """INSERT INTO news_impact.events (product, contract, onset, peak, burst_end, price_before, direction,
                   move_ticks, peak_ticks, range_ticks, volume, sweeps, net_aggr, range_ratio, vol_ratio, score, scheduled)
                   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id""",
                e.product, e.contract, _ts(e.onset), _ts(e.peak), _ts(e.end), e.price_before, e.direction, e.move_ticks,
                e.peak_ticks, e.range_ticks, e.volume, e.sweeps, e.net_aggr, e.range_ratio, e.vol_ratio, e.score,
                bool(e.scheduled))
        if not cands.empty:
            await conn.copy_records_to_table(
                "event_headlines", schema_name="news_impact",
                columns=["event_id", "headline_id", "lag_s", "weight", "is_primary", "is_print"],
                records=[(ids[r.event_key], r.headline_id, r.lag_s, r.weight, bool(r.is_primary), bool(r.is_print))
                         for r in cands.itertuples()])
        if not reacts.empty:
            await conn.copy_records_to_table(
                "headline_reactions", schema_name="news_impact",
                columns=["headline_id", "product", "move_ticks", "range_ratio", "vol_ratio", "event_id"],
                records=[(r.headline_id, r.product, r.move_ticks, r.range_ratio, r.vol_ratio,
                          None if pd.isna(r.onset) else ids.get(f"{r.product}:{int(r.onset)}"))
                         for r in reacts.itertuples()])
        all_days = sorted({d for ds in days.values() for d in ds})
        params = {"thresholds": {k: asdict(v) for k, v in P.THRESHOLDS.items()}, "window_s": P.WINDOW_S,
                  "base_s": P.BASE_S, "merge_s": P.MERGE_S, "hold_s": P.HOLD_S, "lag": [P.LAG_MIN, P.LAG_MAX],
                  "print_lag": list(P.PRINT_LAG)}
        return await conn.fetchval(
            "INSERT INTO news_impact.builds (first_day, last_day, days, params) VALUES ($1, $2, $3, $4) RETURNING id",
            date.fromisoformat(all_days[0]) if all_days else None, date.fromisoformat(all_days[-1]) if all_days else None,
            json.dumps(days), json.dumps(params))


def fetch_missing() -> int:
    """Blocking. Fetch every weekday not cached, from the first headline day to yesterday. Returns days fetched."""
    first, end = date(2026, 8, 25), date.today() - timedelta(days=1)
    n = 0
    for root in C.PRODUCTS:
        todo = C.missing_days(root, first, end)
        if not todo:
            continue
        fronts = C.front_by_day(root, todo[0], todo[-1])
        for i, d in enumerate(todo):
            code = fronts.get(d)
            if code is None:  # no settlement that day: a holiday
                continue
            state["detail"] = f"{code} {d} ({i + 1}/{len(todo)})"
            fills = C.fetch_day(root, code, d)
            logger.info("news-impact: cached %s %s (%d fills)", code, d, fills)
            n += 1
    return n


async def run_update(fetch: bool = True) -> None:
    if state["running"]:
        return
    state.update(running=True, error=None, detail=None)
    try:
        if fetch:
            state["phase"] = "fetching"
            await asyncio.to_thread(fetch_missing)
        state["phase"] = "building"
        conn = await asyncpg.connect(dsn())
        try:
            heads = await load_headlines(conn)
            ev, cands, reacts, days = await asyncio.to_thread(compute, heads)
            state["phase"] = "writing"
            await write(conn, ev, cands, reacts, days)
        finally:
            await conn.close()
        from app.news_impact import keywords

        keywords.invalidate()
        state["phase"] = "idle"
    except Exception as exc:  # surfaced on /status; the previous build stays in place
        logger.exception("news-impact update failed")
        state.update(phase="failed", error=str(exc))
    finally:
        state.update(running=False, detail=None, finished_at=datetime.now(timezone.utc).isoformat())


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    ap = argparse.ArgumentParser()
    ap.add_argument("--no-fetch", action="store_true")
    a = ap.parse_args()
    asyncio.run(run_update(fetch=not a.no_fetch))
    print(state)
