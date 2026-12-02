"""How far do FinancialJuice headline timestamps (cns.headlines.published_at) sit from the market's reaction?

Stage 1 (fetch): pulls QH time and sales for the volume-leading CL and CO outright on the sample days and caches
each (contract, UTC date) under data/tas_cache/ as csv.gz, so later work reuses it instead of re-fetching.
Stage 2 (analyse): an event study of trading activity per second around each headline timestamp.

    .venv\\Scripts\\python -m scripts.news_lag_study fetch --days 20
    .venv\\Scripts\\python -m scripts.news_lag_study analyse
"""

import argparse
import asyncio
import sys
from datetime import date, datetime
from pathlib import Path

import asyncpg
import numpy as np
import pandas as pd

from app.config import settings
from app.qh.client import client
from app.qh.tas import to_utc

CACHE = Path(__file__).resolve().parents[1] / "data" / "tas_cache"
PRODUCTS = ("CL", "CO")
RELEVANT = ("geo_risk", "oil_direct")
TICK = 0.01
CLOCK = "london"  # how to read QH TAS timestamps; --clock utc reads them as genuine UTC


def dsn() -> str:
    return settings.database_url.replace("postgresql+asyncpg://", "postgresql://")


async def headlines() -> pd.DataFrame:
    c = await asyncpg.connect(dsn())
    try:
        rows = await c.fetch("SELECT id, published_at, kind, category, title FROM cns.headlines ORDER BY published_at")
    finally:
        await c.close()
    df = pd.DataFrame([dict(r) for r in rows])
    df["published_at"] = pd.to_datetime(df["published_at"]).dt.tz_localize("UTC")
    return df


def front_by_day(root: str, start: str, end: str) -> dict[date, str]:
    """Each day's higher-volume contract of the first two generic slots."""
    best: dict[date, tuple[int, str]] = {}
    for slot in (1, 2):
        for r in client.settlements(gdcode=f"{root}{slot}", start=start, end=end):
            d = date.fromisoformat(r["datetime"][:10])
            v = r["volume"] or 0
            if d not in best or v > best[d][0]:
                best[d] = (v, r["qhcode"])
    return {d: code for d, (_, code) in best.items()}


def epoch_s(t: pd.Series) -> pd.Series:
    """Unix seconds. pandas 3 may store datetimes in microseconds, so not a raw int64 cast."""
    return (t - pd.Timestamp(0, tz="UTC")).dt.total_seconds().astype("int64")


def cache_path(code: str, d: date) -> Path:
    return CACHE / f"{code}_{d.isoformat()}.csv.gz"


def fetch(n_days: int) -> None:
    CACHE.mkdir(parents=True, exist_ok=True)
    h = asyncio.run(headlines())
    rel = h[h["category"].isin(RELEVANT)]
    # Liquid hours only (07:00-20:00 UTC) when ranking days by relevant headline count.
    hours = rel["published_at"].dt.hour
    counts = rel[(hours >= 7) & (hours < 20)].groupby(rel["published_at"].dt.date).size()
    counts = counts[[d.weekday() < 5 for d in counts.index]]
    days = sorted(counts.sort_values(ascending=False).index[:n_days])
    start, end = min(days).isoformat(), max(days).isoformat()
    print(f"{len(days)} days: {', '.join(d.isoformat() for d in days)}", flush=True)
    for root in PRODUCTS:
        fronts = front_by_day(root, start, end)
        for d in days:
            code = fronts.get(d)
            if code is None or cache_path(code, d).exists():
                continue
            rows = client.tas([{"id": code, "dates": [d.isoformat()], "start": "00:00:00", "end": "23:59:59"}])
            f = pd.DataFrame(rows, columns=["timestamp", "price", "qty", "side"])
            f.to_csv(cache_path(code, d), index=False)
            print(f"{code} {d}: {len(f)} fills", flush=True)


def per_second(code: str, d: date) -> pd.DataFrame:
    f = pd.read_csv(cache_path(code, d))
    # One aggressor order = same millisecond and side; a sweep filled at more than one price.
    o = f.groupby(["timestamp", "side"], sort=False).agg(qty=("qty", "sum"), px=("price", "last"), n=("price", "nunique"))
    o = o.reset_index().sort_values("timestamp")
    # QH's TAS timestamps are London wall-clock time written as if UTC (see app/qh/tas.py); --clock utc skips the fix.
    if CLOCK == "london":
        utc = to_utc(o["timestamp"])
        o = o[utc.notna().to_numpy()]
        utc = utc.dropna()
    else:
        utc = pd.to_datetime(o["timestamp"], unit="ms", utc=True)
    o["sec"] = epoch_s(utc).to_numpy()
    s = o.groupby("sec").agg(vol=("qty", "sum"), orders=("qty", "size"), sweeps=("n", lambda x: int((x > 1).sum())),
                             px=("px", "last"))
    lo, hi = s.index.min(), s.index.max()
    s = s.reindex(np.arange(lo, hi + 1))
    s["px"] = s["px"].ffill()
    s[["vol", "orders", "sweeps"]] = s[["vol", "orders", "sweeps"]].fillna(0)
    s["move"] = (s["px"].diff().abs() / TICK).fillna(0)
    return s


