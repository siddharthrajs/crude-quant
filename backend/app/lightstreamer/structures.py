"""Synthetic instruments: weighted combinations of live legs.

A structure (a spread, a fly, a double-fly, or any custom combination the user
builds) has no feed subscription of its own -- it is priced by summing its
legs' own price fields, weighted, every time any leg ticks. `StructureEngine`
keeps the last tick seen for every leg item and, on each new tick, recomputes
and returns every structure that depends on it.

Only price-like fields are combined: a spread has a price, not a size or a
trade side, so quantities and state fields are left out of the synthetic row.
"""

import itertools
import math
import threading
from dataclasses import dataclass

PRICE_FIELDS = [
    "bidPrice", "askPrice", "tradePrice", "impliedBidPrice", "impliedAskPrice",
    "open", "close", "high", "low", "settlementPrice", "VWAP", "indicativeOpen",
]


@dataclass
class Leg:
    item: str
    weight: float


@dataclass
class Structure:
    id: str
    label: str
    legs: list[Leg]
    product: str | None = None
    # "fly" / "dfly" for the auto-generated flies and double-flies, "custom" for anything the user builds.
    kind: str = "custom"


class StructureEngine:
    """Owns the structure registry and the last-known tick for every leg it watches."""

    def __init__(self):
        self._lock = threading.RLock()
        self._structures: dict[str, Structure] = {}
        self._watchers: dict[str, set[str]] = {}
        self._last: dict[str, dict] = {}

    def list_structures(self) -> list[Structure]:
        with self._lock:
            return list(self._structures.values())

    def get_structure(self, structure_id: str) -> Structure | None:
        with self._lock:
            return self._structures.get(structure_id)

    def add_structure(self, structure: Structure) -> Structure:
        with self._lock:
            self._structures[structure.id] = structure
            for leg in structure.legs:
                self._watchers.setdefault(leg.item, set()).add(structure.id)
            return structure

    def remove_structure(self, structure_id: str) -> bool:
        with self._lock:
            structure = self._structures.pop(structure_id, None)
            if not structure:
                return False
            for leg in structure.legs:
                watchers = self._watchers.get(leg.item)
                if watchers is not None:
                    watchers.discard(structure_id)
            return True

    def last_ticks(self, items) -> dict[str, dict]:
        """The last raw tick seen for each of `items` that has ticked (a copy, safe to read off-thread)."""
        with self._lock:
            return {item: dict(t) for item in items if (t := self._last.get(item)) is not None}

    def ingest(self, tick: dict) -> list[dict]:
        """Record a raw tick and recompute every structure that has it as a leg."""
        item = tick.get("key")
        if not item:
            return []
        with self._lock:
            self._last[item] = tick
            structure_ids = list(self._watchers.get(item, ()))
            return [row for sid in structure_ids if (row := self._compute(self._structures[sid])) is not None]

    def _compute(self, structure: Structure) -> dict:
        leg_ticks = [self._last.get(leg.item) for leg in structure.legs]
        row: dict = {"key": structure.id, "instrumentId": structure.id, "command": "UPDATE", "synthetic": True}
        for field_name in PRICE_FIELDS:
            total = 0.0
            complete = True
            for leg, tick in zip(structure.legs, leg_ticks):
                value = tick.get(field_name) if tick else None
                # The exchange reports an inapplicable field (an illiquid implied price, an
                # indicative open before the session starts) as the string "NaN". float("NaN")
                # parses it into a real NaN rather than raising, and json.dumps then serializes
                # that as a bare NaN token -- not valid JSON, which silently kills the *whole*
                # batch on the frontend's JSON.parse, not just this one field. Treat it exactly
                # like a missing value: this field isn't known, not "this field is not a number".
                numeric = _to_finite_float(value)
                if numeric is None:
                    complete = False
                    break
                total += leg.weight * numeric
            row[field_name] = total if complete else None
        return row


def _to_finite_float(value) -> float | None:
    if value is None:
        return None
    try:
        numeric = float(value)
    except (TypeError, ValueError):
        return None
    return numeric if math.isfinite(numeric) else None


def build_dfly_structures(records: list[dict]) -> list[Structure]:
    """One double-fly per adjacent pair of live flies in a product: DFly = Fly(n) - Fly(n+1)."""
    by_product: dict[str, list[dict]] = {}
    for record in records:
        if record["instrument_type"] == "FLY":
            by_product.setdefault(record["product"], []).append(record)

    structures = []
    for product, flies in by_product.items():
        flies.sort(key=lambda r: r["sort_key"])
        for a, b in itertools.pairwise(flies):
            structures.append(Structure(
                id=f"{product}:DFLY:{a['tenor']}-{b['tenor']}",
                label=f"{a['label']}/{b['label']} DFly",
                legs=[Leg(item=a["item"], weight=1.0), Leg(item=b["item"], weight=-1.0)],
                product=product,
                kind="dfly",
            ))
    structures.extend(_build_dfly_from_spreads(records))
    return structures


