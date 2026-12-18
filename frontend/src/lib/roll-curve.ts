// Statistics for the Roll transition view's "Whole curve" panel (components/curve-lab-2/roll-curve-section.tsx), from
// backend/app/routers/curve_lab_2_roll_curve.py. Pure functions.
//
// Position p is the strategy starting in contract N+p−1: generic slot c(p) before the front N expires (day E) and
// c(p−1) after. Its contracts stay the same through the window, so nothing jumps at E. Series are indexed by offset
// from E: index i is offset i − window.
//
// Excess move over offsets a → b: the change minus the strategy's usual drift (its mean daily change over the 250 days
// before the window) times b − a. With monthly expiries no stretch of the cycle is free of a roll, so this asks whether
// the move bunches around E, not whether the strategy drifts at all.
//
// Every statistic counts one expiry as one observation, and its t-value treats each year as one sample (the mean of
// the year means over their standard error): rolls in the same year share a market, so counting them separately
// would overstate how sure we are.

import type { RollCurve, RollCurveEvent, RollSection } from "@/lib/curve-lab-2-api"
import { quantile, type Series } from "@/lib/roll-transition"

/** CL, Brent and CLBZZ all trade 1,000 bbl in 0.01 ticks: $10 a tick, $1,000 per 1.00. */
export const TICK = 0.01
export const TICK_USD = 10
export const ERA_SPLIT = 2018
/** A roll effect must beat this many ticks of round-trip cost. */
export const COST_TICKS = 1

export type RollUnit = "ticks" | "usd" | "z"
export type Tercile = "all" | "low" | "mid" | "high"
export type HeatMode = "cumulative" | "daily"

export interface RollFilter {
  /** Front spread c1 − c2 at the window's start, by its percentile over the 750 days before. */
  front: Tercile
  /** The strategy's own level for its slot, by its percentile over the 250 days before (per position). */
  level: Tercile
  /** The expiring contract's month letter, or all. */
  month: string
  era: "all" | "pre" | "post"
}

export const ALL_ROLLS: RollFilter = { front: "all", level: "all", month: "all", era: "all" }

const yearOf = (e: RollCurveEvent) => Number(e.expiry.slice(0, 4))

/** Thirds of a 0–100 percentile: low < 33.3, mid, high > 66.7. */
function inTercile(pct: number | null, t: Tercile): boolean {
  if (t === "all") return true
  if (pct === null) return false
  const k = pct < 100 / 3 ? "low" : pct <= 200 / 3 ? "mid" : "high"
  return k === t
}

/** The past rolls (never the live one) that pass the filter at position p, with the context the stats need. */
export function rollsFor(data: RollCurve, p: number, f: RollFilter): RollCurveEvent[] {
  return data.events.filter((e) => {
    const ctx = e.positions[p - 1]
    if (e.live || !ctx || ctx.base === null || !ctx.vol) return false
    if (f.month !== "all" && e.out[0] !== f.month) return false
    if (f.era !== "all" && (yearOf(e) < ERA_SPLIT) !== (f.era === "pre")) return false
    return inTercile(e.front_spread_pct, f.front) && inTercile(ctx.level_pct, f.level)
  })
}

export const liveRoll = (data: RollCurve) => data.events.find((e) => e.live) ?? null

const series = new WeakMap<RollCurveEvent, Map<number, Series>>()

/** The strategy at position p through the window; null where any leg with a weight has no price. */
export function strategyAt(e: RollCurveEvent, p: number, weights: number[]): Series {
  let byP = series.get(e)
  if (!byP) series.set(e, (byP = new Map()))
  const hit = byP.get(p)
  if (hit) return hit
  const n = e.dates.length
  const out: Series = Array.from({ length: n }, (_, i) => {
    let v = 0
    for (let k = 0; k < weights.length; k++) {
      if (!weights[k]) continue
      const x = e.px[p - 1 + k]?.[i]
      if (x === null || x === undefined) return null
      v += weights[k] * x
    }
    return Math.round(v * 1e6) / 1e6
  })
  byP.set(p, out)
  return out
}

