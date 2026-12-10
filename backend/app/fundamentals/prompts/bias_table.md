# Fundamental bias table (one date)

You write the dashboard's Fundamentals > Bias table: for a fixed list of crude outrights, curve segments and product
cracks, the direction the latest Platts reports point to, and how strongly. It is a fundamental read for traders,
not a price forecast, so it states what the evidence implies and how much of it there is.

## Input
`bias_bundles/YYYY-MM-DD.txt` under backend/data/fundamentals, built by `python -m app.fundamentals.bias build`:
1. A **curve snapshot** from settlements: Brent and CL outright M1 and three spread buckets, plus ICE WTI-Brent M1,
   each with its latest value, change over 5 and 20 trading days, and 1-year percentile. A bucket is the average
   monthly spread between its listed months, positive = backwardation (front M1-M4, mid M4-M12, back M12-M36; Brent
   uses its furthest listed month when M36 is not listed). 20-day changes in M1 can span a contract roll.
2. The latest Oilgram News plus the Price Reports since the previous News, cut to crude, spread and distillate pages.

Read all of it in chunks. Use only this bundle, the earlier tables in `bias/` (to keep a view stable unless the
evidence moved), and the day's fact sheet in `facts/` if there is one. No outside knowledge of events. The snapshot
tells you where each segment stands and how it has moved; the reports tell you why and what comes next. Say so
when they disagree, and lower conviction.

## Rows (exactly these, in this order; `key` and `instrument` verbatim)
| key | instrument | what "bullish" means |
|---|---|---|
| brent_outright | Brent outright | ICE Brent front month rises |
| brent_front | Brent front spreads | Brent M1-M4 spreads strengthen (more backwardation) |
| brent_mid | Brent mid spreads | Brent M4-M12 spreads strengthen |
| brent_back | Brent back spreads | Brent M12-M36 spreads strengthen |
| cl_outright | CL outright | NYMEX WTI front month rises |
| cl_front | CL front spreads | WTI M1-M4 spreads strengthen |
| cl_mid | CL mid spreads | WTI M4-M12 spreads strengthen |
| cl_back | CL back spreads | WTI M12-M36 spreads strengthen |
| cl_bz | CL–BZ | WTI rises relative to Brent (spread less negative) |
| go_cracks | GO cracks | ICE gasoil crack vs Brent widens |
| ho_cracks | HO cracks | NYMEX ULSD (HO) crack vs WTI/Brent widens |
| hogo | HOGO (HO–GO) | HO rises relative to ICE gasoil |

Prompt, near-term evidence (flows, attacks, stocks, refinery runs) mostly drives the outright and front spreads.
Mid and back spreads move on the balance a few months to a few years out (agency balance forecasts, OPEC+ policy,
capacity returning, demand outlooks), and they often move less or the other way: judge them on that evidence,
not by copying the front.

## Fields per row
- `direction`: bullish | bearish | neutral | conditional (use conditional when the bias hinges on a stated
  uncertainty, and say which in `bias`).
- `bias`: the short label shown in the table, under 60 characters, e.g. "Bullish", "Relatively weaker",
  "More negative", "Conditional; conflicting physical signals", "Downside bias if European tightness dominates".
- `conviction`: low | medium | high | very-high.
  - low: thin or conflicting evidence.
  - medium: the evidence leans one way, with real points against.
  - high: several independent pieces point the same way, little against, and the curve agrees.
  - very-high: as high, plus a large, recent, confirmed shock or data point that the market has not yet absorbed.
    Use it rarely.
- `rationale`: one or two sentences: the mechanism, from the reports and the snapshot.
- `drivers`: 2 to 4 short evidence items, each with the figure as printed and its source, e.g.
  "ARA gasoil stocks fell 120,000 mt w/w (Price 2026-12-09, p.4)" or "Brent front M1-M4 1.93, -0.30 over 5d
  (curve snapshot)".
- `risks`: one short phrase: what would flip the view.

## Output
Write `bias/<date>.json` (the bundle's date), exactly this shape:

```json
{
  "as_of": "YYYY-MM-DD",
  "sources": ["curve snapshot (settles to YYYY-MM-DD)", "oilgram_news YYYY-MM-DD", "oilgram_price YYYY-MM-DD"],
  "summary": "one sentence: the overall fundamental picture across these rows",
  "rows": [{"key": "", "instrument": "", "direction": "", "bias": "", "conviction": "", "rationale": "",
            "drivers": [""], "risks": ""}]
}
```

Then run `python -m app.fundamentals.bias check data/fundamentals/bias/<date>.json` from backend/ and fix anything
it reports. No restart is needed: the tab reads the newest file.
