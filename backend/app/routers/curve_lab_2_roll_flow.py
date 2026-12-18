"""Curve Lab 2 roll order flow: who aggresses in the first four contracts, their spreads and flies, around each expiry.

  GET /api/curve-lab-2/roll-flow?product=CL     every roll: daily aggressor flow, price, OI

Everything is read from Postgres: aggressor volume from qh_daily_bars (volume, buy_volume, sell_volume), settlements
and open interest from qh_settlements.

The events, the E-relative axis and the sections are the roll view's (curve_lab_2_roll.py). For each roll (front N
expiring on E) the instruments are fixed for the whole window -- N, N+1, N+2, N+3, the spreads N/N+1, N+1/N+2,
N+2/N+3 and the flies N/N+1/N+2, N+1/N+2/N+3 -- so a series never jumps when the generic slots shift. The roll
still running (its front not expired yet) is the last event, flagged `live`, with its days up to the latest
settlement placed by counting the exchange business days left to its expiry.

/roll-flow, per instrument and settlement day (offset -window .. +window):
  lots  lots traded, net  lots bought minus sold by the aggressor -- from the instrument's daily bars, available
        from BARS_FROM
  px    settlement (spreads and flies from their legs' settlements); and oi of the four outrights
A value is null before BARS_FROM and for an instrument with no daily bars stored at all (spreads and flies, unless
the loader stores them), and 0 on a day with bars for the product but none for that instrument.
"""

import asyncio
import time
from datetime import date

import pandas as pd
from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import get_current_user
from app.db.base import get_db
from app.db.models import User
from app.market.products import PRODUCTS
from app.quant.calendar import _ice_bday, _nymex_bday
from app.routers.curve_lab_2_roll import roll_events

router = APIRouter(prefix="/api/curve-lab-2", tags=["curve-lab-2"])

ROLES = [
    ("N", "outright"), ("N+1", "outright"), ("N+2", "outright"), ("N+3", "outright"),
    ("N/N+1", "spread"), ("N+1/N+2", "spread"), ("N+2/N+3", "spread"),
    ("N/N+1/N+2", "fly"), ("N+1/N+2/N+3", "fly"),
]
# The daily bars have real buy and sell volume from this trade date on (zero before).
BARS_FROM = date(2024, 7, 15)

def _instrument_codes(root: str, contracts: list[str]) -> list[str]:
    """Outrights, adjacent spreads and flies of `contracts` (codes in delivery order): CLZ26, ..., CLZ26-F27, ...,
    CLZ26-F27-G27, ..."""
    legs = [c[len(root):] for c in contracts]
    spreads = [f"{root}{a}-{b}" for a, b in zip(legs, legs[1:])]
    flies = [f"{root}{a}-{b}-{c}" for a, b, c in zip(legs, legs[1:], legs[2:])]
    return [*contracts, *spreads, *flies]


async def _daily_bars(db: AsyncSession, codes: set[str], start: date) -> tuple[dict[tuple[str, date], tuple[int, int, int]], set[date]]:
    """{(code, day): (volume, buy, sell)} from qh_daily_bars since `start`, and the days on or after BARS_FROM with
    any bar for these codes."""
    rows = (
        await db.execute(
            text(
                """SELECT code, trade_date, volume, buy_volume, sell_volume FROM qh_daily_bars
                   WHERE code = ANY(:c) AND trade_date >= :a AND buy_volume IS NOT NULL AND sell_volume IS NOT NULL"""
            ),
            {"c": sorted(codes), "a": start},
        )
    ).all()
    out = {(r.code, r.trade_date): (int(r.volume or 0), int(r.buy_volume), int(r.sell_volume)) for r in rows}
    days = {d for _, d in out if d >= BARS_FROM}
    return out, days


async def _live_event(db: AsyncSession, product: str, contracts: list[str], done: list[dict], win: int) -> dict | None:
    """The roll still running: the front that has not expired yet, on the same E-relative axis. Days up to the
    latest settlement get offsets counted back from E through the exchange business days still to come (the
    calendar the expiry rule uses; Brent's can be a day out around a UK bank holiday ICE trades through)."""
    days = [
        r.trade_date
        for r in (
            await db.execute(
                text(
                    """SELECT DISTINCT s.trade_date FROM qh_settlements s JOIN qh_contracts c ON c.code = s.code
                       WHERE c.product = :p ORDER BY s.trade_date DESC LIMIT :n"""
                ),
                {"p": product, "n": 2 * win + 1},
            )
        ).all()
    ]
    if not days:
        return None
    last = days[0]
    row = (
        await db.execute(
            text("SELECT code, expiry FROM qh_contracts WHERE product = :p AND expiry > :d ORDER BY delivery_month LIMIT 1"),
            {"p": product, "d": last},
        )
    ).first()
    if row is None or any(e["expiry"] == row.expiry.isoformat() for e in done):
        return None
    n = contracts.index(row.code)
    if n + 2 >= len(contracts):
        return None
    bday = _nymex_bday() if PRODUCTS[product].rule == "cl" else _ice_bday()
    ahead = len(pd.date_range(pd.Timestamp(last) + bday, pd.Timestamp(row.expiry), freq=bday))  # business days after `last` up to E
    dates: list[str | None] = [None] * (2 * win + 1)
    for i, d in enumerate(days):
        t = -ahead - i
        if t >= -win:
            dates[t + win] = d.isoformat()
    strip = len(product)
    first_day = next((d for d in dates if d), None)
    back = False
    if first_day:
        p = dict(
            (await db.execute(
                text("SELECT code, settle FROM qh_settlements WHERE trade_date = :d AND code = ANY(:c)"),
                {"d": date.fromisoformat(first_day), "c": contracts[n:n + 2]},
            )).all()
        )
        back = None not in (p.get(contracts[n]), p.get(contracts[n + 1])) and p[contracts[n]] > p[contracts[n + 1]]
    return {
        "out": contracts[n][strip:],
        "in": contracts[n + 1][strip:],
        "expiry": row.expiry.isoformat(),
        "back": back,
        "L": None,
        "dates": dates,
        "live": True,
    }


