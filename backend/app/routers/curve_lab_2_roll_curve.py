"""Curve Lab 2 roll transition across the whole curve: every front expiry as one event, for a strategy at every position.

  GET /api/curve-lab-2/roll-curve?product=CO&strategy=dfly&depth=12&price=settle

The roll-events endpoint (curve_lab_2_roll.py) follows the strategy that starts in the incoming contract N+1. This one
returns the outright prices of N, N+1, ... so the frontend (lib/roll-curve.ts) can build the strategy at every position
p: at position p it starts in contract N+p-1, so it sits in generic slot c(p) before the expiry E and in c(p-1) after
it. Its contracts stay the same through the window, as in the roll-events view.

Per event and position, also:
  base       mean daily change of those same contracts over the BASE_DAYS settlement days before the window: the
             strategy's usual drift. With monthly expiries every day is within a few weeks of some roll, so there is no
             roll-free stretch to compare with; the excess over this drift says whether the move bunches around E.
  vol        st. dev. of those daily changes, for volatility units
  level_pct  the strategy's value at the start of the window, as a percentile of generic slot c(p) over BASE_DAYS
  rolldown   median of slot c(p-1) minus median of slot c(p) over BASE_DAYS: how far the strategy usually is from the
             value of the slot it rolls into. (The whittaker smooth fit in app/curve_fit/smooth.py makes every double
             fly worth ~0 by construction, so it cannot be the reference here.)
  rolldown_static  the same gap on the window's first day: the roll-down if the day's curve shape held

Per event: the front spread c1-c2 at the start of the window and its percentile over REGIME_DAYS; which offsets fall
in the index roll (the 5th to 9th settlement day of the month, the GSCI / BCOM roll); and the offset of the other
product's front expiry if it falls in the window (Brent for WTI; WTI for Brent and CLBZZ, which expires with Brent).
"""

import statistics
import time
from bisect import bisect_left, bisect_right
from collections import defaultdict
from datetime import date, timedelta
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import get_current_user
from app.db.base import get_db
from app.db.models import User
from app.market.products import PRODUCTS
from app.routers.curve_lab_2 import STRATEGIES, Product, StrategyId

router = APIRouter(prefix="/api/curve-lab-2", tags=["curve-lab-2"])

W = 21
MAX_DEPTH = 12
BASE_DAYS = 250
MIN_BASE_DAYS = 60
REGIME_DAYS = 750
INDEX_ROLL = (5, 9)  # settlement days of the month
OTHER = {"CL": "CO", "CO": "CL", "WTCLCO": "CL"}

Price = Literal["settle", "close"]

# Responses by (product, strategy, depth, price): the whole history is rebuilt per request, ~5 s.
CACHE_TTL = 10 * 60
_cache: dict[tuple, tuple[float, dict]] = {}


def _weekdays_after(d: date, until: date) -> int:
    """Weekdays after d up to and including until (an estimate of settlement days to a future expiry)."""
    n, x = 0, d
    while x < until:
        x += timedelta(days=1)
        n += x.weekday() < 5
    return n


def _weighted(values: list[float | None], weights: tuple[int, ...]) -> float | None:
    """Weighted sum; a zero-weight leg (a month between a spaced structure's legs) may be missing."""
    if any(v is None and w for w, v in zip(weights, values)):
        return None
    return sum(w * v for w, v in zip(weights, values) if w)


def _pct(values: list[float], x: float) -> float:
    below = sum(v < x - 1e-9 for v in values)
    same = sum(abs(v - x) <= 1e-9 for v in values)
    return 100 * (below + same / 2) / len(values)


def _r(v: float | None, dp: int = 6) -> float | None:
    return None if v is None else round(v, dp)


async def _expiries(db: AsyncSession, product: str) -> list[tuple[str, date]]:
    rows = await db.execute(text("SELECT code, expiry FROM qh_contracts WHERE product = :p ORDER BY delivery_month"), {"p": product})
    return [(r.code, r.expiry) for r in rows.all()]


