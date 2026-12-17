"""A live curve in generic slots from the Lightstreamer L1 feed, for scoring against settlement-fitted models.

The feed's last tick per instrument is held by the structure engine (app/lightstreamer/structures.py); this reads it
for the outrights and 1-month spreads of one product (instruments.json names: Brent, WTI, CLBZZ).

Price of one instrument: the mid of the best bid and best ask, each the better of the direct and the implied
(ICE implied-in) market; the last trade when there is no two-sided market (or it is crossed).

Curve. Back-month outright books are wider than the spread books, and a kink is a statement about local spreads, so
the curve is built from spreads: anchor on the first slot with an outright price, then step out with the 1-month
spread mids, X[j+1] = X[j] - S[j] (and back towards the front, X[j-1] = X[j] + S[j-1]). A slot with no spread price
on its side falls back to its own outright. Every zero-sum structure (spread, fly, double fly) then depends only on
the spread mids it spans. Slots with neither are NaN: the curve is partial and the models handle that
(pca.project, smooth.smooth_partial).
"""

import json
import math
import time
from functools import lru_cache

import numpy as np

from app.config import settings

FEED_PRODUCT = {"CL": "WTI", "CO": "Brent", "WTCLCO": "CLBZZ"}


def _f(v) -> float | None:
    if v is None:
        return None
    try:
        x = float(v)
    except (TypeError, ValueError):
        return None
    return x if math.isfinite(x) else None


@lru_cache(maxsize=4)
def _items(path: str, mtime: float) -> dict[str, dict[tuple[str, str], str]]:
    """{feed product: {(instrument type, tenor): instrument id}} for outrights and 1-month spreads."""
    with open(path) as fh:
        data = json.load(fh)
    out: dict[str, dict[tuple[str, str], str]] = {}
    for name, product in data["products"].items():
        m = out.setdefault(name, {})
        for ins in product["instruments"]:
            if ins.get("enabled", True) and ins.get("instrument_id") and ins["instrument_type"] in ("OUTRIGHT", "1MS"):
                m[(ins["instrument_type"], ins["tenor"])] = ins["instrument_id"]
    return out


def instrument_map(product: str) -> dict[tuple[str, str], str]:
    import os

    path = settings.instruments_file
    return _items(str(path), os.path.getmtime(path)).get(FEED_PRODUCT[product], {})


def price(tick: dict | None) -> tuple[float | None, str | None, float | None]:
    """(price, source, exchange time in epoch seconds) of one tick: 'mid' or 'last' (see the module doc)."""
    if not tick:
        return None, None, None
    bids = [b for b in (_f(tick.get("bidPrice")), _f(tick.get("impliedBidPrice"))) if b is not None]
    asks = [a for a in (_f(tick.get("askPrice")), _f(tick.get("impliedAskPrice"))) if a is not None]
    ts_ns = _f(tick.get("exchangeTimeNs"))
    ts = ts_ns / 1e9 if ts_ns else None
    if bids and asks:
        b, a = max(bids), min(asks)
        if a >= b:
            return (a + b) / 2, "mid", ts
    last = _f(tick.get("tradePrice"))
    if last is not None:
        return last, "last", ts
    return None, None, ts


def curve(product: str, tenors: list[str], ticks_for) -> dict:
    """The live curve over `tenors` (slot order). `ticks_for(items)` returns {item: last tick}, e.g. the engine's
    last_ticks. Returns levels (NaN where missing), per-slot source, the 1M spread mids, and the newest quote time."""
    imap = instrument_map(product)
    n = len(tenors)
    out_ids = [imap.get(("OUTRIGHT", t)) for t in tenors]
    spr_ids = [imap.get(("1MS", f"{tenors[j]}-{tenors[j + 1]}")) for j in range(n - 1)]
    ticks = ticks_for([i for i in out_ids + spr_ids if i])
    O = [price(ticks.get(i) if i else None) for i in out_ids]
    S = [price(ticks.get(i) if i else None) for i in spr_ids]
    X = np.full(n, np.nan)
    src: list[str | None] = [None] * n
    anchor = next((j for j in range(n) if O[j][0] is not None), None)
    if anchor is not None:
        X[anchor], src[anchor] = O[anchor][0], f"outright {O[anchor][1]}"
        for j in range(anchor + 1, n):
            if S[j - 1][0] is not None and np.isfinite(X[j - 1]):
                X[j], src[j] = X[j - 1] - S[j - 1][0], f"spread {S[j - 1][1]}"
            elif O[j][0] is not None:
                X[j], src[j] = O[j][0], f"outright {O[j][1]}"
        for j in range(anchor - 1, -1, -1):
            if S[j][0] is not None and np.isfinite(X[j + 1]):
                X[j], src[j] = X[j + 1] + S[j][0], f"spread {S[j][1]}"
            elif O[j][0] is not None:
                X[j], src[j] = O[j][0], f"outright {O[j][1]}"
    times = [t for _, _, t in O + S if t]
    newest = max(times) if times else None
    return {
        "levels": X,
        "source": src,
        "subscribed": [i is not None for i in out_ids],
        "quote_time": newest,
        "quote_age": None if newest is None else max(0.0, time.time() - newest),
        "ticks": len(ticks),
    }