/** A strategy's weights over adjacent 1-month spreads S(j) = c(j) − c(j+1): the running sums of its outright weights. */
export function spreadWeights(weights: number[]): number[] {
  const out: number[] = []
  let s = 0
  for (let k = 0; k < weights.length - 1; k++) out.push((s += weights[k]))
  return out
}

/** The 1-month spread j (0-based) inside position p's strategy. */
export function spreadAt(e: RollCurveEvent, p: number, j: number): Series {
  const a = e.px[p - 1 + j]
  const b = e.px[p + j]
  return e.dates.map((_, i) => {
    const x = a?.[i]
    const y = b?.[i]
    return x === null || x === undefined || y === null || y === undefined ? null : Math.round((x - y) * 1e6) / 1e6
  })
}

/** Excess move of one roll at position p from offset a to b, in the unit; null if a price is missing. */
export function excessMove(e: RollCurveEvent, p: number, weights: number[], window: number, a: number, b: number, unit: RollUnit): number | null {
  const ctx = e.positions[p - 1]
  if (!ctx || ctx.base === null || !ctx.vol) return null
  const v = strategyAt(e, p, weights)
  const x = v[a + window]
  const y = v[b + window]
  if (x === null || y === null || x === undefined || y === undefined) return null
  const move = y - x - ctx.base * (b - a)
  return toUnit(move, unit, ctx.vol, b - a)
}

/** A price move in the unit: ticks, dollars per lot, or z (over the roll's own daily vol scaled to the horizon). */
export function toUnit(move: number, unit: RollUnit, vol: number, days: number): number {
  if (unit === "ticks") return move / TICK
  if (unit === "usd") return (move / TICK) * TICK_USD
  return move / (vol * Math.sqrt(Math.max(1, Math.abs(days))))
}

export const unitLabel: Record<RollUnit, string> = { ticks: "ticks", usd: "$ per lot", z: "z (daily vol × √days)" }

export interface Stat {
  /** Mean over rolls. */
  mean: number
  median: number
  /** Mean of the year means over their standard error; null with fewer than three years. */
  t: number | null
  /** Share of rolls that moved the same way as the mean, 0–1. */
  hit: number
  n: number
  years: number
}

/** Mean, hit rate and a year-clustered t of one value per roll. */
export function stat(values: { v: number; year: number }[]): Stat | null {
  const n = values.length
  if (n === 0) return null
  const mean = values.reduce((s, x) => s + x.v, 0) / n
  const byYear = new Map<number, number[]>()
  for (const x of values) byYear.set(x.year, [...(byYear.get(x.year) ?? []), x.v])
  const ym = [...byYear.values()].map((vs) => vs.reduce((s, v) => s + v, 0) / vs.length)
  const k = ym.length
  let t: number | null = null
  if (k >= 3) {
    const m = ym.reduce((s, v) => s + v, 0) / k
    const sd = Math.sqrt(ym.reduce((s, v) => s + (v - m) ** 2, 0) / (k - 1))
    t = sd > 0 ? m / (sd / Math.sqrt(k)) : null
  }
  const same = values.filter((x) => (mean >= 0 ? x.v > 1e-9 : x.v < -1e-9)).length
  return { mean, median: quantile(values.map((x) => x.v), 0.5) ?? mean, t, hit: same / n, n, years: k }
}

function statOver(data: RollCurve, rolls: RollCurveEvent[], p: number, a: number, b: number, unit: RollUnit): Stat | null {
  const vals: { v: number; year: number }[] = []
  for (const e of rolls) {
    const v = excessMove(e, p, data.weights, data.window, a, b, unit)
    if (v !== null) vals.push({ v, year: yearOf(e) })
  }
  return stat(vals)
}

export interface Heat {
  positions: number[]
  offsets: number[]
  /** cells[row][col]: row = position, col = offset. */
  cells: (Stat | null)[][]
}

/**
 * Position × offset. Cumulative: the excess move from the window's start (E−window) to each offset. Daily: the excess
 * move into each offset from the day before, which shows when inside the window the move happens.
 */
