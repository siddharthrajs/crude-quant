"""Front-month time and sales on disk, one file per (contract, London date), for the news-impact study.

The news-impact pipeline needs every trade of the front outright on every day the headline table covers, and
QH's /tas/ allows 10 calls a minute (an outright's day is ~5-10 calls), so each day is fetched once and kept in
`data/tas_cache/<contract>_<YYYY-MM-DD>.csv.gz` (data/ is gitignored). A file holds QH's raw rows -- timestamp
(unix ms on London wall-clock time, see app/qh/tas.py), price, qty, side -- for QH's own date `YYYY-MM-DD`
00:00:00-23:59:59 on that clock. The front is the day's higher-volume contract of the first two generic slots.
"""

import logging
from datetime import date, timedelta
from pathlib import Path

import numpy as np
import pandas as pd

from app.qh.client import client
from app.qh.tas import to_utc

logger = logging.getLogger(__name__)

CACHE = Path(__file__).resolve().parents[2] / "data" / "tas_cache"
PRODUCTS = ("CL", "CO")
TICK = 0.01


def path(code: str, d: date) -> Path:
    return CACHE / f"{code}_{d.isoformat()}.csv.gz"


def cached_days(root: str) -> dict[date, Path]:
    """Each cached London date of `root` -> its file (the largest, should a roll day have two contracts)."""
    out: dict[date, Path] = {}
    for p in CACHE.glob(f"{root}*_*.csv.gz"):
        code, d = p.name[: -len(".csv.gz")].split("_")
        if not code.startswith(root) or len(code) != len(root) + 3:
            continue
        day = date.fromisoformat(d)
        if day not in out or p.stat().st_size > out[day].stat().st_size:
            out[day] = p
    return dict(sorted(out.items()))


def front_by_day(root: str, start: date, end: date) -> dict[date, str]:
    """Each day's higher-volume contract of the first two generic slots (from QH's daily market data)."""
    best: dict[date, tuple[int, str]] = {}
    for slot in (1, 2):
        for r in client.settlements(gdcode=f"{root}{slot}", start=start.isoformat(), end=end.isoformat()):
            d = date.fromisoformat(r["datetime"][:10])
            v = r["volume"] or 0
            if d not in best or v > best[d][0]:
                best[d] = (v, r["qhcode"])
    return {d: code for d, (_, code) in best.items()}


def missing_days(root: str, start: date, end: date) -> list[date]:
    have = cached_days(root)
    n = (end - start).days + 1
    return [d for d in (start + timedelta(days=i) for i in range(n)) if d.weekday() < 5 and d not in have]


def fetch_day(root: str, code: str, d: date) -> int:
    """Blocking: fetch one contract's London date and write it to the cache. Returns the number of fills."""
    CACHE.mkdir(parents=True, exist_ok=True)
    rows = client.tas([{"id": code, "dates": [d.isoformat()], "start": "00:00:00", "end": "23:59:59"}])
    f = pd.DataFrame(rows, columns=["timestamp", "price", "qty", "side"])
    tmp = path(code, d).with_suffix(".tmp")
    f.to_csv(tmp, index=False, compression="gzip")
    tmp.replace(path(code, d))
    return len(f)


def per_second(p: Path) -> pd.DataFrame:
    """One cached file as a per-second frame indexed by true-UTC unix seconds, every second from the first trade to
    the last: vol (lots), orders (aggressor orders), sweeps (orders filled at more than one price), net (aggressor
    buy minus sell lots), px (last trade, carried forward), hi / lo (trade high / low; the carried px when quiet)."""
    f = pd.read_csv(p)
    if f.empty:
        return pd.DataFrame(columns=["vol", "orders", "sweeps", "net", "px", "hi", "lo"])
    utc = to_utc(f["timestamp"])
    keep = utc.notna().to_numpy()
    f = f[keep].copy()
    f["sec"] = ((utc[keep] - pd.Timestamp(0, tz="UTC")) // pd.Timedelta(seconds=1)).to_numpy()
    f = f.sort_values(["sec", "timestamp"], kind="stable")
    # One aggressor order = same millisecond and side (see app/qh/tas.py).
    o = f.groupby(["timestamp", "side"], sort=False).agg(sec=("sec", "first"), qty=("qty", "sum"), n=("price", "nunique"))
    o = o.reset_index()
    o["signed"] = o["qty"] * o["side"].clip(-1, 1)
    per_o = o.groupby("sec").agg(orders=("qty", "size"), sweeps=("n", lambda x: int((x > 1).sum())), net=("signed", "sum"))
    per_f = f.groupby("sec").agg(vol=("qty", "sum"), px=("price", "last"), hi=("price", "max"), lo=("price", "min"))
    s = per_f.join(per_o)
    s = s.reindex(np.arange(s.index.min(), s.index.max() + 1))
    s["px"] = s["px"].ffill()
    s["hi"] = s["hi"].fillna(s["px"])
    s["lo"] = s["lo"].fillna(s["px"])
    s[["vol", "orders", "sweeps", "net"]] = s[["vol", "orders", "sweeps", "net"]].fillna(0)
    s.index.name = "t"
    return s
