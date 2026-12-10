"""Curve Fitting: model fits of a product's settlement curve, and the rich/cheap of the structures on it.

  GET /api/curve-fitting/pca   PCA of the curve over a window ending on a date (app/curve_fit/pca.py), with every
                               spread / fly / double fly on it scored against the PCA fair value

The panel is the curve in generic slots c(first_slot) .. c(first_slot + slots - 1) on each settlement day, c1 being
the first contract whose expiry is on or after the day (as in app/qh/curve.py), from qh_settlements. A day is kept
only when every slot has a settlement. Daily changes are contract-consistent (see app/curve_fit/pca.py), so the
roll does not enter the covariance.

When the history allows, the same model is also fitted on the window just before (ending `window` days earlier)
and the |cos| between the two fits' loadings is returned as `stability`.
"""

from bisect import bisect_left
from collections import defaultdict
from datetime import date, timedelta

import numpy as np
from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import get_current_user
from app.curve_fit import pca
from app.db.base import get_db
from app.db.models import User
from app.qh.products import PRODUCTS
from app.routers.curve_lab_2 import STRATEGIES, Product

router = APIRouter(prefix="/api/curve-fitting", tags=["curve-fitting"])

MAX_SLOT = 36  # slots synced (app/qh/sync.py SETTLE_SLOTS)


def _r(a: np.ndarray, dp: int = 4) -> list:
    return np.round(a, dp).tolist()


async def _panel(db: AsyncSession, product: str, first_slot: int, n: int, start: date, end: date):
    """Settlement days in [start, end] with every slot present: (days, X, D, codes per slot on each day).

    D[t] (t >= 1) is the change from day t-1 of the contracts in the slots on day t; NaN where one was missing."""
    contracts = (
        await db.execute(
            text("SELECT code, expiry FROM qh_contracts WHERE product = :p AND expiry >= :s ORDER BY delivery_month"),
            {"p": product, "s": start},
        )
    ).all()
    codes = [c.code for c in contracts]
    expiries = [c.expiry for c in contracts]
    rows = (
        await db.execute(
            text(
                "SELECT s.code, s.trade_date, s.settle FROM qh_settlements s JOIN qh_contracts c ON c.code = s.code "
                "WHERE c.product = :p AND s.trade_date BETWEEN :s AND :e"
            ),
            {"p": product, "s": start, "e": end},
        )
    ).all()
    px: dict[date, dict[str, float]] = defaultdict(dict)
    for r in rows:
        px[r.trade_date][r.code] = r.settle
    days, X, held = [], [], []
    for d in sorted(px):
        lo = bisect_left(expiries, d) + first_slot - 1
        slot_codes = codes[lo : lo + n]
        if len(slot_codes) < n:
            continue
        q = px[d]
        vals = [q.get(c) for c in slot_codes]
        if any(v is None for v in vals):
            continue
        days.append(d)
        X.append(vals)
        held.append(slot_codes)
    X = np.array(X, dtype=float).reshape(len(days), n)
    D = np.full_like(X, np.nan)
    for t in range(1, len(days)):
        prev = px[days[t - 1]]
        for j, c in enumerate(held[t]):
            p = prev.get(c)
            if p is not None:
                D[t, j] = X[t, j] - p
    return days, X, D, held


@router.get("/pca")
async def pca_fit(
    product: Product,
    asof: date | None = None,
    window: int = Query(default=250, ge=40, le=1500),
    factors: int = Query(default=3, ge=1, le=6),
    first_slot: int = Query(default=1, ge=1, le=12),
    slots: int = Query(default=18, ge=4, le=MAX_SLOT),
    basis: pca.Basis = "changes",
    db: AsyncSession = Depends(get_db),
    _: User = Depends(get_current_user),
) -> dict:
    if first_slot + slots - 1 > MAX_SLOT:
        raise HTTPException(status_code=422, detail=f"Slots run past c{MAX_SLOT}; lower the first slot or the count")
    if factors >= slots:
        raise HTTPException(status_code=422, detail="Use fewer factors than slots")
    end = asof or date.today()
    # Two windows plus one day of settlement days, as calendar days with room for holidays.
    start = end - timedelta(days=int((2 * window + 1) * 7 / 5) + 30)
    days, X_all, D_all, held = await _panel(db, product, first_slot, slots, start, end)
    if len(days) < window + 1:
        raise HTTPException(
            status_code=404,
            detail=f"Only {len(days)} settlement days with c{first_slot}–c{first_slot + slots - 1} all settled up to {end}; "
            f"need {window + 1}. Shorten the window or the curve.",
        )

    def window_fit(stop: int):
        X = X_all[stop - window : stop]
        D = D_all[stop - window + 1 : stop]
        D = D[~np.isnan(D).any(axis=1)]
        if len(D) < slots + 2:
            raise HTTPException(status_code=422, detail="Too few complete daily changes in the window for this many slots")
        return X, pca.fit(X, D, factors, basis)

    T = len(days)
    X, f = window_fit(T)
    stab = None
    if T - window >= window + 1:
        stab = pca.stability(window_fit(T - window)[1].loadings, f.loadings)

    root = product
    refs = held[-1]  # contracts in the slots on the as-of day
    slot_nums = list(range(first_slot, first_slot + slots))

    def label_gd(legs: list[int]) -> str:
        return root + "-".join(str(slot_nums[j]) for j in legs)

    def label_rd(legs: list[int]) -> str:
        return refs[legs[0]] + "".join("-" + refs[j][len(root):] for j in legs[1:])

    structures = []
    for sid, (name, weights) in STRATEGIES.items():
        span = len(weights)
        for p in range(slots - span + 1):
            w = np.zeros(slots)
            w[p : p + span] = weights
            legs = [int(j) for j in np.flatnonzero(w)]
            ev = pca.evaluate(w, X, f)
            structures.append({
                "id": f"{sid}:{p}",
                "strategy": sid,
                "strategy_label": name,
                "legs": legs,
                "weights": [float(w[j]) for j in legs],
                "gd": label_gd(legs),
                "rd": label_rd(legs),
                **{k: (None if v is None else (round(v, 6) if isinstance(v, float) else v)) for k, v in ev.items() if k not in ("exposures", "hedge")},
                "exposures": [round(b, 6) for b in ev["exposures"]],
                "hedge": None if ev["hedge"] is None else [round(ev["hedge"][j], 4) for j in legs],
            })

    total = float(f.values.sum())
    return {
        "product": product,
        "product_label": PRODUCTS[product].label,
        "asof": days[-1].isoformat(),
        "window": window,
        "factors": factors,
        "basis": basis,
        "first_slot": first_slot,
        "slots": [f"c{s}" for s in slot_nums],
        "refs": [c[len(root):] for c in refs],
        "eigenvalues": _r(f.values, 8),
        "explained": _r(f.values / total if total > 0 else f.values, 6),
        "loadings": _r(f.loadings.T, 6),  # k x N
        "stability": None if stab is None else [round(s, 4) for s in stab],
        "dates": [d.isoformat() for d in days[T - window :]],
        "levels": _r(X),
        "fitted": _r(f.fitted),
        "scores": _r(f.scores),
        "structures": structures,
    }