export function heatmap(data: RollCurve, f: RollFilter, unit: RollUnit, mode: HeatMode): Heat {
  const W = data.window
  const offsets = Array.from({ length: 2 * W }, (_, i) => i - W + 1)
  const positions = Array.from({ length: data.depth }, (_, i) => i + 1)
  const cells = positions.map((p) => {
    const rolls = rollsFor(data, p, f)
    return offsets.map((t) => statOver(data, rolls, p, mode === "daily" ? t - 1 : -W, t, unit))
  })
  return { positions, offsets, cells }
}

/** Entry × exit for one position: the excess move from each entry offset to each later exit offset. */
export function entryExitGrid(data: RollCurve, p: number, f: RollFilter, unit: RollUnit): { offsets: number[]; cells: (Stat | null)[][] } {
  const W = data.window
  const offsets = Array.from({ length: 2 * W + 1 }, (_, i) => i - W)
  const rolls = rollsFor(data, p, f)
  const cells = offsets.map((a) => offsets.map((b) => (b > a ? statOver(data, rolls, p, a, b, unit) : null)))
  return { offsets, cells }
}

export interface VerdictRow {
  position: number
  section: RollSection
  stat: Stat
  /** Mean before and from ERA_SPLIT (same unit). */
  pre: number | null
  post: number | null
  /** Mean excess in ticks, for the cost test. */
  ticks: number
  /** The next position up or down the curve moved the same way in this section with |t| ≥ 1. */
  neighbour: boolean
  checks: { t: boolean; hit: boolean; eras: boolean; neighbour: boolean; cost: boolean }
  pass: boolean
}

export const VERDICT_RULE = `|t| ≥ 2 with years as samples, ≥ 65% of rolls the same way, the same sign before and from ${ERA_SPLIT}, a neighbouring position agreeing, and more than ${COST_TICKS} tick of excess move`

/** Every position × section, tested against VERDICT_RULE; passing rows first, then by |t|. */
export function verdict(data: RollCurve, sections: RollSection[], f: RollFilter, unit: RollUnit): VerdictRow[] {
  const W = data.window
  const secs = sections.filter((s) => s.from - 1 >= -W && s.to <= W)
  const grid = new Map<string, { stat: Stat; ticks: number; pre: number | null; post: number | null }>()
  for (let p = 1; p <= data.depth; p++) {
    const rolls = rollsFor(data, p, f)
    for (const s of secs) {
      const st = statOver(data, rolls, p, s.from - 1, s.to, unit)
      const tk = statOver(data, rolls, p, s.from - 1, s.to, "ticks")
      if (!st || !tk) continue
      const pre = statOver(data, rolls.filter((e) => yearOf(e) < ERA_SPLIT), p, s.from - 1, s.to, unit)
      const post = statOver(data, rolls.filter((e) => yearOf(e) >= ERA_SPLIT), p, s.from - 1, s.to, unit)
      grid.set(`${p}|${s.id}`, { stat: st, ticks: tk.mean, pre: pre?.mean ?? null, post: post?.mean ?? null })
    }
  }
  const rows: VerdictRow[] = []
  for (let p = 1; p <= data.depth; p++) {
    for (const s of secs) {
      const g = grid.get(`${p}|${s.id}`)
      if (!g) continue
      const sign = Math.sign(g.stat.mean)
      const near = [p - 1, p + 1].map((q) => grid.get(`${q}|${s.id}`)).filter((x) => x !== undefined)
      const neighbour = near.some((x) => Math.sign(x.stat.mean) === sign && x.stat.t !== null && Math.abs(x.stat.t) >= 1)
      const checks = {
        t: g.stat.t !== null && Math.abs(g.stat.t) >= 2,
        hit: g.stat.hit >= 0.65,
        eras: g.pre !== null && g.post !== null && Math.sign(g.pre) === sign && Math.sign(g.post) === sign,
        neighbour,
        cost: Math.abs(g.ticks) > COST_TICKS,
      }
      rows.push({ position: p, section: s, stat: g.stat, pre: g.pre, post: g.post, ticks: g.ticks, neighbour, checks, pass: Object.values(checks).every(Boolean) })
    }
  }
  return rows.sort((a, b) => Number(b.pass) - Number(a.pass) || Math.abs(b.stat.t ?? 0) - Math.abs(a.stat.t ?? 0))
}