def load_product(root: str) -> pd.DataFrame:
    parts = []
    for p in sorted(CACHE.glob(f"{root}*_*.csv.gz")):
        code, d = p.name[:-7].split("_")
        parts.append(per_second(code, date.fromisoformat(d)))
    return pd.concat(parts).sort_index() if parts else pd.DataFrame()


def windows(s: pd.DataFrame, col: str, t0: np.ndarray, before: int, after: int) -> np.ndarray:
    """Rows: events; columns: seconds -before..+after relative to each t0. NaN where outside the data."""
    out = np.full((len(t0), before + after + 1), np.nan)
    idx = s.index.to_numpy()
    vals = s[col].to_numpy(dtype=float)
    first, last = idx[0], idx[-1]
    pos = np.searchsorted(idx, t0)
    for i, t in enumerate(t0):
        if t - before < first or t + after > last:
            continue
        a = pos[i] - before
        seg = idx[a:a + before + after + 1]
        # Only use windows that are contiguous (inside one cached day).
        if len(seg) == before + after + 1 and seg[0] == t - before and seg[-1] == t + after:
            out[i] = vals[a:a + before + after + 1]
    return out


def profile(name: str, s: pd.DataFrame, t0: np.ndarray, col: str = "vol") -> None:
    """Mean of activity / that event's own baseline (900 s to 300 s before), per second offset."""
    w = windows(s, col, t0, 900, 300)
    ok = ~np.isnan(w).any(axis=1)
    w = w[ok]
    base = w[:, :600].mean(axis=1)
    keep = base > 0
    w, base = w[keep], base[keep]
    if len(w) < 5:
        print(f"  {name}: too few events ({len(w)})")
        return
    ratio = np.median(w / base[:, None], axis=0)  # median: robust to a few huge events
    mean_ratio = (w / base[:, None]).mean(axis=0)
    offs = np.arange(-900, 301)
    print(f"  {name}: n={len(w)}  {col} relative to baseline (median | mean), by offset from headline second")
    for lo, hi in [(-300, -120), (-120, -60), (-60, -30), (-30, -15), (-15, -5)]:
        m = (offs >= lo) & (offs < hi)
        print(f"    [{lo:>4},{hi:>4})  {ratio[m].mean():5.2f} | {mean_ratio[m].mean():5.2f}")
    for o in range(-5, 11):
        print(f"    {o:+4d}s       {ratio[offs == o][0]:5.2f} | {mean_ratio[offs == o][0]:5.2f}")
    for lo, hi in [(11, 30), (30, 60), (60, 120), (120, 301)]:
        m = (offs >= lo) & (offs < hi)
        print(f"    [{lo:>4},{hi:>4})  {ratio[m].mean():5.2f} | {mean_ratio[m].mean():5.2f}")


def onsets(s: pd.DataFrame, t0: np.ndarray, k: float = 8.0, lookback: int = 120, ahead: int = 60) -> np.ndarray:
    """First second in [-lookback, +ahead] where 3 s trailing volume >= k x the baseline 3 s volume and price moved
    >= 3 ticks in those 3 s. NaN where no burst. The baseline is 900-300 s before the headline."""
    vol = windows(s, "vol", t0, 900, ahead)
    mv = windows(s, "move", t0, 900, ahead)
    res = np.full(len(t0), np.nan)
    for i in range(len(t0)):
        if np.isnan(vol[i]).any():
            continue
        base3 = vol[i, :600].mean() * 3
        v3 = pd.Series(vol[i]).rolling(3).sum().to_numpy()
        m3 = pd.Series(mv[i]).rolling(3).sum().to_numpy()
        lo = 900 - lookback
        hit = np.where((v3[lo:] >= max(k * base3, 30)) & (m3[lo:] >= 3))[0]
        if len(hit):
            res[i] = hit[0] - lookback - 2  # start of the 3 s window
    return res


