"""Panic bursts in the front CL / CO outright, and the headlines that came with them.

Bursts. Per second: the 10 s trailing price range (ticks) and volume against their own mean over the 30 minutes
before. A second qualifies when both are at least K times their baseline and above an absolute floor; qualifying
seconds less than MERGE_S apart are one burst. Its onset is the first second the price left its pre-burst level by
ONSET_TICKS; the burst is then measured over the HOLD_S seconds from onset (move, range, volume, sweeps, net
aggressor flow). Two mechanical kinds of burst are left out: within REOPEN_S after a gap of GAP_S without trades
(the session open, and the CME reopen after its daily break, look huge against an empty baseline), and inside the
settlement window (CL 14:28-14:30 New York, CO 19:28-19:30 London, from app/qh/tas.py).

Attribution. FinancialJuice (the only source in cns.headlines) posts unscheduled news a median ~38 s *after* the
market moves on it (10th-90th percentile ~12-95 s; scripts/news_lag_study.py), because the algos trade the original
wire / TV / social post. So a burst's candidates are the headlines published from LAG_MIN to LAG_MAX seconds after
its onset, weighted by how typical that lag is. Scheduled data prints (kind 'calendar') are stamped within ~1 s of the
release and are matched to a burst only when within PRINT_LAG of its onset; such a burst is flagged `scheduled`.

Reactions. For every headline, the same window seen from its side -- the market from LAG_MAX seconds before it to
-LAG_MIN after -- against the 30 minutes before that: the largest 10 s range relative to baseline, the signed move
across the window, and whether a burst started in it. The keyword ranking is built on these.
"""

from dataclasses import dataclass

import numpy as np
import pandas as pd

from app.news_impact.tas_cache import TICK
from app.qh.tas import SESSIONS

WINDOW_S = 10
BASE_S = 1800
BASE_MIN_S = 600
MERGE_S = 120
HOLD_S = 60
ONSET_TICKS = 2
GAP_S = 300
REOPEN_S = 900


def _mechanical(root: str, s: pd.DataFrame, t: int) -> bool:
    """A burst starting at `t` (true-UTC seconds) right after a trading gap, or in the settlement window."""
    traded = s["vol"].loc[max(s.index[0], t - REOPEN_S - GAP_S) : t]
    secs = traded.index[traded.to_numpy() > 0].to_numpy()
    lead = np.r_[t - REOPEN_S - GAP_S, secs, t]
    if t - s.index[0] < REOPEN_S or np.diff(lead).max() >= GAP_S:
        return True
    # The settlement window, with two minutes' lead (positioning into it) and one after.
    sess = SESSIONS[root]
    local = pd.Timestamp(t, unit="s", tz="UTC").tz_convert(sess.tz)
    minute = local.hour * 60 + local.minute
    return sess.settle_from.hour * 60 + sess.settle_from.minute - 2 <= minute < sess.settle_to.hour * 60 + sess.settle_to.minute + 1


@dataclass(frozen=True)
class Thresholds:
    k_range: float
    k_vol: float
    min_ticks: float
    min_lots: float


# ~7 bursts a day per product on Aug-Nov 2026 data (4 / 4 / 8 / 150 gave ~25-30, 8 / 8 / 20 / 500 ~4).
THRESHOLDS = {
    "CL": Thresholds(k_range=6.0, k_vol=6.0, min_ticks=15, min_lots=400),
    "CO": Thresholds(k_range=6.0, k_vol=6.0, min_ticks=15, min_lots=400),
}

# Headline published (lag) seconds after the burst onset.
LAG_MIN, LAG_MAX = -15, 120
PRINT_LAG = (-3, 5)


def lag_weight(lag: np.ndarray) -> np.ndarray:
    """How typical a headline lag is (1 = the core of the measured distribution, 12-60 s)."""
    lag = np.asarray(lag, dtype=float)
    w = np.interp(lag, [-15, -5, 5, 12, 60, 90, 120], [0.15, 0.3, 0.6, 1.0, 1.0, 0.5, 0.25])
    return np.where((lag < LAG_MIN) | (lag > LAG_MAX), 0.0, w)


def features(s: pd.DataFrame) -> pd.DataFrame:
    """Rolling 10 s range / volume and their trailing 30-minute baselines (the baseline ends before the window)."""
    hi = s["hi"].rolling(WINDOW_S).max()
    lo = s["lo"].rolling(WINDOW_S).min()
    f = pd.DataFrame(index=s.index)
    f["rng"] = (hi - lo) / TICK
    f["vol"] = s["vol"].rolling(WINDOW_S).sum()
    f["base_rng"] = f["rng"].shift(WINDOW_S).rolling(BASE_S, min_periods=BASE_MIN_S).mean().clip(lower=1.0)
    f["base_vol"] = f["vol"].shift(WINDOW_S).rolling(BASE_S, min_periods=BASE_MIN_S).mean().clip(lower=5.0)
    return f


