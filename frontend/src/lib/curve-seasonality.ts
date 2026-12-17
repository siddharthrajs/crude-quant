// Statistics for Curve Lab 2's Seasonality view. Every vintage (the same contract months, k years earlier) is laid
// on the same twelve calendar months ending with the first leg's expiry month, so a column is one calendar month at
// one fixed time to expiry. A cell is that month's price change: the last value in the month minus the last value
// before it. Pure functions.

import type { CurveSeasonality, SeasonalityVintage } from "@/lib/curve-lab-2-api"

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
const DAY = 86_400_000
/** A month's opening and closing values may be this many calendar days stale (holidays), no more. */
const MAX_STALE = 7
/** Trading days of daily changes behind a month's volatility, and the fewest that will do. */
const VOL_DAYS = 60
const MIN_VOL_DAYS = 20
const MONTH_DAYS = 21

const ms = (iso: string) => Date.parse(`${iso}T00:00:00Z`)
const monthOf = (iso: string) => Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7)) - 1
const monthStart = (key: number) => Date.UTC(Math.floor(key / 12), key % 12, 1)

/** The day itself for n = 0, else the nth weekday before it. */
function weekdaysBefore(t: number, n: number): number {
  for (let left = n; left > 0; ) {
    t -= DAY
    const w = new Date(t).getUTCDay()
    if (w !== 0 && w !== 6) left--
  }
  return t
}

export interface SeasonalityOptions {
  /** 0 = the twelve months ending with expiry, 1 = the twelve before those, ... */
  yearsBack: number
  /** Weekdays dropped before the first leg's expiry. */
  skipLast: number
}

export interface MonthColumn {
  label: string
  /** "expiry month", "3 months before the expiry month". */
  hint: string
}

export interface MonthCell {
  change: number
  /** The change over a month's volatility, from the 60 trading days before the month; null with too few. */
  scaled: number | null
  start: number
  end: number
  from: string
  to: string
  /** Furthest the price got above and below its opening value during the month. */
  up: number
  down: number
  /** False while the month is still running. */
  complete: boolean
}

export interface SeasonalityRow {
  year: number
  shift: number
  code: string
  cells: (MonthCell | null)[]
  /** The path through the window: x in months from the window's start. `base` is the last value before it. */
  path: { x: number[]; y: number[]; dates: string[]; base: number | null }
}

/** Where one typed strategy sat on the curve in each month: "c2-3". */
export interface GenericRow {
  code: string
  cells: { text: string; hint: string }[]
}

export interface SeasonalityTable {
  columns: MonthColumn[]
  /** One row per typed strategy, for the typed contracts (shift 0). */
  generic: GenericRow[]
  rows: SeasonalityRow[]
  /** Column the newest settlement falls in, for the typed contract; -1 outside the window. */
  current: number
}

function buildRow(v: SeasonalityVintage, first: number, latest: number, skipLast: number): SeasonalityRow {
  const cutoff = weekdaysBefore(ms(v.expiry), skipLast)
  const n = v.dates.findIndex((d) => ms(d) > cutoff)
  const dates = n < 0 ? v.dates : v.dates.slice(0, n)
  const values = n < 0 ? v.values : v.values.slice(0, n)
  const times = dates.map(ms)

  /** Index of the last value before `t`, if it is recent enough; else -1. */
  const before = (t: number) => {
    const next = times.findIndex((x) => x >= t)
    const i = (next < 0 ? times.length : next) - 1
    return i >= 0 && t - times[i] <= MAX_STALE * DAY ? i : -1
  }

  const cells = Array.from({ length: 12 }, (_, c): MonthCell | null => {
    const open = monthStart(first + c)
    const next = monthStart(first + c + 1)
    const from = before(open)
    if (from < 0) return null
    let to = from
    let up = 0
    let down = 0
    while (to + 1 < times.length && times[to + 1] < next) {
      to++
      up = Math.max(up, values[to] - values[from])
      down = Math.min(down, values[to] - values[from])
    }
    if (to === from) return null
    // The month is over once the market has settled its last weekday, or this contract's cutoff.
    const target = Math.min(weekdaysBefore(next, 1), cutoff)
    const complete = latest >= target
    if (complete && target - times[to] > MAX_STALE * DAY) return null // prices stop part-way through the month
    const moves: number[] = []
    for (let i = Math.max(1, from - VOL_DAYS + 1); i <= from; i++) moves.push(values[i] - values[i - 1])
    const vol = moves.length >= MIN_VOL_DAYS ? sd(moves) * Math.sqrt(MONTH_DAYS) : 0
    const change = values[to] - values[from]
    return { change, scaled: vol > 0 ? change / vol : null, start: values[from], end: values[to], from: dates[from], to: dates[to], up, down, complete }
  })

  const base = before(monthStart(first))
  const path: SeasonalityRow["path"] = { x: [], y: [], dates: [], base: base < 0 ? null : values[base] }
  dates.forEach((d, i) => {
    const c = monthOf(d) - first
    if (c < 0 || c > 11) return
    const open = monthStart(first + c)
    path.x.push(c + (times[i] - open) / (monthStart(first + c + 1) - open))
    path.y.push(values[i])
    path.dates.push(d)
  })
  return { year: v.year, shift: v.shift, code: v.code, cells, path }
}