def describe_onsets(name: str, s: pd.DataFrame, t0: np.ndarray, rng: np.random.Generator) -> None:
    on = onsets(s, t0)
    valid = ~np.isnan(windows(s, "vol", t0, 900, 60)).any(axis=1)
    on = on[valid]
    hit = on[~np.isnan(on)]
    # Placebo: random seconds from the same days and hours shifted by +-30 min, to see the background burst rate.
    shift = rng.choice([-1800, 1800], size=len(t0))
    pl = onsets(s, t0 + shift)
    pl_valid = ~np.isnan(windows(s, "vol", t0 + shift, 900, 60)).any(axis=1)
    pl_hit = pl[pl_valid][~np.isnan(pl[pl_valid])]
    print(f"  {name}: {len(hit)}/{len(on)} headlines have a burst in [-120,+60]s "
          f"(placebo: {len(pl_hit)}/{pl_valid.sum()})")
    if len(hit) == 0:
        return
    bins = [-121, -60, -30, -15, -10, -5, -2, 0, 2, 5, 10, 20, 30, 61]
    hist, _ = np.histogram(hit, bins=bins)
    phist, _ = np.histogram(pl_hit, bins=bins)
    print("    burst onset - headline (s)   headlines  placebo")
    for (a, b), n, p in zip(zip(bins, bins[1:]), hist, phist):
        print(f"    [{a + 1:>4},{b:>4}]                 {n:5d}    {p:5d}")
    print(f"    median onset {np.median(hit):+.0f}s; within [-30,+5]: median {np.median(hit[(hit >= -30) & (hit <= 5)]) if ((hit >= -30) & (hit <= 5)).any() else float('nan'):+.0f}s")


def release_lag(h: pd.DataFrame) -> None:
    """Scheduled data prints ('... Actual X (Forecast ..., Previous ...)') come out on a quarter hour, so their
    published_at minus that quarter hour is FinancialJuice's own lag from the release."""
    r = h[h["title"].str.contains(r"\bActual\b.*\(Forecast", regex=True)].copy()
    t = r["published_at"]
    q = t.dt.floor("15min")
    lag = (t - q).dt.total_seconds()
    lag = lag[lag <= 180]
    print(f"Scheduled prints (n={len(lag)}): published_at - release time (s)")
    print("  " + "  ".join(f"p{p}={np.percentile(lag, p):.0f}" for p in (10, 25, 50, 75, 90, 95)))
    eia = r[r["title"].str.contains("EIA Crude Oil Inventories")]
    print("  EIA crude prints: " + ", ".join(f"{x:%m-%d %H:%M:%S}" for x in eia["published_at"]))


def analyse() -> None:
    h = asyncio.run(headlines())
    release_lag(h)
    h["t"] = epoch_s(h["published_at"])
    # First headline of a cluster: nothing relevant in the 5 minutes before it.
    rel = h[h["category"].isin(RELEVANT)].copy()
    rel["first"] = rel["t"].diff().fillna(1e9) > 300
    prints = h[h["title"].str.contains(r"\bActual\b.*\(Forecast", regex=True)]
    eia = h[h["title"].str.contains("EIA Crude Oil Inventories")]
    rng = np.random.default_rng(0)
    for root in PRODUCTS:
        s = load_product(root)
        if s.empty:
            continue
        print(f"\n=== {root}: {len(s)} seconds of data")
        # TAS clock check: EIA crude prints are released at exactly 10:30:00 New York.
        eia_t = epoch_s(eia["published_at"].dt.floor("15min")).to_numpy()
        if len(eia_t):
            w = windows(s, "vol", eia_t, 5, 10)
            for t, row in zip(eia_t, w):
                if not np.isnan(row).any():
                    print(f"  EIA {pd.Timestamp(t, unit='s'):%m-%d %H:%M:%S} vol by sec -5..+10: {row.astype(int).tolist()}")
        profile("relevant, all", s, rel["t"].to_numpy())
        profile("relevant, first of cluster", s, rel.loc[rel["first"], "t"].to_numpy())
        profile("relevant, first of cluster", s, rel.loc[rel["first"], "t"].to_numpy(), col="move")
        profile("oil_direct, first of cluster", s, rel.loc[rel["first"] & (rel["category"] == "oil_direct"), "t"].to_numpy())
        profile("scheduled prints", s, prints["t"].to_numpy())
        describe_onsets("relevant, first of cluster", s, rel.loc[rel["first"], "t"].to_numpy(), rng)
        describe_onsets("all relevant", s, rel["t"].to_numpy(), rng)


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("stage", choices=["fetch", "analyse"])
    p.add_argument("--days", type=int, default=20)
    p.add_argument("--clock", choices=["london", "utc"], default="london")
    a = p.parse_args()
    global CLOCK
    CLOCK = a.clock
    fetch(a.days) if a.stage == "fetch" else analyse()


if __name__ == "__main__":
    sys.exit(main())
