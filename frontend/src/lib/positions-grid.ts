// Model behind the Positions grid: one column per tenor, one row per strategy code, one pill per
// (strategy, tenor) cell that the live instruments in `instruments.json` can price. Everything here is
// pure -- the grid component re-runs it on a timer against the shared tick store.
import type { InstrumentRecord } from "@/lib/api"
import { PRICE_MULTIPLIER } from "@/lib/position-pricing"
import type { Position } from "@/lib/positions-api"
import type { RowStore } from "@/lib/row-store"
import { resolveStrategy, STRATEGY_CODES, type Leg } from "@/lib/strategy-resolver"
import { addMonths, MONTH_CODES, monthsBetween } from "@/lib/tenor"
import { priceOf, toNumber, type Tick } from "@/lib/ticks"

/** The product switcher: desk shorthand on the button, the `instruments.json` product key behind it. */
export const GRID_PRODUCTS = [
  { code: "BRN", product: "Brent" },
  { code: "CL", product: "WTI" },
  { code: "CLBZ", product: "CLBZZ" },
] as const

export type GridProductCode = (typeof GRID_PRODUCTS)[number]["code"]

/** Strategy codes grouped by kind, for the strategy pickers and the grid's Add row menu. */
export const STRATEGY_GROUPS: { heading: string; codes: { code: string; label: string }[] }[] = [
  { heading: "Outright", codes: [{ code: "OUT", label: "Outright" }] },
  { heading: "Spreads", codes: [1, 2, 3, 6, 12].map((n) => ({ code: `${n}MS`, label: `${n}MS` })) },
  { heading: "Flies", codes: [1, 2, 3, 6, 12].map((n) => ({ code: `${n}MF`, label: `${n}MF` })) },
  {
    heading: "Double flies",
    codes: [...[1, 2, 3, 6, 12].map((n) => ({ code: `${n}MDF`, label: `${n}MDF` })), { code: "1MDF12", label: "1MDF12 (1:2)" }],
  },
]

/** Rows a product starts with before the user adds or removes any; codes the product can't price are dropped. */
export const DEFAULT_ROWS = ["OUT", "1MS", "1MF", "1MDF", "1MDF12", "2MDF", "3MS", "3MF", "3MDF", "6MS", "6MDF"]

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/** "G27" -> "Feb27", the column header the desk sheet uses. */
export function tenorHeader(tenor: string): string {
  const m = MONTH_CODES.indexOf(tenor[0] ?? "")
  return m < 0 ? tenor : `${MONTH_NAMES[m]}${tenor.slice(1)}`
}

/** Row label: "OUT" reads as "Outright", the 1:2 double fly as "1MDF 1:2". */
export function rowLabel(code: string): string {
  if (code === "OUT") return "Outright"
  if (code === "1MDF12") return "1MDF 1:2"
  return code
}

function compareTenor(a: string, b: string): number {
  return monthsBetween(b, a) ?? 0
}

/** Per leg: mid, else last trade, else settlement, else close -- so a cell still prices out of hours
 * or on a quiet contract instead of going blank. `null` only when a leg has never ticked at all. */
export function legPrice(tick: Tick | undefined): number | null {
  if (!tick) return null
  return priceOf(tick, "mid") ?? toNumber(tick.tradePrice) ?? toNumber(tick.settlementPrice) ?? toNumber(tick.close)
}

export function markOf(legs: Leg[], store: RowStore<Tick>): number | null {
  let total = 0
  for (const { item, weight } of legs) {
    const price = legPrice(store.getRow(item))
    if (price === null) return null
    total += weight * price
  }
  return total
}

/** Signed lots: + for long (buy), - for short (sell). */
export function signedSize(position: Pick<Position, "side" | "size">): number {
  return position.side === "long" ? position.size : -position.size
}

export function positionPnl(position: Position, mark: number | null): number | null {
  if (mark === null) return null
  return signedSize(position) * (mark - position.average_price) * PRICE_MULTIPLIER
}

/** Each live feed item as outright legs: OUT(T) = {T:1}, an N-month spread "A-B" = {A:1, B:-1},
 * a quoted 1-month fly at T = {T:1, T+1:-2, T+2:1}. Used to net every position down to outrights. */
export function outrightDecomposition(instruments: InstrumentRecord[]): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>()
  for (const i of instruments) {
    const parts = i.tenor.split("-")
    if (i.instrument_type === "OUTRIGHT") out.set(i.item, new Map([[i.tenor, 1]]))
    else if (i.instrument_type === "FLY") out.set(i.item, new Map([[i.tenor, 1], [addMonths(i.tenor, 1), -2], [addMonths(i.tenor, 2), 1]]))
    else if (/MS$/.test(i.instrument_type) && parts.length === 2) out.set(i.item, new Map([[parts[0]!, 1], [parts[1]!, -1]]))
  }
  return out
}

