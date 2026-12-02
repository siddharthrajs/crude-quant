"""Which words in a headline go with a panic burst.

Each narrative headline with market data around it (news_impact.headline_reactions) is a trial; it is a hit when a
burst started in the window before it, weighted by how typical that lag is (pipeline.lag_weight -- a burst 40 s
before counts fully, one 2 minutes before a quarter). A term's hit rate is compared with every headline's (`base`):
`lift` is the hit rate shrunk toward the base by SHRINK pseudo-headlines, over the base; `z` is how many binomial
standard deviations the hits sit above what the base rate predicts. Terms are words and adjacent word pairs, after
dropping stopwords and numbers; a term counts once per headline.

Caveat: FinancialJuice often runs several headlines on one story within two minutes of a burst, so a story's words
collect hits together; `stories` (distinct bursts hit) shows how many separate events stand behind a term.
"""

import re
from collections import defaultdict

import asyncpg
import numpy as np
import pandas as pd

from app.news_impact.pipeline import lag_weight

SHRINK = 5.0
RELEVANT = ("geo_risk", "oil_direct")

STOPWORDS = set("""
a an the and or but if of to in on at by for from with without into onto over under about after before as is are was
were be been being am do does did done has have had having it its it's this that these those there here than then so
such not no nor too very can could would should will shall may might must just also only own same other more most less
least much many some any each few all both own up down out off again further once via per amid says said say saying
told tells according report reports reported sources source source: we our you your they their them he his she her i
me my mine us's who whom whose which what when where why how while during since until vs v new latest update
""".split())
# Short words that matter here; every other one- or two-letter token is dropped.
KEEP_SHORT = {"us", "uk", "eu", "un", "uae", "opec", "iea", "eia", "api", "fed", "ecb", "boj", "pm", "fm"}
TOKEN = re.compile(r"[a-z][a-z'\-]*")

_cache: dict[tuple, dict] = {}


def invalidate() -> None:
    _cache.clear()


def tokens(title: str) -> set[str]:
    words = []
    for w in TOKEN.findall(title.lower().replace("’", "'")):
        w = w.strip("'-")
        if w.endswith("'s"):
            w = w[:-2]
        if not w or w in STOPWORDS or (len(w) <= 2 and w not in KEEP_SHORT):
            words.append(None)  # breaks a pair
            continue
        words.append(w)
    out = {w for w in words if w}
    out |= {f"{a} {b}" for a, b in zip(words, words[1:]) if a and b}
    return out


async def load(conn: asyncpg.Connection, product: str, scope: str) -> pd.DataFrame:
    cats = RELEVANT if scope == "relevant" else None
    rows = await conn.fetch(
        """SELECT h.id, h.title, h.category, h.published_at, r.event_id, r.range_ratio,
                  EXTRACT(EPOCH FROM (h.published_at AT TIME ZONE 'UTC') - e.onset)::int AS lag_s,
                  e.move_ticks AS ev_move, e.score AS ev_score
           FROM news_impact.headline_reactions r
           JOIN cns.headlines h ON h.id = r.headline_id
           LEFT JOIN news_impact.events e ON e.id = r.event_id
           WHERE r.product = $1 AND h.kind = 'narrative' AND ($2::text[] IS NULL OR h.category = ANY($2::text[]))""",
        product, list(cats) if cats else None)
    return pd.DataFrame([dict(r) for r in rows],
                        columns=["id", "title", "category", "published_at", "event_id", "range_ratio", "lag_s", "ev_move", "ev_score"])


def score(df: pd.DataFrame, min_n: int) -> dict:
    if df.empty:
        return {"n_headlines": 0, "base_rate": None, "terms": []}
    hit = np.where(df["event_id"].notna(), lag_weight(df["lag_s"].fillna(9999).to_numpy()), 0.0)
    base = float(hit.mean())
    acc: dict[str, list[int]] = defaultdict(list)
    for i, title in enumerate(df["title"]):
        for t in tokens(title):
            acc[t].append(i)
    out = []
    ev_ids, ev_move, ev_score = df["event_id"].to_numpy(), df["ev_move"].to_numpy(), df["ev_score"].to_numpy()
    for term, idx in acc.items():
        n = len(idx)
        if n < min_n:
            continue
        idx = np.array(idx)
        h = hit[idx]
        hits = float(h.sum())
        rate = hits / n
        lift = ((hits + SHRINK * base) / (n + SHRINK)) / base if base > 0 else None
        z = (hits - n * base) / np.sqrt(n * base * (1 - base)) if 0 < base < 1 else None
        hit_idx = idx[h > 0]
        events = {int(e) for e in ev_ids[hit_idx]}
        moves = ev_move[hit_idx].astype(float)
        best = hit_idx[np.argsort(-ev_score[hit_idx].astype(float))][:3] if len(hit_idx) else []
        out.append({
            "term": term,
            "n": n,
            "hits": round(hits, 2),
            "hit_rate": rate,
            "lift": lift,
            "z": float(z) if z is not None else None,
            "stories": len(events),
            "up_share": float((moves > 0).mean()) if len(moves) else None,
            "mean_move": float(moves.mean()) if len(moves) else None,
            "median_range_ratio": float(np.median(df["range_ratio"].to_numpy()[idx])),
            "examples": [{"id": int(df["id"].iat[j]), "title": df["title"].iat[j], "event_id": int(ev_ids[j])} for j in best],
        })
    out.sort(key=lambda r: (-(r["z"] or 0), -r["n"]))
    return {"n_headlines": int(len(df)), "base_rate": base, "terms": out}


async def keyword_table(conn: asyncpg.Connection, build_id: int, product: str, scope: str, min_n: int) -> dict:
    key = (build_id, product, scope, min_n)
    if key not in _cache:
        _cache[key] = score(await load(conn, product, scope), min_n)
    return _cache[key]