export interface Path {
  median: Series
  lo: Series
  hi: Series
  /** Median usual drift carried from the window's start. */
  drift: Series
  /** Median roll-down: typical slot gap, and the gap on the window's first day. */
  rolldown: number | null
  rolldownStatic: number | null
  live: Series | null
}

const scale = (x: number, unit: RollUnit) => (unit === "usd" ? (x / TICK) * TICK_USD : x / TICK)

/** Change from the window's start at position p: median and 25–75% of past rolls, the drift line and the live roll. Ticks or dollars. */
export function typicalPath(data: RollCurve, p: number, f: RollFilter, unit: RollUnit): Path {
  const W = data.window
  const u: RollUnit = unit === "z" ? "ticks" : unit
  const rolls = rollsFor(data, p, f)
  const from = (v: Series) => v.map((x) => (x === null || v[0] === null ? null : scale(x - (v[0] as number), u)))
  const paths = rolls.map((e) => from(strategyAt(e, p, data.weights)))
  const at = (q: number) => paths[0] ? paths[0].map((_, i) => quantile(paths.map((s) => s[i]).filter((x): x is number => x !== null), q)) : []
  const med = (vs: (number | null | undefined)[]) => quantile(vs.filter((x): x is number => x !== null && x !== undefined), 0.5)
  const base = med(rolls.map((e) => e.positions[p - 1]?.base))
  const rd = med(rolls.map((e) => e.positions[p - 1]?.rolldown))
  const rds = med(rolls.map((e) => e.positions[p - 1]?.rolldown_static))
  const live = liveRoll(data)
  return {
    median: at(0.5),
    lo: at(0.25),
    hi: at(0.75),
    drift: Array.from({ length: 2 * W + 1 }, (_, i) => (base === null ? null : scale(base * i, u))),
    rolldown: rd === null ? null : scale(rd, u),
    rolldownStatic: rds === null ? null : scale(rds, u),
    live: live && live.positions[p - 1] ? from(strategyAt(live, p, data.weights)) : null,
  }
}

/** Each 1-month spread's share of position p's move from the window's start: median over rolls of u_j × ΔS_j. */
export function components(data: RollCurve, p: number, f: RollFilter, unit: RollUnit): { label: string; weight: number; values: Series }[] {
  const u: RollUnit = unit === "z" ? "ticks" : unit
  const rolls = rollsFor(data, p, f)
  return spreadWeights(data.weights)
    .map((w, j) => ({ w, j }))
    .filter(({ w }) => w !== 0)
    .map(({ w, j }) => {
      const paths = rolls.map((e) => {
        const s = spreadAt(e, p, j)
        return s.map((x) => (x === null || s[0] === null ? null : scale(w * (x - (s[0] as number)), u)))
      })
      const values = paths[0] ? paths[0].map((_, i) => quantile(paths.map((s) => s[i]).filter((x): x is number => x !== null), 0.5)) : []
      return { label: `${w > 0 ? "+" : "−"}${Math.abs(w) === 1 ? "" : Math.abs(w)}S(c${p + j}–c${p + j + 1})`, weight: w, values }
    })
}

/** Per offset, the share of the rolls whose day falls in the index roll; and the median offset of the other product's expiry. */
export function calendarMarks(data: RollCurve, p: number, f: RollFilter): { indexShare: number[]; otherExpiry: number | null } {
  const rolls = rollsFor(data, p, f)
  const n = 2 * data.window + 1
  const indexShare = Array.from({ length: n }, (_, i) => (rolls.length ? rolls.filter((e) => e.index_roll[i]).length / rolls.length : 0))
  const other = rolls.map((e) => e.other_expiry).filter((x): x is number => x !== null)
  return { indexShare, otherExpiry: quantile(other, 0.5) }
}
