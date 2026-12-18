// Resolves a strategy code + tenor to a weighted list of outright legs, e.g. a 1MF at X26 is
// X26 - 2xZ26 + F27. Every leg is an outright month (`outrightItem`), so any position nets down to
// outright lots per month without an instrument catalogue. Spreads, flies and double flies are built as
// differences of narrower structures, generalized to any N-month spacing.
import { addMonths } from "@/lib/tenor"

export interface Leg {
  item: string
  weight: number
}

const SPACINGS = [1, 2, 3, 6, 12] as const

/** OUT, then 1MS..12MS, 1MF..12MF, 1MDF..12MDF, then the 1:2 1-month double-fly. */
export const STRATEGY_CODES = [
  "OUT",
  ...SPACINGS.map((n) => `${n}MS`),
  ...SPACINGS.map((n) => `${n}MF`),
  ...SPACINGS.map((n) => `${n}MDF`),
  "1MDF12",
] as const

export type StrategyCode = (typeof STRATEGY_CODES)[number]

/** The leg id of one outright month: "Brent:X26". */
export function outrightItem(product: string, tenor: string): string {
  return `${product}:${tenor}`
}

/** The tenor an `outrightItem` id names, or null for any other leg id (e.g. one booked before legs were outright months). */
export function outrightTenor(item: string): string | null {
  const m = /:([FGHJKMNQUVXZ]\d{2})$/.exec(item)
  return m ? m[1]! : null
}

function negate(legs: Leg[]): Leg[] {
  return legs.map((l) => ({ item: l.item, weight: -l.weight }))
}

/** Sums weights per item across leg groups and drops anything that nets to zero (a leg two groups share, wing to wing). */
function mergeLegs(...groups: Leg[][]): Leg[] {
  const byItem = new Map<string, number>()
  for (const legs of groups) {
    for (const { item, weight } of legs) byItem.set(item, (byItem.get(item) ?? 0) + weight)
  }
  return [...byItem.entries()].filter(([, weight]) => Math.abs(weight) > 1e-9).map(([item, weight]) => ({ item, weight }))
}

/** N-month spread starting at `tenor`, front minus back: OUT(tenor) - OUT(tenor+N). */
function spreadLegs(product: string, tenor: string, n: number): Leg[] {
  return [
    { item: outrightItem(product, tenor), weight: 1 },
    { item: outrightItem(product, addMonths(tenor, n)), weight: -1 },
  ]
}

/** N-month fly at `tenor`: spread(tenor,N) - spread(tenor+N,N). */
function flyLegs(product: string, tenor: string, n: number): Leg[] {
  return mergeLegs(spreadLegs(product, tenor, n), negate(spreadLegs(product, addMonths(tenor, n), n)))
}

/** N-month double-fly at `tenor`: fly(tenor,N) - fly(tenor+N,N). */
function doubleFlyLegs(product: string, tenor: string, n: number): Leg[] {
  return mergeLegs(flyLegs(product, tenor, n), negate(flyLegs(product, addMonths(tenor, n), n)))
}

/** 1:2 1-month double-fly at `tenor`: fly(tenor,1) - 2xfly(tenor+1,1), e.g. Z26 1MF vs 2xF27 1MF. */
function doubleFly12Legs(product: string, tenor: string): Leg[] {
  const far = flyLegs(product, addMonths(tenor, 1), 1)
  return mergeLegs(flyLegs(product, tenor, 1), far.map((l) => ({ item: l.item, weight: -2 * l.weight })))
}

/** Resolves any `STRATEGY_CODES` entry at `tenor` to its outright legs; `null` for an unknown code or tenor. */
export function resolveStrategy(code: string, product: string, tenor: string): Leg[] | null {
  if (!/^[FGHJKMNQUVXZ]\d{2}$/.test(tenor)) return null
  if (code === "OUT") return [{ item: outrightItem(product, tenor), weight: 1 }]
  if (code === "1MDF12") return doubleFly12Legs(product, tenor)
  const m = /^(\d+)M(S|F|DF)$/.exec(code)
  if (!m) return null
  const n = Number(m[1])
  if (m[2] === "S") return spreadLegs(product, tenor, n)
  if (m[2] === "F") return flyLegs(product, tenor, n)
  return doubleFlyLegs(product, tenor, n)
}

/** "X26 1MF": the tenor first, then the strategy code. The 1:2 double-fly also spells out its two flies,
 * "Z26 1MDF12 (Z26/2xF27)", so it reads as what it is. */
export function strategyLabel(code: string, tenor: string): string {
  if (code === "1MDF12") return `${tenor} ${code} (${tenor}/2x${addMonths(tenor, 1)})`
  return `${tenor} ${code}`
}
