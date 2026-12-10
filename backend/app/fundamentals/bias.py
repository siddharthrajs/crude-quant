"""The fundamental bias table: a directional view, with conviction, on a fixed set of crude spreads and product cracks.

    python -m app.fundamentals.bias build [YYYY-MM-DD]     cut the reports into bias_bundles/<date>.txt
    python -m app.fundamentals.bias check bias/<date>.json  validate a table Claude wrote

The last step of a day's pipeline, after the forecaster. `build` takes the latest Oilgram News on or before the date
(default: the newest one downloaded) plus every Price Report dated after the previous News and up to the date, and
keeps the pages that talk about crude spreads, the Brent/WTI complex and middle distillates (gasoil, diesel,
heating oil), after a Brent/CL curve snapshot from settlements. Unlike the scenario bundle it keeps product
commentary, because GO, HO and HOGO need it. Claude then
reads that bundle, follows prompts/bias_table.md and writes bias/<date>.json; `check` validates it. The dashboard's
Fundamentals > Bias tab serves the newest file (GET /api/fnd/bias), so a new file shows on the next refresh.
"""

import asyncio
import datetime as dt
import json
import re
import sys

from app.fundamentals.bundle import squeeze
from app.fundamentals.common import DATA, TEXT, connect

BIAS = DATA / "bias"
BIAS_BUNDLES = DATA / "bias_bundles"

# The rows, in display order. `key` is stable across runs so the tab can show what changed. `group` heads a block of
# rows in the tab. Spread buckets are by listed month: front M1-M4, mid M4-M12, back M12-M36 (see CURVE_BUCKETS).
INSTRUMENTS = [
    ("brent_outright", "Brent outright", "Brent"),
    ("brent_front", "Brent front spreads", "Brent"),
    ("brent_mid", "Brent mid spreads", "Brent"),
    ("brent_back", "Brent back spreads", "Brent"),
    ("cl_outright", "CL outright", "WTI"),
    ("cl_front", "CL front spreads", "WTI"),
    ("cl_mid", "CL mid spreads", "WTI"),
    ("cl_back", "CL back spreads", "WTI"),
    ("cl_bz", "CL–BZ", "Arb"),
    ("go_cracks", "GO cracks", "Products"),
    ("ho_cracks", "HO cracks", "Products"),
    ("hogo", "HOGO (HO–GO)", "Products"),
]
DIRECTIONS = ("bullish", "bearish", "neutral", "conditional")
CONVICTIONS = ("low", "medium", "high", "very-high")

# Curve snapshot added to the bundle: (label, from month, to month); a bucket's value is the average monthly spread
# between the two listed months, so buckets of different widths compare.
CURVE_BUCKETS = [("front M1-M4", 1, 4), ("mid M4-M12", 4, 12), ("back M12-M36", 12, 36)]
CURVE_PRODUCTS = [("Brent", "CO"), ("CL", "CL")]

TOPIC = re.compile(
    r"\b(Brent|Dubai|WTI|Midland|Murban|Oman|backwardation|contango|spread|time.?spread|CFD|Dated|EFS|"
    r"gasoil|gas oil|diesel|ULSD|heating oil|distillate|middle distillate|jet|kerosene|crack|margin|ARA|"
    r"Cushing|inventor|stocks|refinery|OPEC|Hormuz|sanction|arbitrage|arb)\b", re.I)
PRICE_CODE = re.compile(r"\b[A-Z]{4,5}\d{2}\b")


def _pages(stem: str) -> list[str]:
    return (TEXT / f"{stem}.txt").read_text(encoding="latin-1").split("\f")


def _keep(page: str, min_hits: int) -> bool:
    if "TRAINING" in page[:300] or "Contact Client Services" in page:
        return False
    if len(PRICE_CODE.findall(page)) > 25:  # symbol listings and assessment tables
        return False
    return len(TOPIC.findall(page)) >= min_hits


CURVE_SQL = """
SELECT s.trade_date, c.product, s.settle,
       row_number() OVER (PARTITION BY c.product, s.trade_date ORDER BY c.expiry) AS m
FROM qh_settlements s JOIN qh_contracts c USING (code)
WHERE c.product = ANY($1) AND s.trade_date BETWEEN $2 AND $3 AND c.expiry >= s.trade_date"""


async def _curves(as_of: dt.date) -> dict[str, dict[dt.date, dict[int, float]]]:
    """{product: {trade_date: {listed month: settle}}} for about a year of settlements up to as_of."""
    conn = await connect()
    try:
        rows = await conn.fetch(CURVE_SQL, ["CO", "CL", "WTCLCO"], as_of - dt.timedelta(days=380), as_of)
    finally:
        await conn.close()
    out: dict[str, dict[dt.date, dict[int, float]]] = {}
    for r in rows:
        out.setdefault(r["product"], {}).setdefault(r["trade_date"], {})[r["m"]] = float(r["settle"])
    return out


def _metrics(curve: dict[int, float]) -> dict[str, float | None]:
    m: dict[str, float | None] = {"outright M1": curve.get(1)}
    last = max(curve, default=0)
    for label, a, b in CURVE_BUCKETS:
        if b not in curve and last - a >= 8:  # Brent lists 35 months some days: take the furthest listed one
            b = last
        m[label] = (curve[a] - curve[b]) / (b - a) if a in curve and b in curve else None
    return m