@router.get("/roll-curve")
async def roll_curve(
    product: Product,
    strategy: StrategyId,
    depth: int = Query(default=MAX_DEPTH, ge=1, le=MAX_DEPTH),
    price: Price = "settle",
    db: AsyncSession = Depends(get_db),
    _: User = Depends(get_current_user),
) -> dict:
    key = (product, strategy, depth, price)
    hit = _cache.get(key)
    if hit and time.monotonic() - hit[0] < CACHE_TTL:
        return hit[1]
    label, weights = STRATEGIES[strategy]
    n_legs = len(weights)
    contracts = await _expiries(db, product)
    codes = [c for c, _ in contracts]
    expiries = [e for _, e in contracts]
    index = {c: i for i, c in enumerate(codes)}

    sql = (
        "SELECT s.code, s.trade_date, s.settle AS v FROM qh_settlements s JOIN qh_contracts c ON c.code = s.code WHERE c.product = :p"
        if price == "settle"
        else "SELECT s.code, s.trade_date, b.close AS v FROM qh_settlements s JOIN qh_contracts c ON c.code = s.code "
        "LEFT JOIN qh_daily_bars b ON b.code = s.code AND b.trade_date = s.trade_date WHERE c.product = :p"
    )
    px: dict[date, dict[int, float]] = defaultdict(dict)
    for r in (await db.execute(text(sql), {"p": product})).all():
        if r.v is not None:
            px[r.trade_date][index[r.code]] = float(r.v)
        else:
            px[r.trade_date]  # the day still counts as a settlement day
    days = sorted(px)
    if not days:
        raise HTTPException(status_code=404, detail=f"No {PRODUCTS[product].label} settlements")
    pos = {d: i for i, d in enumerate(days)}
    fronts = [bisect_left(expiries, d) for d in days]

    def value(i: int, first: int) -> float | None:
        """The strategy starting in contract `first` on settlement day i."""
        p = px[days[i]]
        return _weighted([p.get(first + k) for k in range(n_legs)], weights)

    # Generic slot values (slot s = 1 .. depth) and the front spread, per day, for levels and roll-down.
    generic: list[list[float | None]] = [[value(i, fronts[i] + s - 1) for i in range(len(days))] for s in range(1, depth + 1)]
    front_spread = [
        (lambda p, f: p[f] - p[f + 1] if f in p and f + 1 in p else None)(px[d], fronts[i]) for i, d in enumerate(days)
    ]

    # Settlement day of the month (1 = first), for the index-roll window.
    nth: list[int] = []
    for i, d in enumerate(days):
        nth.append(1 if i == 0 or (d.year, d.month) != (days[i - 1].year, days[i - 1].month) else nth[-1] + 1)

    other_exp = sorted(e for _, e in await _expiries(db, OTHER[product]))

    rows_n = depth + n_legs - 1
    events = []
    for n, e in enumerate(expiries):
        j = pos.get(e)
        live = j is None and e > days[-1] and fronts[-1] == n
        if live:
            # The roll still running: E is in the future, so its offset is estimated from the weekdays left.
            j = len(days) - 1 + _weekdays_after(days[-1], e)
        if j is None or j < W + MIN_BASE_DAYS or n + n_legs > len(codes) or (not live and bisect_left(expiries, e) != n):
            continue
        if j - W >= len(days):
            continue
        start = j - W
        offsets = range(-W, W + 1)
        dates: list[str | None] = []
        matrix: list[list[float | None]] = [[] for _ in range(rows_n)]
        index_roll: list[bool] = []
        for t in offsets:
            i = j + t
            if i >= len(days):
                dates.append(None)
                index_roll.append(False)
                for row in matrix:
                    row.append(None)
                continue
            d = days[i]
            dates.append(d.isoformat())
            index_roll.append(INDEX_ROLL[0] <= nth[i] <= INDEX_ROLL[1])
            p = px[d]
            for k, row in enumerate(matrix):
                c = n + k
                # A contract has no price after its own expiry (and none if it is not listed yet).
                alive = c < len(codes) and (expiries[c] >= d)
                row.append(_r(p.get(c)) if alive else None)

        lo = max(0, start - BASE_DAYS)
        positions = []
        for s in range(1, depth + 1):
            first = n + s - 1
            if first + n_legs > len(codes):
                positions.append(None)
                continue
            series = [value(i, first) for i in range(lo, start + 1)]
            moves = [b - a for a, b in zip(series, series[1:]) if a is not None and b is not None]
            hist = [v for v in generic[s - 1][lo:start] if v is not None]
            here = generic[s - 1][start]
            prev = [v for v in generic[s - 2][lo:start] if v is not None] if s > 1 else []
            prev_here = generic[s - 2][start] if s > 1 else None
            enough = len(moves) >= MIN_BASE_DAYS
            positions.append({
                "base": _r(statistics.fmean(moves)) if enough else None,
                "vol": _r(statistics.stdev(moves)) if enough else None,
                "level": _r(here),
                "level_pct": _r(_pct(hist, here), 1) if here is not None and len(hist) >= MIN_BASE_DAYS else None,
                "rolldown": _r(statistics.median(prev) - statistics.median(hist)) if len(prev) >= MIN_BASE_DAYS and len(hist) >= MIN_BASE_DAYS else None,
                "rolldown_static": _r(prev_here - here) if prev_here is not None and here is not None else None,
            })

        fs_hist = [v for v in front_spread[max(0, start - REGIME_DAYS) : start] if v is not None]
        fs = front_spread[start]
        k0 = bisect_left(other_exp, days[start])
        k1 = bisect_right(other_exp, days[min(j + W, len(days) - 1)] if j + W < len(days) else e + timedelta(days=40))
        # An expiry after the latest settlement gets its offset from the weekdays left, like a live E.
        other = [(pos[x] if x in pos else len(days) - 1 + _weekdays_after(days[-1], x)) - j for x in other_exp[k0:k1] if x in pos or x > days[-1]]
        events.append({
            "out": codes[n][len(product):],
            "expiry": e.isoformat(),
            "live": live,
            "rows": [codes[n + k][len(product):] if n + k < len(codes) else None for k in range(rows_n)],
            "dates": dates,
            "px": matrix,
            "index_roll": index_roll,
            "front_spread": _r(fs),
            "front_spread_pct": _r(_pct(fs_hist, fs), 1) if fs is not None and len(fs_hist) >= MIN_BASE_DAYS else None,
            "other_expiry": other[0] if other else None,
            "positions": positions,
        })

    if not events:
        raise HTTPException(status_code=404, detail=f"No {PRODUCTS[product].label} expiries in the data")
    out = {
        "product": product,
        "product_label": PRODUCTS[product].label,
        "other_label": PRODUCTS[OTHER[product]].label,
        "strategy": strategy,
        "strategy_label": label,
        "weights": list(weights),
        "depth": depth,
        "price": price,
        "window": W,
        "base_days": BASE_DAYS,
        "last": days[-1].isoformat(),
        "events": events,
    }
    _cache[key] = (time.monotonic(), out)
    return out