Picked = list[tuple[dict, list[date | None], list[str], list[str]]]
# The roll view's events change once a day but take ~30-60 s to build against a remote database: kept in memory
# for ROLLS_TTL. product -> (built at, rolls, picked)
ROLLS_TTL = 10 * 60
_rolls_cache: dict[str, tuple[float, dict, Picked]] = {}
_rolls_locks: dict[str, asyncio.Lock] = {}


async def _rolls(product: str, db: AsyncSession, user: User) -> tuple[dict, Picked]:
    async with _rolls_locks.setdefault(product, asyncio.Lock()):
        hit = _rolls_cache.get(product)
        if hit and time.monotonic() - hit[0] < ROLLS_TTL:
            return hit[1], hit[2]
        rolls, picked = await _build_rolls(product, db, user)
        _rolls_cache[product] = (time.monotonic(), rolls, picked)
        return rolls, picked


async def _build_rolls(product: str, db: AsyncSession, user: User) -> tuple[dict, Picked]:
    """The roll view's events whose window reaches BARS_FROM, then the roll still running, each with its days,
    its four outright legs and its instrument codes in ROLES order."""
    rolls = await roll_events(product=product, strategy="spread", db=db, _=user)
    contracts = [r.code for r in (await db.execute(text("SELECT code FROM qh_contracts WHERE product = :p ORDER BY delivery_month"), {"p": product})).all()]
    index = {c: i for i, c in enumerate(contracts)}
    live = await _live_event(db, product, contracts, rolls["events"], rolls["window"])
    picked = []
    for e in [*rolls["events"], *([live] if live else [])]:
        days = [date.fromisoformat(d) if d else None for d in e["dates"]]
        if not any(d and d >= BARS_FROM for d in days):
            continue
        n = index.get(product + e["out"])
        if n is None or n + 4 > len(contracts):
            continue
        legs = contracts[n:n + 4]
        picked.append((e, days, legs, _instrument_codes(product, legs)))
    if not picked:
        raise HTTPException(status_code=404, detail="No roll since order flow data starts")
    return rolls, picked


@router.get("/roll-flow")
async def roll_flow(
    product: str = Query(pattern="^(CL|CO)$"),
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
) -> dict:
    rolls, picked = await _rolls(product, db, user)
    win = rolls["window"]
    codes = {c for *_, cs in picked for c in cs}
    outrights = sorted({c for _, _, legs, _ in picked for c in legs})
    start = min(d for _, ds, _, _ in picked for d in ds if d)
    bars, bar_days = await _daily_bars(db, codes, max(start, BARS_FROM))
    stored = {c for c, _ in bars}
    px_rows = (
        await db.execute(
            text("SELECT code, trade_date, settle, oi FROM qh_settlements WHERE code = ANY(:codes) AND trade_date >= :a"),
            {"codes": outrights, "a": start},
        )
    ).all()
    px = {(r.code, r.trade_date): r.settle for r in px_rows}
    oi = {(r.code, r.trade_date): r.oi for r in px_rows}

    def leg_px(legs: list[str], d: date, weights: tuple[int, ...]) -> float | None:
        vals = [px.get((c, d)) for c in legs]
        return None if any(v is None for v in vals) else round(sum(w * v for w, v in zip(weights, vals)), 4)

    events = []
    for e, days, legs, cs in picked:
        groups = [
            *[([legs[i]], (1,)) for i in range(4)],
            *[(legs[i:i + 2], (1, -1)) for i in range(3)],
            *[(legs[i:i + 3], (1, -2, 1)) for i in range(2)],
        ]
        lots = [[None] * len(days) for _ in cs]
        net = [[None] * len(days) for _ in cs]
        px_s = [[None] * len(days) for _ in cs]
        oi_s = [[None] * len(days) for _ in range(4)]
        for t, d in enumerate(days):
            if d is None:
                continue
            for i, c in enumerate(cs):
                px_s[i][t] = leg_px(groups[i][0], d, groups[i][1])
                if d in bar_days and c in stored:
                    v, b, s = bars.get((c, d), (0, 0, 0))
                    lots[i][t], net[i][t] = v, b - s
            for i in range(4):
                oi_s[i][t] = oi.get((legs[i], d))
        events.append({
            "out": e["out"], "in": e["in"], "expiry": e["expiry"], "back": e["back"], "L": e["L"],
            "live": e.get("live", False), "dates": e["dates"], "codes": cs,
            "lots": lots, "net": net, "px": px_s, "oi": oi_s,
        })

    covered = sorted(bar_days)
    return {
        "product": product,
        "product_label": PRODUCTS[product].label,
        "window": win,
        "crossover": rolls["crossover"],
        "sections": rolls["sections"],
        "roles": [{"id": r, "kind": k} for r, k in ROLES],
        "coverage": {
            "first": covered[0].isoformat() if covered else None,
            "last": covered[-1].isoformat() if covered else None,
            "days": len(covered),
        },
        "events": events,
    }