def _build_dfly_from_spreads(records: list[dict]) -> list[Structure]:
    """For products the feed quotes no flies for, one double-fly per run of three adjacent 1-month spreads.

    DFly(T) = Fly(T) - Fly(T+1) = Spread(T) - 2*Spread(T+1) + Spread(T+2). A structure's legs have to be
    feed items, not other structures, so it is built straight off the spreads. Labelled like the
    quoted-fly double-flies: "<front fly>/<next fly> DFly", each fly named for its front spread.
    """
    quoted_flies = {r["product"] for r in records if r["instrument_type"] == "FLY"}
    by_product: dict[str, list[dict]] = {}
    for record in records:
        if record["instrument_type"] == "1MS" and record["product"] not in quoted_flies:
            by_product.setdefault(record["product"], []).append(record)

    structures = []
    for product, spreads in by_product.items():
        spreads.sort(key=lambda r: r["sort_key"])
        for a, b, c in zip(spreads, spreads[1:], spreads[2:]):
            # Only a gapless run (T-T+1, T+1-T+2, T+2-T+3) makes a double-fly.
            if a["tenor"].split("-")[1] != b["tenor"].split("-")[0] or b["tenor"].split("-")[1] != c["tenor"].split("-")[0]:
                continue
            structures.append(Structure(
                id=f"{product}:DFLY:{a['tenor']}-{b['tenor']}-{c['tenor']}",
                label=f"{a['label']}/{b['label']} DFly",
                legs=[Leg(item=a["item"], weight=1.0), Leg(item=b["item"], weight=-2.0), Leg(item=c["item"], weight=1.0)],
                product=product,
                kind="dfly",
            ))
    return structures


DFLY12_PRODUCTS = ("Brent", "WTI", "CLBZZ")
DFLY12_TENORS = ("Z26", "F27", "G27", "H27", "J27")


def build_dfly12_structures(records: list[dict]) -> list[Structure]:
    """1:2 double-flies for the front of the Brent, WTI and CLBZZ curves: DFly12(T) = Fly(T) - 2*Fly(T+1).

    Only for the fly tenors in `DFLY12_TENORS`. A product with quoted flies is built straight off them;
    one without (CLBZZ) off its 1-month spreads, since a structure's legs have to be feed items:
    Fly(T) - 2*Fly(T+1) = Spread(T) - 3*Spread(T+1) + 2*Spread(T+2).
    """
    by_product: dict[str, dict[str, dict[str, dict]]] = {}
    for record in records:
        if record["product"] in DFLY12_PRODUCTS and record["instrument_type"] in ("FLY", "1MS"):
            # Keyed by front month, so a spread "Z26-F27" and a fly "Z26" both live under "Z26".
            front = record["tenor"].split("-")[0]
            by_product.setdefault(record["product"], {}).setdefault(record["instrument_type"], {})[front] = record

    structures = []
    for product, by_type in by_product.items():
        flies = by_type.get("FLY", {})
        spreads = by_type.get("1MS", {})
        months = sorted({*flies, *spreads}, key=lambda t: (int(t[1:]), "FGHJKMNQUVXZ".index(t[0])))
        for tenor in DFLY12_TENORS:
            if tenor not in months or months.index(tenor) + 2 >= len(months):
                continue
            i = months.index(tenor)
            nxt, nxt2 = months[i + 1], months[i + 2]
            if flies:
                if tenor not in flies or nxt not in flies:
                    continue
                legs = [Leg(item=flies[tenor]["item"], weight=1.0), Leg(item=flies[nxt]["item"], weight=-2.0)]
            else:
                if not all(t in spreads for t in (tenor, nxt, nxt2)):
                    continue
                legs = [
                    Leg(item=spreads[tenor]["item"], weight=1.0),
                    Leg(item=spreads[nxt]["item"], weight=-3.0),
                    Leg(item=spreads[nxt2]["item"], weight=2.0),
                ]
            structures.append(Structure(
                id=f"{product}:DFLY12:{tenor}",
                label=f"{tenor}/2x{nxt} DFly",
                legs=legs,
                product=product,
                kind="dfly12",
            ))
    return structures


SPACINGS = (2, 3, 6)
_MONTHS = "FGHJKMNQUVXZ"


def _abs_month(tenor: str) -> int:
    return int(tenor[1:]) * 12 + _MONTHS.index(tenor[0])