/** Net outright lots per tenor across every open position in `product` (the sheet's first row). */
export function outrightCoefficients(positions: Position[], product: string, decomposition: Map<string, Map<string, number>>): Map<string, number> {
  const coef = new Map<string, number>()
  for (const p of positions) {
    if (p.status !== "open" || p.product !== product) continue
    const lots = signedSize(p)
    for (const leg of p.legs) {
      const parts = decomposition.get(leg.item)
      if (!parts) continue
      for (const [tenor, w] of parts) coef.set(tenor, (coef.get(tenor) ?? 0) + lots * leg.weight * w)
    }
  }
  for (const [t, v] of coef) if (Math.abs(v) < 1e-9) coef.delete(t)
  return coef
}

export function cellKey(code: string, tenor: string): string {
  return `${code}|${tenor}`
}

/** `code|tenor` -> legs for every cell the live instruments can price. */
export function resolveCells(product: string, codes: readonly string[], tenors: string[], instruments: InstrumentRecord[]): Map<string, Leg[]> {
  const cells = new Map<string, Leg[]>()
  for (const code of codes) {
    for (const t of tenors) {
      const legs = resolveStrategy(code, product, t, instruments)
      if (legs) cells.set(cellKey(code, t), legs)
    }
  }
  return cells
}

/** Every month from the product's first live month to its last, so a strategy can be tried at any of them. */
export function candidateTenors(product: string, instruments: InstrumentRecord[]): string[] {
  const seen = new Set<string>()
  for (const i of instruments) if (i.product === product) for (const t of i.tenor.split("-")) seen.add(t)
  const sorted = [...seen].sort(compareTenor)
  if (sorted.length === 0) return []
  const span = monthsBetween(sorted[0]!, sorted[sorted.length - 1]!) ?? 0
  return Array.from({ length: span + 1 }, (_, k) => addMonths(sorted[0]!, k))
}

/** Leg ids for months the live feed doesn't list: they never tick, so a cell built on one is tradeable but
 * shows no live price. Kept distinct from real instrument ids so they can't collide. */
export const UNPRICED_PREFIX = "unpriced:"

/** `instruments` plus a stand-in OUTRIGHT for every month in `tenors` the product has no live outright for,
 * so every strategy resolves at every month (and nets to outright lots) even where nothing is quoted. Real
 * instruments always win: the resolver finds them first, and stand-ins only fill the gaps. */
export function withUnpricedOutrights(product: string, tenors: string[], instruments: InstrumentRecord[]): InstrumentRecord[] {
  const live = new Set(instruments.filter((i) => i.product === product && i.instrument_type === "OUTRIGHT").map((i) => i.tenor))
  const extra = tenors
    .filter((t) => !live.has(t))
    .map<InstrumentRecord>((t) => ({
      item: `${UNPRICED_PREFIX}${product}:${t}`,
      instrument_id: `${UNPRICED_PREFIX}${product}:${t}`,
      product,
      product_label: product,
      tenor: t,
      label: t,
      instrument_type: "OUTRIGHT",
      sort_key: [Number(t.slice(1)), MONTH_CODES.indexOf(t[0] ?? "") + 1],
    }))
  return extra.length ? [...instruments, ...extra] : instruments
}

/** Codes the product can price at one or more tenors -- what the Add row menu offers. */
export function priceableCodes(product: string, tenors: string[], instruments: InstrumentRecord[]): Set<string> {
  const codes = new Set<string>()
  for (const code of STRATEGY_CODES) if (tenors.some((t) => resolveStrategy(code, product, t, instruments))) codes.add(code)
  return codes
}

/** Columns actually shown: the span from the first to the last month any shown row prices or the book is exposed in. */
export function visibleTenors(candidates: string[], cells: Map<string, Leg[]>, coefficients: Map<string, number>): string[] {
  const used = new Set<string>(coefficients.keys())
  for (const key of cells.keys()) used.add(key.split("|")[1]!)
  const first = candidates.findIndex((t) => used.has(t))
  if (first < 0) return []
  let last = first
  candidates.forEach((t, i) => {
    if (used.has(t)) last = i
  })
  return candidates.slice(first, last + 1)
}

const ROWS_KEY = "crude-quant:positions-grid:rows"

export function loadRows(mode: string, product: string): string[] | null {
  try {
    const raw = localStorage.getItem(`${ROWS_KEY}:${mode}:${product}`)
    const parsed: unknown = raw ? JSON.parse(raw) : null
    return Array.isArray(parsed) && parsed.every((c) => typeof c === "string") ? parsed : null
  } catch {
    return null
  }
}

export function saveRows(mode: string, product: string, rows: string[]): void {
  try {
    localStorage.setItem(`${ROWS_KEY}:${mode}:${product}`, JSON.stringify(rows))
  } catch {
    // Private mode / full storage: the layout just won't persist.
  }
}