/**
 * Each typed strategy's generic slots per month. c1 is the first contract expiring on or after the day, as in the
 * rest of Curve Lab 2. The front can expire mid-month, so a cell shows the slots held on most of the month's
 * weekdays (up to the strategy's expiry) and its hint gives the dates of every change.
 */
function genericRows(data: CurveSeasonality, first: number): GenericRow[] {
  const end = ms(data.expiry)
  return data.parts.map((part) => {
    const curve = (data.product_expiries[part.product] ?? []).map(ms)
    const legs = part.expiries.map((e) => (e ? ms(e) : null))
    const slots = (t: number) => {
      const s = legs.map((leg) => (leg === null ? 0 : curve.filter((e) => e >= t && e <= leg).length))
      return s.every((n) => n > 0) ? `c${s.join("-")}` : "–"
    }
    return {
      code: part.code,
      cells: Array.from({ length: 12 }, (_, c) => {
        const runs: { text: string; from: number; days: number }[] = []
        for (let t = monthStart(first + c); t < monthStart(first + c + 1) && t <= end; t += DAY) {
          const w = new Date(t).getUTCDay()
          if (w === 0 || w === 6) continue
          const text = slots(t)
          const last = runs[runs.length - 1]
          if (last?.text === text) last.days++
          else runs.push({ text, from: t, days: 1 })
        }
        if (!runs.length) return { text: "–", hint: "Expired" }
        const main = runs.reduce((a, b) => (b.days > a.days ? b : a))
        const hint = runs.map((r, i) => (i ? `${r.text} from ${new Date(r.from).toISOString().slice(0, 10)}` : r.text)).join(", then ")
        return { text: main.text, hint: runs.length > 1 ? hint : `${hint} all month` }
      }),
    }
  })
}

export function seasonalityTable(data: CurveSeasonality, { yearsBack, skipLast }: SeasonalityOptions): SeasonalityTable {
  const first = monthOf(data.expiry) - 11 - 12 * yearsBack
  const latest = data.latest ? ms(data.latest) : 0
  const now = data.latest ? monthOf(data.latest) - first : -1
  return {
    columns: Array.from({ length: 12 }, (_, c) => {
      const left = 11 - c + 12 * yearsBack
      return { label: MONTHS[(first + c) % 12], hint: left === 0 ? "expiry month" : `${left} month${left > 1 ? "s" : ""} before the expiry month` }
    }),
    generic: genericRows(data, first),
    rows: data.series.map((v) => buildRow(v, first - 12 * v.shift, latest, skipLast)).filter((r) => r.path.x.length > 0),
    current: now >= 0 && now < 12 ? now : -1,
  }
}

const mean = (v: readonly number[]) => v.reduce((a, b) => a + b, 0) / v.length

function sd(v: readonly number[]): number {
  if (v.length < 2) return 0
  const m = mean(v)
  return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / (v.length - 1))
}

function quantile(sorted: readonly number[], q: number): number {
  const pos = (sorted.length - 1) * q
  const lo = Math.floor(pos)
  return sorted[lo] + (sorted[Math.ceil(pos)] - sorted[lo]) * (pos - lo)
}

export interface MonthStats {
  n: number
  mean: number
  median: number
  /** Mean without the single best and worst year; null under five years. */
  trimmed: number | null
  sd: number
  /** Share of years up, 0-100. */
  up: number
  /** Mean over its standard error; null when it cannot be worked out. */
  t: number | null
  /** Passes every check in CONSISTENT_RULE. */
  consistent: boolean
}

export const CONSISTENT_RULE = "at least 8 years, 70% of them the same way, |t| of 2 or more, and the same sign without the best and worst year"

export function monthStats(values: readonly number[]): MonthStats | null {
  const n = values.length
  if (!n) return null
  const s = [...values].sort((a, b) => a - b)
  const m = mean(s)
  const spread = sd(s)
  const trimmed = n >= 5 ? mean(s.slice(1, -1)) : null
  const up = (100 * s.filter((v) => v > 1e-9).length) / n
  const down = (100 * s.filter((v) => v < -1e-9).length) / n
  const t = spread > 0 ? m / (spread / Math.sqrt(n)) : null
  const consistent = n >= 8 && (m > 0 ? up : down) >= 70 && t !== null && Math.abs(t) >= 2 && trimmed !== null && trimmed * m > 0
  return { n, mean: m, median: quantile(s, 0.5), trimmed, sd: spread, up, t, consistent }
}

/** Median and 25-75% of the paths at ten points a month, where at least five years (and half of them) have a price. */
export function pathBand(paths: readonly { x: number[]; y: number[] }[]): { x: number[]; median: number[]; lo: number[]; hi: number[] } {
  const out = { x: [] as number[], median: [] as number[], lo: [] as number[], hi: [] as number[] }
  const at = paths.map(() => -1)
  for (let g = 1; g <= 120; g++) {
    const x = g / 10
    const vals: number[] = []
    paths.forEach((p, k) => {
      while (at[k] + 1 < p.x.length && p.x[at[k] + 1] <= x) at[k]++
      if (at[k] >= 0 && x - p.x[at[k]] < MAX_STALE / 30) vals.push(p.y[at[k]])
    })
    if (vals.length < Math.max(5, paths.length / 2)) continue
    vals.sort((a, b) => a - b)
    out.x.push(x)
    out.median.push(quantile(vals, 0.5))
    out.lo.push(quantile(vals, 0.25))
    out.hi.push(quantile(vals, 0.75))
  }
  return out
}
