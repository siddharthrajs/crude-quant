// Model behind the Positions grid: one column per tenor, one row per strategy code, one pill per
// (strategy, tenor) cell. Every strategy resolves to outright legs (see `strategy-resolver.ts`), so the
// grid needs no instrument catalogue. Everything here is pure.
import type { Position } from "@/lib/positions-api"
import { outrightTenor, resolveStrategy, type Leg } from "@/lib/strategy-resolver"
import { forwardTenors, MONTH_CODES, monthsBetween } from "@/lib/tenor"

/** The product switcher: desk shorthand on the button, the product key stored on each position behind it. */
export const GRID_PRODUCTS = [
  { code: "BRN", product: "Brent", label: "Brent" },
  { code: "CL", product: "WTI", label: "WTI" },
  { code: "CLBZ", product: "CLBZZ", label: "CLBZZ" },
] as const

/** How many forward months the grid and the Add position tenor picker offer, from next month on. */
export const FORWARD_MONTHS = 24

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

/** Rows a product starts with before the user adds or removes any. */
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

/** Signed lots: + for long (buy), - for short (sell). */
export function signedSize(position: Pick<Position, "side" | "size">): number {
  return position.side === "long" ? position.size : -position.size
}

/** The outright legs a position nets down to: re-resolved from its strategy and tenor, else read off
 * its stored legs where those are outright months. */
function outrightLegs(p: Position): { tenor: string; weight: number }[] {
  const legs = (p.tenor ? resolveStrategy(p.strategy_code, p.product, p.tenor) : null) ?? p.legs
  const out: { tenor: string; weight: number }[] = []
  for (const leg of legs) {
    const tenor = outrightTenor(leg.item)
    if (tenor) out.push({ tenor, weight: leg.weight })
  }
  return out
}

/** Net outright lots per tenor across every open position in `product` (the sheet's first row). */
export function outrightCoefficients(positions: Position[], product: string): Map<string, number> {
  const coef = new Map<string, number>()
  for (const p of positions) {
    if (p.status !== "open" || p.product !== product) continue
    const lots = signedSize(p)
    for (const { tenor, weight } of outrightLegs(p)) coef.set(tenor, (coef.get(tenor) ?? 0) + lots * weight)
  }
  for (const [t, v] of coef) if (Math.abs(v) < 1e-9) coef.delete(t)
  return coef
}

export function cellKey(code: string, tenor: string): string {
  return `${code}|${tenor}`
}

/** `code|tenor` -> legs for every cell. */
export function resolveCells(product: string, codes: readonly string[], tenors: string[]): Map<string, Leg[]> {
  const cells = new Map<string, Leg[]>()
  for (const code of codes) {
    for (const t of tenors) {
      const legs = resolveStrategy(code, product, t)
      if (legs) cells.set(cellKey(code, t), legs)
    }
  }
  return cells
}

/** The next `FORWARD_MONTHS` months, extended back to the earliest month an open position in `product`
 * is still held at, so a position is never off the sheet. */
export function candidateTenors(product: string, positions: Position[]): string[] {
  const forward = forwardTenors(FORWARD_MONTHS)
  const first = forward[0]!
  let back = 0
  for (const p of positions) {
    if (p.status !== "open" || p.product !== product || !p.tenor) continue
    back = Math.max(back, monthsBetween(p.tenor, first) ?? 0)
  }
  if (back === 0) return forward
  return [...forwardTenors(back, addMonthsDate(-back)), ...forward]
}

function addMonthsDate(months: number): Date {
  const d = new Date()
  return new Date(d.getFullYear(), d.getMonth() + months, 1)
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
