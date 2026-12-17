"""Curve Fitting: model fits of a product's settlement curve, and the rich/cheap of the structures on it.

  GET /api/curve-fitting/kinks every spread / fly / double fly against two fair values, PCA and a smooth fit
                               (app/curve_fit/smooth.py); confirmed kinks are where both agree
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
import time
from datetime import date, timedelta

import numpy as np
from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import get_current_user
from app.curve_fit import live, pca, smooth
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


async def _fit(db: AsyncSession, product: str, asof: date | None, window: int, factors: int, first_slot: int, slots: int, basis: pca.Basis):
    """The panel over `window` settlement days ending on `asof`, its PCA fit, and the stability against the window before."""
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
    return days[T - window :], X, f, held, stab


def _labels(product: str, held: list[list[str]], first_slot: int, slots: int):
    root = product
    refs = held[-1]  # contracts in the slots on the as-of day
    slot_nums = list(range(first_slot, first_slot + slots))

    def label_gd(legs: list[int]) -> str:
        return root + "-".join(str(slot_nums[j]) for j in legs)

    def label_rd(legs: list[int]) -> str:
        return refs[legs[0]] + "".join("-" + refs[j][len(root):] for j in legs[1:])

    return refs, slot_nums, label_gd, label_rd


def _round(v):
    return None if v is None else (round(v, 6) if isinstance(v, float) else v)


def _structures(slots: int, skip_outright: bool = False):
    """(id, strategy id, label, weight vector) for every strategy at every point on the curve."""
    for sid, (name, weights) in STRATEGIES.items():
        if skip_outright and sid == "outright":
            continue
        span = len(weights)
        for p in range(slots - span + 1):
            w = np.zeros(slots)
            w[p : p + span] = weights
            yield f"{sid}:{p}", sid, name, w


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
    dates, X, f, held, stab = await _fit(db, product, asof, window, factors, first_slot, slots, basis)
    refs, slot_nums, label_gd, label_rd = _labels(product, held, first_slot, slots)

    structures = []
    for sid_p, sid, name, w in _structures(slots):
        legs = [int(j) for j in np.flatnonzero(w)]
        ev = pca.evaluate(w, X, f)
        structures.append({
            "id": sid_p,
            "strategy": sid,
            "strategy_label": name,
            "legs": legs,
            "weights": [float(w[j]) for j in legs],
            "gd": label_gd(legs),
            "rd": label_rd(legs),
            **{k: _round(v) for k, v in ev.items() if k not in ("exposures", "hedge")},
            "exposures": [round(b, 6) for b in ev["exposures"]],
            "hedge": None if ev["hedge"] is None else [round(ev["hedge"][j], 4) for j in legs],
        })

    total = float(f.values.sum())
    return {
        "product": product,
        "product_label": PRODUCTS[product].label,
        "asof": dates[-1].isoformat(),
        "window": window,
        "factors": factors,
        "basis": basis,
        "first_slot": first_slot,
        "slots": [f"c{s}" for s in slot_nums],
        "refs": [c[len(product):] for c in refs],
        "eigenvalues": _r(f.values, 8),
        "explained": _r(f.values / total if total > 0 else f.values, 6),
        "loadings": _r(f.loadings.T, 6),  # k x N
        "stability": None if stab is None else [round(s, 4) for s in stab],
        "dates": [d.isoformat() for d in dates],
        "levels": _r(X),
        "fitted": _r(f.fitted),
        "scores": _r(f.scores),
        "structures": structures,
    }


# Settlement-side kink fits, reused by live polling: key -> (built at, payload pieces). The fit only changes when a new
# settlement lands, so a short TTL is plenty.
KINK_TTL = 10 * 60
_kink_cache: dict[tuple, tuple[float, dict]] = {}


async def _kink_fit(db, product, asof, window, factors, first_slot, slots, basis, method, lam) -> dict:
    key = (product, asof, window, factors, first_slot, slots, basis, method, lam, date.today())
    hit = _kink_cache.get(key)
    if hit and time.time() - hit[0] < KINK_TTL:
        return hit[1]
    dates, X, f, held, _stab = await _fit(db, product, asof, window, factors, first_slot, slots, basis)
    Xs = smooth.smooth(X, method, lam, first_slot)
    refs, slot_nums, label_gd, label_rd = _labels(product, held, first_slot, slots)
    rows = []
    for sid_p, sid, name, w in _structures(slots, skip_outright=True):
        legs = [int(j) for j in np.flatnonzero(w)]
        rows.append((sid_p, sid, name, w, legs, label_gd(legs), label_rd(legs), pca.evaluate(w, X, f), smooth.evaluate(w, X, Xs)))
    out = {"dates": dates, "X": X, "f": f, "Xs": Xs, "refs": refs, "slot_nums": slot_nums, "rows": rows}
    if len(_kink_cache) > 32:
        _kink_cache.clear()
    _kink_cache[key] = (time.time(), out)
    return out


def _verdict(zp: float | None, zs: float | None, threshold: float) -> tuple[float, bool]:
    """(score, confirmed): score is the smaller |z| signed when the two agree, else 0."""
    if zp is None or zs is None or zp * zs <= 0:
        return 0.0, False
    return (1 if zp > 0 else -1) * min(abs(zp), abs(zs)), abs(zp) >= threshold and abs(zs) >= threshold


async def _slot_tenors_today(db: AsyncSession, product: str, first_slot: int, slots: int) -> list[str]:
    """Tenors ('G27') of the contracts in the slots today: c1 is the first contract expiring today or later."""
    rows = (
        await db.execute(
            text("SELECT code FROM qh_contracts WHERE product = :p AND expiry >= :d ORDER BY delivery_month"),
            {"p": product, "d": date.today()},
        )
    ).all()
    codes = [r.code for r in rows][first_slot - 1 : first_slot - 1 + slots]
    return [c[len(product):] for c in codes]


def _live(product: str, tenors: list[str], fit: dict, method, lam: float, first_slot: int, threshold: float) -> dict:
    """The live curve scored against the settlement-fitted models (app/curve_fit/live.py)."""
    from app.main import engine  # the app's structure engine holds the feed's last tick per instrument

    n = len(fit["refs"])
    settled = [c[len(product):] for c in fit["refs"]]
    if len(tenors) < n:
        return {"tenors": tenors, "error": "Not enough listed contracts to fill the slots today"}
    lc = live.curve(product, tenors, engine.last_ticks)
    x = lc["levels"]
    have = int(np.isfinite(x).sum())
    # The slots have rolled since the last settlement (an expiry): the models are in generic slots so scoring still
    # holds, but a structure's move since the settlement compares different contracts.
    rolled = tenors != settled
    base = {
        "tenors": tenors,
        "source": lc["source"],
        "subscribed": lc["subscribed"],
        "quote_time": lc["quote_time"],
        "quote_age": None if lc["quote_age"] is None else round(lc["quote_age"], 1),
        "coverage": have,
        "rolled": rolled,
    }
    if lc["ticks"] == 0:
        return {**base, "error": "No live ticks for this product: is the Lightstreamer feed running?"}
    xp = pca.project(x, fit["f"])
    xs = smooth.smooth_partial(x, method, lam, first_slot)
    if xp is None or xs is None:
        return {**base, "error": f"Only {have} of {n} slots have a live price: too few to fit"}
    nanz = lambda a: np.where(np.isfinite(a), a, 0.0)  # noqa: E731
    sp = lambda L: L[:-1] - L[1:]  # noqa: E731
    structs = {}
    for sid_p, _sid, _name, w, legs, _gd, _rd, ep, es in fit["rows"]:
        if not all(np.isfinite(x[j]) for j in legs):
            continue
        val = float(nanz(x) @ w)
        rp = val - float(xp @ w)
        dist = val - float(xs @ w)
        zp = rp / ep["resid_sd"] if ep["resid_sd"] > 1e-12 else None
        zs = (dist - es["dist_mean"]) / es["dist_sd"] if es["dist_sd"] > 1e-12 else None
        score, confirmed = _verdict(zp, zs, threshold)
        structs[sid_p] = {
            "value": round(val, 6),
            "pca_fair": round(float(xp @ w), 6),
            "smooth_fair": round(float(xs @ w), 6),
            "pca_z": _round(zp),
            "smooth_z": _round(zs),
            "dist": round(dist, 6),
            "score": round(score, 4),
            "confirmed": confirmed,
            # How far the structure has moved since the last settlement, in its own PCA residual sd.
            "move_sd": _round((val - ep["value"]) / ep["resid_sd"]) if ep["resid_sd"] > 1e-12 and not rolled else None,
        }
    return {
        **base,
        "error": None,
        "levels": [None if not np.isfinite(v) else round(float(v), 4) for v in x],
        "spread_curve": {
            "actual": [None if not np.isfinite(v) else round(float(v), 4) for v in sp(x)],
            "smooth": _r(sp(xs)),
            "pca": _r(sp(xp)),
        },
        "structures": structs,
    }


@router.get("/kinks")
async def kinks(
    product: Product,
    asof: date | None = None,
    window: int = Query(default=250, ge=40, le=1500),
    factors: int = Query(default=3, ge=1, le=6),
    first_slot: int = Query(default=1, ge=1, le=12),
    slots: int = Query(default=18, ge=4, le=MAX_SLOT),
    basis: pca.Basis = "changes",
    method: smooth.Method = "whittaker",
    lam: float = Query(default=10.0, gt=0, le=10000),
    threshold: float = Query(default=1.5, gt=0, le=5),
    live_prices: bool = Query(default=False, alias="live"),
    db: AsyncSession = Depends(get_db),
    _: User = Depends(get_current_user),
) -> dict:
    """Every spread / fly / double fly scored against two fair values, PCA and a smooth fit (app/curve_fit/smooth.py).

    A structure is a confirmed kink when both z's are at least `threshold` in size and agree in sign; its score is the
    smaller of the two |z|, signed (+ rich, - cheap). Persistence (|window mean| / sd of the distance from the smooth
    curve) flags kinks that are usually there — structural, not a dislocation.

    With live=true (latest window only) the response also carries `live`: the curve from the Lightstreamer feed now,
    scored against the same settlement-fitted models with each structure's window z-scale (app/curve_fit/live.py)."""
    if live_prices and asof:
        raise HTTPException(status_code=422, detail="Live prices score against the latest window: clear the as-of date")
    fit = await _kink_fit(db, product, asof, window, factors, first_slot, slots, basis, method, lam)
    dates, X, f, Xs = fit["dates"], fit["X"], fit["f"], fit["Xs"]

    structures = []
    for sid_p, sid, name, w, legs, gd, rd, ep, es in fit["rows"]:
        score, confirmed = _verdict(ep["z"], es["z"], threshold)
        structures.append({
            "id": sid_p,
            "strategy": sid,
            "strategy_label": name,
            "legs": legs,
            "weights": [float(w[j]) for j in legs],
            "gd": gd,
            "rd": rd,
            "value": _round(ep["value"]),
            "pca_fair": _round(ep["fair"]),
            "pca_resid": _round(ep["resid"]),
            "pca_resid_sd": _round(ep["resid_sd"]),
            "pca_z": _round(ep["z"]),
            "pca_half_life": _round(ep["half_life"]),
            "factor_share": _round(ep["factor_share"]),
            "hedge": None if ep["hedge"] is None else [round(ep["hedge"][j], 4) for j in legs],
            "z_hedged": _round(ep["z_hedged"]),
            **{f"smooth_{k}" if k in ("z", "half_life") else k: _round(v) for k, v in es.items()},
            "score": round(score, 4),
            "confirmed": confirmed,
            "structural": es["persistence"] is not None and es["persistence"] >= 1.0,
        })

    live_out = None
    if live_prices:
        tenors = await _slot_tenors_today(db, product, first_slot, slots)
        live_out = _live(product, tenors, fit, method, lam, first_slot, threshold)

    # Last settlement's 1-month spread curve: actual, smooth, and the PCA-fitted one.
    spread = lambda L: L[:-1] - L[1:]  # noqa: E731
    return {
        "product": product,
        "product_label": PRODUCTS[product].label,
        "asof": dates[-1].isoformat(),
        "window": window,
        "factors": factors,
        "basis": basis,
        "method": method,
        "lam": lam,
        "threshold": threshold,
        "first_slot": first_slot,
        "slots": [f"c{s}" for s in fit["slot_nums"]],
        "refs": [c[len(product):] for c in fit["refs"]],
        "explained": round(float(f.values[:factors].sum() / f.values.sum()), 6) if f.values.sum() > 0 else None,
        "dates": [d.isoformat() for d in dates],
        "levels": _r(X),
        "pca_fitted": _r(f.fitted),
        "smooth_fitted": _r(Xs),
        "spread_curve": {
            "actual": _r(spread(X[-1])),
            "smooth": _r(spread(Xs[-1])),
            "pca": _r(spread(f.fitted[-1])),
        },
        "structures": structures,
        "live": live_out,
    }