def _tenor(absolute: int) -> str:
    return f"{_MONTHS[absolute % 12]}{absolute // 12 % 100:02d}"


def _combine(*parts: tuple[float, dict[str, float]]) -> dict[str, float]:
    """coef * legs summed per item; a leg two parts share, wing to wing, nets out and is dropped."""
    out: dict[str, float] = {}
    for coef, legs in parts:
        for item, weight in legs.items():
            out[item] = out.get(item, 0.0) + coef * weight
    return {item: w for item, w in out.items() if abs(w) > 1e-9}


def build_spaced_structures(records: list[dict]) -> list[Structure]:
    """2-, 3- and 6-month spreads, flies and double-flies for every live product.

    N-month spread at T = OUT(T) - OUT(T+N), front minus back like the quoted 1MS; the quoted `{N}MS`
    instrument stands in for it wherever the feed has one (Brent's quarterly 3MS and half-yearly 6MS),
    so the curve runs past the last listed outright. The feed quotes no 2MS, so 2-month structures are
    built from outrights only: 2MS = OUT(T) - OUT(T+2), 2MF = OUT(T) - 2*OUT(T+2) + OUT(T+4),
    2MDF = OUT(T) - 3*OUT(T+2) + 3*OUT(T+4) - OUT(T+6). Fly(T) = Spread(T) - Spread(T+N) and
    DFly(T) = Fly(T) - Fly(T+N), each built straight off feed items and labelled by its front month T.
    Kinds are "2ms"/"2mf"/"2mdf", "3ms"/"3mf"/"3mdf" and "6ms"/"6mf"/"6mdf"; a quoted spread is a one-leg structure.
    """
    by_product: dict[str, list[dict]] = {}
    for record in records:
        by_product.setdefault(record["product"], []).append(record)

    structures = []
    for product, recs in by_product.items():
        outrights = {_abs_month(r["tenor"]): r["item"] for r in recs if r["instrument_type"] == "OUTRIGHT"}
        for n in SPACINGS:
            quoted: dict[int, str] = {}
            for r in recs:
                if r["instrument_type"] != f"{n}MS":
                    continue
                front, back = (_abs_month(t) for t in r["tenor"].split("-"))
                if back - front == n:
                    quoted[front] = r["item"]

            spreads: dict[int, dict[str, float]] = {t: {item: 1.0} for t, item in quoted.items()}
            for t, item in outrights.items():
                if t not in spreads and t + n in outrights:
                    spreads[t] = {item: 1.0, outrights[t + n]: -1.0}
            flies = {t: _combine((1, s), (-1, spreads[t + n])) for t, s in spreads.items() if t + n in spreads}
            dflies = {t: _combine((1, f), (-1, flies[t + n])) for t, f in flies.items() if t + n in flies}

            for code, kind, by_tenor in ((f"{n}MS", f"{n}ms", spreads), (f"{n}MF", f"{n}mf", flies), (f"{n}MDF", f"{n}mdf", dflies)):
                for t in sorted(by_tenor):
                    structures.append(Structure(
                        id=f"{product}:{code}:{_tenor(t)}",
                        label=_tenor(t),
                        legs=[Leg(item=item, weight=w) for item, w in by_tenor[t].items()],
                        product=product,
                        kind=kind,
                    ))
    return structures


def build_fly_structures(records: list[dict]) -> list[Structure]:
    """For products the feed quotes no flies for, one 1-month fly per adjacent pair of 1-month spreads.

    Fly(T) = Spread(T) - Spread(T+1), the same definition the frontend's strategy resolver
    uses, where Spread(T) is the T-(T+1) 1MS instrument and Fly(T) takes the label of its front spread.
    """
    quoted_flies = {r["product"] for r in records if r["instrument_type"] == "FLY"}
    by_product: dict[str, list[dict]] = {}
    for record in records:
        if record["instrument_type"] == "1MS" and record["product"] not in quoted_flies:
            by_product.setdefault(record["product"], []).append(record)

    structures = []
    for product, spreads in by_product.items():
        spreads.sort(key=lambda r: r["sort_key"])
        for a, b in itertools.pairwise(spreads):
            # Only adjacent spreads (T-T+1 then T+1-T+2) make a fly; skip a gap in the listed curve.
            if a["tenor"].split("-")[1] != b["tenor"].split("-")[0]:
                continue
            structures.append(Structure(
                id=f"{product}:FLY:{a['tenor']}-{b['tenor']}",
                label=a["label"],
                legs=[Leg(item=a["item"], weight=1.0), Leg(item=b["item"], weight=-1.0)],
                product=product,
                kind="fly",
            ))
    return structures