def detect(root: str, contract: str, s: pd.DataFrame, f: pd.DataFrame | None = None) -> list[dict]:
    th = THRESHOLDS[root]
    f = features(s) if f is None else f
    hit = (
        (f["rng"] >= np.maximum(th.min_ticks, th.k_range * f["base_rng"]))
        & (f["vol"] >= np.maximum(th.min_lots, th.k_vol * f["base_vol"]))
    ).fillna(False).to_numpy()
    secs = s.index.to_numpy()
    where = secs[hit]
    if not len(where):
        return []
    # Qualifying seconds closer than MERGE_S are one burst.
    breaks = np.where(np.diff(where) > MERGE_S)[0]
    starts = np.r_[where[0], where[breaks + 1]]
    ends = np.r_[where[breaks], where[-1]]
    px, hi, lo = s["px"], s["hi"], s["lo"]
    first, last = secs[0], secs[-1]
    events = []
    for a, b in zip(starts, ends):
        p0_t = a - WINDOW_S
        if p0_t < first:
            continue
        p0 = px.loc[p0_t]
        # Onset: first second in the triggering window that left the pre-burst price by ONSET_TICKS.
        seg = px.loc[p0_t + 1 : a]
        away = seg.index[(np.abs(seg - p0) / TICK >= ONSET_TICKS - 1e-9)]
        onset = int(away[0]) if len(away) else int(p0_t + 1)
        if _mechanical(root, s, onset):
            continue
        stop = min(onset + HOLD_S, last)
        w = s.loc[onset:stop]
        move = (px.loc[stop] - p0) / TICK
        dev = (w["px"] - p0) / TICK
        peak_t = int(dev.abs().idxmax())
        trig = f.loc[a:b]
        events.append({
            "product": root,
            "contract": contract,
            "onset": onset,
            "peak": peak_t,
            "end": int(b),
            "price_before": float(p0),
            "move_ticks": float(move),
            "peak_ticks": float(dev.loc[peak_t]),
            "range_ticks": float((w["hi"].max() - w["lo"].min()) / TICK),
            "volume": int(w["vol"].sum()),
            "sweeps": int(w["sweeps"].sum()),
            "net_aggr": int(w["net"].sum()),
            "range_ratio": float((trig["rng"] / trig["base_rng"]).max()),
            "vol_ratio": float((trig["vol"] / trig["base_vol"]).max()),
        })
    for e in events:
        e["direction"] = int(np.sign(e["peak_ticks"]))
        e["score"] = float(np.log2(max(e["range_ratio"], 1.0)) + np.log2(max(e["vol_ratio"], 1.0)))
    return events


def reactions(root: str, s: pd.DataFrame, f: pd.DataFrame, onsets: np.ndarray, headline_ids: np.ndarray,
              headline_t: np.ndarray) -> list[dict]:
    """Each headline inside this day's data: the market from LAG_MAX s before it to -LAG_MIN s after."""
    secs = s.index.to_numpy()
    first, last = secs[0], secs[-1]
    px = s["px"].to_numpy()
    rng = f["rng"].to_numpy()
    base_rng = f["base_rng"].to_numpy()
    vol = s["vol"].to_numpy()
    base_vol = f["base_vol"].to_numpy()
    out = []
    for hid, h in zip(headline_ids, headline_t):
        a, b = h - LAG_MAX, h - LAG_MIN
        if a - WINDOW_S < first or b > last:
            continue
        ia, ib = a - first, b - first
        br, bv = base_rng[ia], base_vol[ia]
        if np.isnan(br) or np.isnan(bv):
            continue
        hit_onsets = onsets[(onsets >= a) & (onsets <= b)]
        out.append({
            "headline_id": int(hid),
            "product": root,
            "move_ticks": float((px[ib] - px[ia - 1]) / TICK),
            "range_ratio": float(np.nanmax(rng[ia + WINDOW_S - 1 : ib + 1]) / br),
            "vol_ratio": float(vol[ia : ib + 1].sum() / (bv * (b - a + 1) / WINDOW_S)),
            "onset": int(hit_onsets[0]) if len(hit_onsets) else None,
        })
    return out


def attribute(events: pd.DataFrame, heads: pd.DataFrame) -> pd.DataFrame:
    """Candidate headlines of each burst: event_key, headline_id, lag_s, weight, is_primary. `heads` has id, t, kind,
    category. Scheduled prints only within PRINT_LAG; the primary is the best-weighted print, else relevant
    narrative, else any narrative."""
    rows = []
    ht = heads["t"].to_numpy()
    order = np.argsort(ht)
    ht_sorted = ht[order]
    for e in events.itertuples():
        lo = np.searchsorted(ht_sorted, e.onset + LAG_MIN, "left")
        hi = np.searchsorted(ht_sorted, e.onset + LAG_MAX, "right")
        idx = order[lo:hi]
        if not len(idx):
            continue
        c = heads.iloc[idx]
        lag = c["t"].to_numpy() - e.onset
        is_print = (c["kind"] == "calendar").to_numpy()
        ok = np.where(is_print, (lag >= PRINT_LAG[0]) & (lag <= PRINT_LAG[1]), (c["kind"] == "narrative").to_numpy())
        if not ok.any():
            continue
        c, lag, is_print = c[ok], lag[ok], is_print[ok]
        w = np.where(is_print, 1.0, lag_weight(lag))
        relevant = c["category"].isin(["geo_risk", "oil_direct"]).to_numpy()
        rank = np.where(is_print, 3, np.where(relevant, 2, 1)) * 10 + w
        primary = int(np.argmax(rank))
        for j, (hid, lg, wt) in enumerate(zip(c["id"], lag, w)):
            rows.append({"event_key": e.key, "headline_id": int(hid), "lag_s": int(lg), "weight": float(wt),
                         "is_primary": j == primary, "is_print": bool(is_print[j])})
    return pd.DataFrame(rows, columns=["event_key", "headline_id", "lag_s", "weight", "is_primary", "is_print"])