def curve_snapshot(as_of: str) -> str:
    """Text table of Brent and CL outright and spread buckets, plus WTI-Brent, for the bundle: latest settle on or
    before as_of, change over 5 and 20 trading days, and where the latest sits in the past year (percentile)."""
    data = asyncio.run(_curves(dt.date.fromisoformat(as_of)))
    lines = ["===== CURVE SNAPSHOT (qh_settlements; spread buckets = average monthly spread, $/b, positive = "
             "backwardation) ====="]
    series = [(name, prod, _metrics) for name, prod in CURVE_PRODUCTS]
    series.append(("CL-BZ (ICE WTI-Brent M1)", "WTCLCO", lambda c: {"M1": c.get(1)}))
    for name, prod, fn in series:
        days = sorted(data.get(prod, {}))
        if not days:
            lines.append(f"{name}: no settlements")
            continue
        hist = [fn(data[prod][d]) for d in days]
        cur = hist[-1]
        lines.append(f"{name}  (latest settle {days[-1]})")
        lines.append(f"  {'metric':<16}{'latest':>9}{'chg 5d':>9}{'chg 20d':>9}{'1y pctile':>11}")
        for k, v in cur.items():
            if v is None:
                continue
            def chg(n):
                old = hist[-1 - n].get(k) if len(hist) > n else None
                return f"{v - old:+9.2f}" if old is not None else f"{'n/a':>9}"
            vals = [h[k] for h in hist if h.get(k) is not None]
            pct = 100 * sum(x <= v for x in vals) / len(vals)
            lines.append(f"  {k:<16}{v:9.2f}{chg(5)}{chg(20)}{pct:10.0f}%")
    return "\n".join(lines)


def build(day: str | None = None) -> tuple[str, list[str]]:
    """Write bias_bundles/<as_of>.txt, as_of being the newest source date; return (as_of, price report dates)."""
    news = sorted(f.stem[5:] for f in TEXT.glob("news_*.txt") if f.stat().st_size > 1000 and (day is None or f.stem[5:] <= day))
    assert news, "no Oilgram News text: run fetch and bundle first"
    d = news[-1]
    prev = news[-2] if len(news) > 1 else "0000"
    upto = day or "9999"
    prices = sorted(f.stem[6:] for f in TEXT.glob("price_*.txt")
                    if f.stat().st_size > 1000 and prev < f.stem[6:] <= max(d, upto))
    parts = [f"===== OILGRAM NEWS dated {d} =====\n"
             + "\n\f\n".join(squeeze(p) for p in _pages(f"news_{d}") if _keep(p, 2))]
    for x in prices:
        parts.append(f"===== OILGRAM PRICE REPORT dated {x} (spread, crude and distillate commentary) =====\n"
                     + "\n\f\n".join(squeeze(p) for p in _pages(f"price_{x}") if _keep(p, 6)))
    BIAS_BUNDLES.mkdir(parents=True, exist_ok=True)
    as_of = max([d, *prices])  # the table is dated by its newest source
    parts.insert(0, curve_snapshot(as_of))
    for old in BIAS_BUNDLES.glob(f"{d}*.txt"):
        old.unlink()
    (BIAS_BUNDLES / f"{as_of}.txt").write_text("\n".join(parts), encoding="utf-8")
    return as_of, prices


def check(table: dict) -> list[str]:
    """Problems with a bias table; empty when it is valid."""
    errs = []
    if not re.fullmatch(r"\d{4}-\d\d-\d\d", str(table.get("as_of", ""))):
        errs.append("as_of must be YYYY-MM-DD")
    if not table.get("sources"):
        errs.append("sources is empty")
    rows = table.get("rows", [])
    keys = [r.get("key") for r in rows]
    want = [k for k, _, _ in INSTRUMENTS]
    if keys != want:
        errs.append(f"rows must be exactly {want} in that order, got {keys}")
    for r in rows:
        k = r.get("key")
        if r.get("direction") not in DIRECTIONS:
            errs.append(f"{k}: direction must be one of {DIRECTIONS}")
        if r.get("conviction") not in CONVICTIONS:
            errs.append(f"{k}: conviction must be one of {CONVICTIONS}")
        for f in ("bias", "rationale"):
            if not str(r.get(f, "")).strip():
                errs.append(f"{k}: {f} is empty")
        if not isinstance(r.get("drivers", []), list):
            errs.append(f"{k}: drivers must be a list")
    return errs


def latest(day: str | None = None) -> tuple[dict | None, dict | None, list[str]]:
    """(table on or before `day` or the newest, the one before it, every date with a table)."""
    dates = sorted(f.stem for f in BIAS.glob("*.json")) if BIAS.exists() else []
    pick = [x for x in dates if day is None or x <= day]
    if not pick:
        return None, None, dates
    groups = {k: g for k, _, g in INSTRUMENTS}

    def read(x: str) -> dict:
        t = json.loads((BIAS / f"{x}.json").read_text(encoding="utf-8"))
        for r in t.get("rows", []):
            r.setdefault("group", groups.get(r.get("key"), ""))
        return t
    return read(pick[-1]), read(pick[-2]) if len(pick) > 1 else None, dates


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "build"
    if cmd == "build":
        d, p = build(sys.argv[2] if len(sys.argv) > 2 else None)
        f = BIAS_BUNDLES / f"{d}.txt"
        print(f"{f}  as_of {d}  price reports {p}  {f.stat().st_size} bytes")
        print(f"write {BIAS / (d + '.json')} following app/fundamentals/prompts/bias_table.md")
    elif cmd == "check":
        problems = check(json.loads(open(sys.argv[2], encoding="utf-8").read()))
        print("\n".join(problems) or "ok")
        sys.exit(1 if problems else 0)
    else:
        sys.exit(__doc__)
