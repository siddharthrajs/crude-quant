"""Curve Lab 2 Seasonality: one running strategy replayed on the same contract months of every earlier year.

  POST /api/curve-lab-2/seasonality   {"legs": [{"code": "CLZ27-F28", "coef": 1}, {"code": "COZ27-F28", "coef": -0.5}]}

Several strategies, each times its coefficient, are added into one net strategy, and only that is analyzed. They are
netted contract by contract: CLZ27-F28 + CLF28-G28 is CLZ27-G28, so a contract that cancels out needs no price and
its expiry ends nothing.

The year-k line is the same strategy with every leg moved back k years (CLZ27-F28 -> CLZ26-F27 -> CLZ25-F26 ...),
priced on every day all its legs have a price, up to the expiry of the first leg to expire. Contract months are never
mixed: a generic c1-c2 is a different spread in each calendar month, so its seasonality is mostly the roll.

Only price levels are returned; the monthly changes and their statistics are worked out in the frontend
(frontend/src/lib/curve-seasonality.ts), so excluding a year or changing the window needs no refetch.
Codes, weights and composites are those of curve_lab_2_distribution.py (running codes only).
"""

from collections import defaultdict
from dataclasses import replace
from datetime import date
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import get_current_user
from app.db.base import get_db
from app.db.models import User
from app.routers.curve_lab_2_distribution import MAX_PARTS, Code, LegIn, Strategy, parse_strategy

router = APIRouter(prefix="/api/curve-lab-2/seasonality", tags=["curve-lab-2"])

Price = Literal["settle", "close"]
# The first delivery year in the market data tables.
FIRST_YEAR = 2011


def shift_contract(code: str, years: int) -> str:
    """The same delivery month `years` earlier: ('CLZ27', 2) -> 'CLZ25'."""
    return f"{code[:-2]}{int(code[-2:]) - years:02d}"


def shift_strategy(strat: Strategy, years: int) -> Strategy:
    """The same strategy with every leg `years` earlier."""

    def shifted(code: Code) -> Code:
        legs = tuple(shift_contract(c, years) for c in code.legs)
        root = len(code.product)
        return replace(code, legs=legs, text=code.product + "-".join(c[root:] for c in legs))

    return Strategy(tuple((coef, shifted(code)) for coef, code in strat.parts))


def net_weights(strat: Strategy) -> dict[str, float]:
    """Contract -> its weight summed over every part; contracts that cancel out are dropped."""
    net: dict[str, float] = defaultdict(float)
    for coef, code in strat.parts:
        for w, c in zip(code.weights, code.legs):
            net[c] += coef * w
    return {c: round(w, 9) for c, w in net.items() if abs(w) > 1e-9}


class SeasonalityIn(BaseModel):
    legs: list[LegIn] = Field(max_length=MAX_PARTS)
    price: Price = "settle"


@router.post("")
async def seasonality(body: SeasonalityIn, db: AsyncSession = Depends(get_db), _: User = Depends(get_current_user)) -> dict:
    strat = parse_strategy("", body.legs, "Strategy")
    for code in strat.codes:
        if code.mode != "RD":
            raise HTTPException(422, f"{code.text}: seasonality needs contract months, e.g. {code.product}Z26-F27, not generic slots")
        # Delivery months as (year, month letter); the letters are in calendar order.
        root = len(code.product)
        keys = [(int(c[-2:]), c[root]) for c in code.legs]
        if any(b <= a for a, b in zip(keys, keys[1:])):
            raise HTTPException(422, f"{code.text}: legs must run from the nearest contract to the furthest")
    net = net_weights(strat)
    if not net:
        raise HTTPException(422, f"{strat.text}: the strategies cancel out, so there is nothing left to analyze")
    # Every vintage nets the same way: shifting the years moves all contracts together.
    earliest = 2000 + min(int(c[-2:]) for c in net)
    vintages = [{shift_contract(c, k): w for c, w in net.items()} for k in range(max(earliest - FIRST_YEAR, 0) + 1)]
    wanted = sorted({c for legs in vintages for c in legs})

    contracts = {
        r.code: r
        for r in (await db.execute(text("SELECT code, product, expiry FROM qh_contracts WHERE code = ANY(:c)"), {"c": wanted})).all()
    }
    missing = [c for c in net if c not in contracts]
    if missing:
        raise HTTPException(404, f"No contract {', '.join(missing)} in the market data tables")
    # The first leg to expire ends the strategy and names its year.
    front = min(net, key=lambda c: contracts[c].expiry)
    base_year = 2000 + int(front[-2:])

    sql = (
        "SELECT code, trade_date, settle AS v FROM qh_settlements WHERE code = ANY(:c) AND settle IS NOT NULL"
        if body.price == "settle"
        else "SELECT code, trade_date, close AS v FROM qh_daily_bars WHERE code = ANY(:c) AND close IS NOT NULL"
    )
    quotes: dict[str, dict[date, float]] = defaultdict(dict)
    for r in (await db.execute(text(sql), {"c": wanted})).all():
        quotes[r.code][r.trade_date] = float(r.v)
    newest = (
        await db.execute(
            text("SELECT c.product, max(s.trade_date) AS d FROM qh_settlements s JOIN qh_contracts c ON c.code = s.code WHERE c.product = ANY(:p) GROUP BY c.product"),
            {"p": sorted({contracts[c].product for c in net})},
        )
    ).all()
    latest = min((r.d for r in newest), default=None)

    # Every contract's expiry per product, so the frontend can say which generic slot (c1, c2, ...) a leg was in.
    expiries: dict[str, dict[str, date]] = defaultdict(dict)
    for r in (
        await db.execute(
            text("SELECT code, product, expiry FROM qh_contracts WHERE product = ANY(:p) ORDER BY expiry"),
            {"p": sorted(strat.products)},
        )
    ).all():
        expiries[r.product][r.code] = r.expiry

    series = []
    for k, legs in enumerate(vintages):
        if any(c not in contracts for c in legs):
            continue
        expiry = min(contracts[c].expiry for c in legs)
        days = sorted(d for d in set.intersection(*(set(quotes[c]) for c in legs)) if d <= expiry)
        if not days:
            continue
        series.append({
            "year": base_year - k,
            "shift": k,
            "code": shift_strategy(strat, k).text,
            "expiry": expiry.isoformat(),
            "dates": [d.isoformat() for d in days],
            "values": [round(sum(w * quotes[c][d] for c, w in legs.items()), 6) for d in days],
        })
    return {
        "code": strat.text,
        "label": strat.label,
        "net": [{"contract": c, "weight": net[c]} for c in sorted(net, key=lambda c: (contracts[c].expiry, c))],
        # Each strategy as typed, with its legs' expiries (null for a contract the tables don't have).
        "parts": [
            {
                "code": code.text,
                "product": code.product,
                "expiries": [e.isoformat() if (e := expiries[code.product].get(c)) else None for c in code.legs],
            }
            for code in strat.codes
        ],
        "product_expiries": {p: [e.isoformat() for e in by_code.values()] for p, by_code in expiries.items()},
        "price": body.price,
        "expiry": contracts[front].expiry.isoformat(),
        # The newest settlement every product has: a month is only complete once this has passed its last weekday.
        "latest": latest.isoformat() if latest else None,
        "series": series,
    }
