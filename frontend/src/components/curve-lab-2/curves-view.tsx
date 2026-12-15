import { useEffect, useMemo, useState } from "react"
import { Download } from "lucide-react"
import { Button } from "@/components/ui/button"
import { CurveChart, type CurvePoint } from "@/components/ui/curve-chart"
import { useAuth } from "@/hooks/use-auth"
import {
  type CurveLab2Curves,
  type CurveLab2Day,
  type CurveLab2Legs,
  type CurveLab2Mode,
  type CurveLab2Price,
  type CurveLab2Product,
  type CurveLab2Strategy,
  strategyText,
} from "@/lib/curve-lab-2-api"
import { CURVE_CONVENTION } from "@/lib/curve-series"
import { FullscreenPanel } from "./fullscreen-panel"
import { RelativeCharts, type RelBands, type RelSeries, type RelView } from "./relative-charts"
import { DayScrubber } from "./day-scrubber"
import { fieldClass, shiftDays, useCurves, useMeta, usePlayback } from "./shared"

// Curve Lab 2's Curves view: one strategy's forward curve on each settlement day of a date range, from settlements or closes (solid) with
// the session opens beside it (dashed grey), and one or two reference curves (any product and strategy) for the same
// day next to it. The whole range is fetched once per strategy; the slider (or Play) scrubs through its days locally. Point k
// applies the strategy from generic slot ck; GD / RD only changes how points are labelled.

const STORAGE_KEY = "crude-quant-curve-lab-2"
const DEFAULT_SPAN_DAYS = 90

/** auto: fit each day's curve. range: hold still over the range, ignoring the outer 2% each side (a front spread
 * into expiry can be several times the rest of the curve, which would flatten everything else). manual: typed bounds. */
type YScale = "auto" | "range" | "manual"
const Y_SCALES: { id: YScale; label: string; hint: string }[] = [
  { id: "auto", label: "Fit day", hint: "Re-fit the y-axis to each day's curve" },
  { id: "range", label: "Fit range", hint: "Hold the y-axis still across the range (2nd–98th percentile, so outliers are clipped)" },
  { id: "manual", label: "Manual", hint: "Type the y-axis min and max" },
]
const RANGE_PCT = 0.02

function percentile(sorted: number[], q: number): number {
  const i = (sorted.length - 1) * q
  const lo = Math.floor(i)
  return sorted[lo] + (sorted[Math.ceil(i)] - sorted[lo]) * (i - lo)
}

function padded(lo: number, hi: number): [number, number] {
  const pad = (hi - lo || 0.1) * 0.08
  return [lo - pad, hi + pad]
}

const round2 = (v: number) => String(Math.round(v * 100) / 100)

/** Jumbos: the quarterly contracts, Mar / Jun / Sep / Dec (H, M, U, Z). */
const JUMBO_MONTHS = new Set(["H", "M", "U", "Z"])

/** The points drawn on a day: all of them, or with Only Jumbos those whose front leg is a quarterly contract. */
function shownIndices(day: CurveLab2Day, jumbos: boolean): number[] {
  const all = day.settle.map((_, k) => k)
  return jumbos ? all.filter((k) => JUMBO_MONTHS.has(day.refs[k]?.[0] ?? "")) : all
}

/** A generic slot's name: c1, c2, … or, with Only Jumbos, the continuous jumbos J1, J2, … (the 1st, 2nd, … quarterly point that day). */
const slotName = (n: number, jumbos: boolean) => `${jumbos ? "J" : "c"}${n + 1}`

/** Picks are stored as "c3" in GD (a slot number) or a contract in RD; how one reads with the current toggle. */
const pickName = (ref: string, mode: CurveLab2Mode, jumbos: boolean) => (mode === "GD" ? slotName(Number(ref.slice(1)) - 1, jumbos) : ref)

/** The curve point a pick lands on that day, or -1. GD: the nth point (with Only Jumbos the nth jumbo, so it rolls jumbo to
 * jumbo); RD: that contract while it is on the curve (and, with Only Jumbos, a jumbo). */
function pickIndex(day: CurveLab2Day, ref: string, mode: CurveLab2Mode, jumbos: boolean): number {
  const ks = shownIndices(day, jumbos)
  if (mode === "GD") return ks[Number(ref.slice(1)) - 1] ?? -1
  const k = day.refs.indexOf(ref)
  return ks.includes(k) ? k : -1
}

const shownValues = (day: CurveLab2Day, jumbos: boolean) => shownIndices(day, jumbos).flatMap((k) => [day.settle[k], day.open[k] ?? null])

/** The y-range holding still across the whole range, 2nd–98th percentile. */
function rangeDomainOf(data: CurveLab2Curves | null, jumbos: boolean): [number, number] | undefined {
  if (!data) return undefined
  const values: number[] = []
  for (const d of data.days) for (const v of shownValues(d, jumbos)) if (v !== null) values.push(v)
  if (values.length === 0) return undefined
  values.sort((a, b) => a - b)
  return padded(percentile(values, RANGE_PCT), percentile(values, 1 - RANGE_PCT))
}

function dayDomainOf(day: CurveLab2Day | null, jumbos: boolean): [number, number] | undefined {
  const values = day ? shownValues(day, jumbos).filter((v): v is number => v !== null) : []
  return values.length ? padded(Math.min(...values), Math.max(...values)) : undefined
}

/** A day's settle and open curves. Axis: the mode's label on top, the other one under it (GD: c3 over G27, RD: G27 over c3). */
function curvePoints(day: CurveLab2Day | null, mode: CurveLab2Mode, jumbos: boolean): { settlePoints: CurvePoint[]; openPoints: CurvePoint[] } {
  if (!day) return { settlePoints: [], openPoints: [] }
  const ks = shownIndices(day, jumbos)
  const slot = (k: number) => slotName(ks.indexOf(k), jumbos)
  const label = (k: number) => (mode === "GD" ? slot(k) : day.refs[k])
  const sublabel = (k: number) => (mode === "GD" ? day.refs[k] : slot(k))
  return {
    settlePoints: ks.map<CurvePoint>((k) => ({ tenor: label(k), sublabel: sublabel(k), value: day.settle[k] })),
    openPoints: ks.filter((k) => k < day.open.length).map<CurvePoint>((k) => ({ tenor: label(k), value: day.open[k] })),
  }
}

const MAX_PICKS = 3

const FALLBACK_PRODUCTS: { root: CurveLab2Product; label: string }[] = [
  { root: "CL", label: "WTI" },
  { root: "CO", label: "Brent" },
  { root: "WTCLCO", label: "CLBZZ" },
]

const PRICES: { id: CurveLab2Price; label: string; hint: string }[] = [
  { id: "settle", label: "Settlement", hint: "Official settlement prices" },
  { id: "close", label: "Close", hint: "The session's last trade; a point is missing when any leg did not trade that day" },
]
const PRICE_LABEL: Record<CurveLab2Price, string> = { settle: "settlement", close: "close" }

const LEGS: { id: CurveLab2Legs; label: string; hint: string }[] = [
  { id: "outright", label: "OUT", hint: "Build the strategy synthetically from its outright legs (fly = c1 − 2·c2 + c3)" },
  {
    id: "spread",
    label: "Spread",
    hint: "Build the strategy synthetically from adjacent calendar spreads (fly = S1 − S2, DFly = S1 − 2·S2 + S3): closes and opens are the spreads' own trades; settlements equal the outright build. Outrights are always from outrights",
  },
]
/** "settlement", or with a synthetic build picked "close, from spreads" (an outright says "from outrights" either way). */
const curveTitle = (c: CurveLab2Curves, legs: CurveLab2Legs | "") =>
  legs ? `${PRICE_LABEL[c.price]}, from ${c.legs === "spread" ? "spreads" : "outrights"}` : PRICE_LABEL[c.price]

interface Pick {
  ref: string
  /** As typed. */
  coef: string
}

interface Persisted {
  product: CurveLab2Product
  strategy: CurveLab2Strategy
  /** The curve drawn beside it, for the same range and points. "" = the same product as the strategy. */
  refProduct: CurveLab2Product | ""
  refStrategy: CurveLab2Strategy
  /** An optional second reference beside the first. "" strategy = none. */
  ref2Product: CurveLab2Product | ""
  ref2Strategy: CurveLab2Strategy | ""
  mode: CurveLab2Mode
  /** The solid curve (and the relative charts): settlements or closes. */
  price: CurveLab2Price
  /** Built synthetically from outrights or from calendar spreads; "" = neither picked (plain settlement / close). */
  legs: CurveLab2Legs | ""
  /** "" = DEFAULT_SPAN_DAYS before the end. */
  start: string
  /** "" = the latest settlement day. */
  end: string
  depth: number
  yScale: YScale
  /** Manual y-axis bounds, as typed. */
  yMin: string
  yMax: string
  speedMs: number
  /** Picked strategies per label mode: GD picks a generic slot ("c3", rolls), RD a contract ("Z26", fixed). */
  picks: Record<CurveLab2Mode, Pick[]>
  relView: RelView
  /** Relative value chart: one line per calendar year. */
  relByYear: boolean
  /** Relative value bands: fixed over the range, or moving (rolling by date, seasonal by year). */
  relBands: RelBands
  /** Rolling band lookback, trading days. */
  relWindow: number
  /** Curve charts show only the quarterly (H, M, U, Z) points. */
  onlyJumbos: boolean
}

const DEFAULTS: Persisted = { product: "CL", strategy: "spread", refProduct: "", refStrategy: "outright", ref2Product: "", ref2Strategy: "", mode: "GD", price: "settle", legs: "", start: "", end: "", depth: 20, yScale: "range", yMin: "", yMax: "", speedMs: 200, picks: { GD: [], RD: [] }, relView: "level", relByYear: false, relBands: "range", relWindow: 60, onlyJumbos: false }

function loadPersisted(): Persisted {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    return raw ? { ...DEFAULTS, ...(JSON.parse(raw) as Partial<Persisted>) } : DEFAULTS
  } catch {
    return DEFAULTS
  }
}

// Zero weights are the months between a 3- or 6-month structure's legs: not legs, so left out.
const legsText = (refs: string[], weights: number[]) =>
  refs
    .map((c, i) => ({ c, w: weights[i] ?? 0 }))
    .filter((l) => l.w !== 0)
    .map(({ c, w }, i) => `${i === 0 ? (w < 0 ? "−" : "") : w < 0 ? " − " : " + "}${Math.abs(w) === 1 ? "" : Math.abs(w)}${c}`)
    .join("")

/** The loaded range as a wide CSV: one row per day, one column per point as the chart labels it. GD: generic slots
 * (c1, c2, … or J1, J2, …), each followed by a "<slot> contract" column with that day's contract months ("Z26-F27");
 * RD: each strategy by its contract months, in delivery order, blank on days it is off the curve. */
function curvesCsv(data: CurveLab2Curves, mode: CurveLab2Mode, jumbos: boolean): string {
  const legName = (d: CurveLab2Day, k: number) =>
    d.refs
      .slice(k, k + data.weights.length)
      .filter((_, i) => (data.weights[i] ?? 0) !== 0)
      .join("-")
  const columns: string[] = []
  const rows = data.days.map((d) => {
    const row = new Map<string, { value: number | null; contract: string }>()
    shownIndices(d, jumbos).forEach((k, n) => {
      const contract = legName(d, k)
      const col = mode === "GD" ? slotName(n, jumbos) : contract
      if (!columns.includes(col)) columns.push(col)
      row.set(col, { value: d.settle[k], contract })
    })
    return { date: d.date, row }
  })
  if (mode === "GD") columns.sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
  const value = (v: number | null | undefined) => (v === null || v === undefined ? "" : String(v))
  const header = mode === "GD" ? columns.flatMap((c) => [c, `${c} contract`]) : columns
  const line = (row: Map<string, { value: number | null; contract: string }>) =>
    columns.flatMap((c) => {
      const p = row.get(c)
      return mode === "GD" ? [value(p?.value), p?.contract ?? ""] : [value(p?.value)]
    })
  return [["date", ...header].join(","), ...rows.map(({ date, row }) => [date, ...line(row)].join(","))].join("\n") + "\n"
}

function downloadCsv(filename: string, csv: string) {
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }))
  const a = document.createElement("a")
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

export function CurvesView() {
  const { token } = useAuth()
  const [state, setState] = useState<Persisted>(loadPersisted)
  const { meta, error: metaError } = useMeta(token)
  const patch = (p: Partial<Persisted>) => setState((s) => ({ ...s, ...p }))

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
    } catch {
      /* storage unavailable: the tab still works, it just forgets */
    }
  }, [state])

  const products = meta?.products ?? FALLBACK_PRODUCTS
  const range = meta?.products.find((p) => p.root === state.product)
  const maxDepth = meta?.max_depth ?? 24
  const end = state.end || range?.last || ""
  const start = state.start || (end ? shiftDays(end, -DEFAULT_SPAN_DAYS) : "")

  // One request per range/strategy; the slider only moves through what came back.
  const ready = Boolean(start && end)
  const main = useCurves(token, ready ? { product: state.product, strategy: state.strategy, start, end, depth: state.depth, price: state.price, legs: state.legs || undefined } : null)
  const refProduct = state.refProduct || state.product
  const ref = useCurves(token, ready ? { product: refProduct, strategy: state.refStrategy, start, end, depth: state.depth, price: state.price, legs: state.legs || undefined } : null)
  const ref2Strategy = state.ref2Strategy
  const ref2 = useCurves(
    token,
    ready && ref2Strategy ? { product: state.ref2Product || state.product, strategy: ref2Strategy, start, end, depth: state.depth, price: state.price, legs: state.legs || undefined } : null,
  )
  const data = main.data
  const error = metaError ?? main.error
  const loading = main.loading || ref.loading || (Boolean(ref2Strategy) && ref2.loading)

  const count = data?.days.length ?? 0
  const playback = usePlayback(count, state.speedMs)
  const { index } = playback
  const dates = useMemo(() => (data ? data.days.map((d) => d.date) : []), [data])

  // A newly loaded range starts on its last day, paused.
  const [shown, setShown] = useState(data)
  if (data !== shown) {
    setShown(data)
    playback.pick(count - 1)
  }

  const day = data?.days[index] ?? null
  const nLegs = data?.weights.length ?? 1
  // The reference's curve on the slider's day (another product may not have settled that day).
  const refByDate = useMemo(() => new Map((ref.data?.days ?? []).map((d) => [d.date, d])), [ref.data])
  const refDay = day ? (refByDate.get(day.date) ?? null) : null
  const ref2ByDate = useMemo(() => new Map((ref2.data?.days ?? []).map((d) => [d.date, d])), [ref2.data])
  const ref2Day = day && ref2Strategy ? (ref2ByDate.get(day.date) ?? null) : null

  const jumbos = state.onlyJumbos
  const rangeDomain = useMemo(() => rangeDomainOf(data, jumbos), [data, jumbos])
  const refRangeDomain = useMemo(() => rangeDomainOf(ref.data, jumbos), [ref.data, jumbos])
  const ref2RangeDomain = useMemo(() => rangeDomainOf(ref2.data, jumbos), [ref2.data, jumbos])
  const dayDomain = () => dayDomainOf(day, jumbos)

  const yMin = Number(state.yMin)
  const yMax = Number(state.yMax)
  const manualValid = state.yMin.trim() !== "" && state.yMax.trim() !== "" && Number.isFinite(yMin) && Number.isFinite(yMax) && yMin < yMax
  const manualDomain = useMemo<[number, number] | undefined>(() => (manualValid ? [yMin, yMax] : undefined), [manualValid, yMin, yMax])
  const yDomain = state.yScale === "range" ? rangeDomain : state.yScale === "manual" ? manualDomain : undefined
  // The reference is on its own scale (an outright is ~100x a spread), so typed bounds don't apply to it: Manual holds it on its range.
  const refYDomain = state.yScale === "auto" ? undefined : refRangeDomain
  const ref2YDomain = state.yScale === "auto" ? undefined : ref2RangeDomain

  // Switching to Manual starts from whatever the chart shows now, so the bounds are a sensible place to edit from.
  const setYScale = (yScale: YScale) => {
    if (yScale === "manual" && !manualValid) {
      const from = (state.yScale === "range" ? rangeDomain : dayDomain()) ?? rangeDomain
      if (from) return patch({ yScale, yMin: round2(from[0]), yMax: round2(from[1]) })
    }
    patch({ yScale })
  }
  const setManual = (d: [number, number] | undefined) => {
    if (d) patch({ yScale: "manual", yMin: round2(d[0]), yMax: round2(d[1]) })
  }
  // Zoom the manual bounds about their middle: factor < 1 zooms in.
  const zoom = (factor: number) => {
    if (!manualValid) return
    const mid = (yMin + yMax) / 2
    const half = ((yMax - yMin) / 2) * factor
    setManual([mid - half, mid + half])
  }

  const { settlePoints, openPoints } = useMemo(() => curvePoints(day, state.mode, jumbos), [day, state.mode, jumbos])
  const refPoints = useMemo(() => curvePoints(refDay, state.mode, jumbos), [refDay, state.mode, jumbos])
  const ref2Points = useMemo(() => curvePoints(ref2Day, state.mode, jumbos), [ref2Day, state.mode, jumbos])

  // Contracts that can be picked: GD the generic slots on the curve; RD every contract that is a point's front leg
  // on some day of the range, in delivery order.
  const options = useMemo(() => {
    if (!data) return []
    if (state.mode === "GD") return Array.from({ length: Math.max(0, ...data.days.map((d) => shownIndices(d, jumbos).length)) }, (_, k) => `c${k + 1}`)
    const seen = new Set<string>()
    for (const d of data.days) for (const k of shownIndices(d, jumbos)) seen.add(d.refs[k])
    return [...seen]
  }, [data, state.mode, jumbos])
  const name = (ref: string) => pickName(ref, state.mode, jumbos)

  const picks = state.picks[state.mode]
  const setPicks = (next: Pick[]) => patch({ picks: { ...state.picks, [state.mode]: next } })
  const setPick = (i: number, p: Partial<Pick>) => setPicks(picks.map((q, j) => (j === i ? { ...q, ...p } : q)))
  const removePick = (i: number) => setPicks(picks.filter((_, j) => j !== i))
  const addPick = () => {
    if (picks.length >= MAX_PICKS) return
    // The next contract after the last pick (or the front); the first pick long, the rest short by default.
    const free = (o: string) => !picks.some((p) => p.ref === o)
    const after = picks.length ? options.indexOf(picks[picks.length - 1].ref) + 1 : 0
    const ref = options.slice(after).find(free) ?? options.find(free)
    if (ref) setPicks([...picks, { ref, coef: picks.length ? "-1" : "1" }])
  }
  const pickLegs = (ref: string) => {
    if (!day || !data) return ref
    const k = pickIndex(day, ref, state.mode, jumbos)
    return k >= 0 ? `${day.date}: ${legsText(day.refs.slice(k, k + nLegs), data.weights)}` : `${name(ref)}: not on the curve on ${day.date}`
  }

  // A pick's strategy on every day: GD the slot's value (rolling), RD that contract's value while it is on the curve.
  const relative = useMemo(() => {
    if (!data || picks.length === 0) return null
    const valueOf = (ref: string) =>
      data.days.map((d) => {
        const k = pickIndex(d, ref, state.mode, jumbos)
        return k >= 0 ? d.settle[k] : null
      })
    const series = picks.map((p) => valueOf(p.ref))
    const coefs = picks.map((p) => (p.coef.trim() === "" ? NaN : Number(p.coef)))
    const comboMissing = coefs.some((c) => !Number.isFinite(c))
    const term = (c: number, ref: string, i: number) => `${i === 0 ? (c < 0 ? "−" : "") : c < 0 ? " − " : " + "}${Math.abs(c) === 1 ? "" : `${Math.abs(c)}×`}${ref}`
    const combo: RelSeries | null = comboMissing
      ? null
      : {
          key: "combo",
          label: picks.map((p, i) => term(coefs[i], pickName(p.ref, state.mode, jumbos), i)).join(""),
          color: 4,
          values: data.days.map((_, t) => {
            let sum = 0
            for (let i = 0; i < picks.length; i++) {
              const v = series[i][t]
              if (v === null) return null
              sum += coefs[i] * v
            }
            return Math.round(sum * 1e6) / 1e6
          }),
        }
    const components: RelSeries[] = picks.map((p, i) => ({ key: `p${i}`, label: `${pickName(p.ref, state.mode, jumbos)} ${data.strategy_label}`, color: i + 1, values: series[i] }))
    return { dates: data.days.map((d) => d.date), combo, components, comboMissing }
  }, [data, picks, state.mode, jumbos])

  // Where today's curve has each pick, to ring it in red; on the reference, the point starting from the same slot / contract.
  const highlight = useMemo(() => {
    // Indices into the points as drawn: with Only Jumbos a pick off the quarterly months is not on the chart.
    const at = (d: CurveLab2Day | null) => {
      if (!d) return []
      const ks = shownIndices(d, jumbos)
      return picks.map((p) => ks.indexOf(pickIndex(d, p.ref, state.mode, jumbos))).filter((i) => i >= 0)
    }
    return { main: at(day), ref: at(refDay), ref2: at(ref2Day) }
  }, [day, refDay, ref2Day, picks, state.mode, jumbos])

  // The day slider, also shown inside a full-screen chart (right padding clears its exit button).
  const sliderBar = (className = "") =>
    data && day ? <DayScrubber dates={dates} playback={playback} speedMs={state.speedMs} onSpeed={(speedMs) => patch({ speedMs })} className={className} /> : null

  const referencePanel = (
    name: string,
    r: ReturnType<typeof useCurves>,
    rDay: CurveLab2Day | null,
    points: ReturnType<typeof curvePoints>,
    yDom: [number, number] | undefined,
    marks: number[],
  ) => (
    <FullscreenPanel controls={sliderBar("pr-9")} className="min-w-0">
      {(full) =>
        r.error ? (
          <div className="p-3 text-sm text-destructive">
            {name}: {r.error}
          </div>
        ) : r.data && rDay ? (
          <CurveChart
            points={points.settlePoints}
            settlePoints={points.openPoints}
            settleLabel="Open"
            yDomain={yDom}
            highlight={marks}
            convention={CURVE_CONVENTION}
            label={`${name}: ${r.data.product_label} ${r.data.strategy_label} · ${rDay.date} — ${curveTitle(r.data, state.legs)}`}
            height={full ? undefined : 360}
            className={`[&_[data-chart-header]]:pr-8 ${full ? "min-h-0 flex-1" : ""}`}
          />
        ) : (
          <div className="p-3 text-sm text-muted-foreground">{r.loading ? `Loading ${name.toLowerCase()}…` : `No ${name.toLowerCase()} curve on ${day?.date ?? ""}`}</div>
        )
      }
    </FullscreenPanel>
  )

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 overflow-y-auto p-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
        <label className="flex items-center gap-1.5">
          <span className="font-semibold">Product</span>
          <select className={fieldClass} value={state.product} onChange={(e) => patch({ product: e.target.value as CurveLab2Product })}>
            {products.map((p) => (
              <option key={p.root} value={p.root}>
                {p.label}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1.5">
          <span className="font-semibold">Strategy</span>
          <select className={fieldClass} value={state.strategy} onChange={(e) => patch({ strategy: e.target.value as CurveLab2Strategy })}>
            {(meta?.strategies ?? []).map((s) => (
              <option key={s.id} value={s.id}>
                {strategyText(s)}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1.5" title="Drawn beside the strategy: same day, range and points">
          <span className="font-semibold">Reference</span>
          <select className={fieldClass} value={state.refProduct} onChange={(e) => patch({ refProduct: e.target.value as CurveLab2Product | "" })} aria-label="Reference product">
            <option value="">Same product</option>
            {products.map((p) => (
              <option key={p.root} value={p.root}>
                {p.label}
              </option>
            ))}
          </select>
          <select className={fieldClass} value={state.refStrategy} onChange={(e) => patch({ refStrategy: e.target.value as CurveLab2Strategy })}>
            {(meta?.strategies ?? []).map((s) => (
              <option key={s.id} value={s.id}>
                {strategyText(s)}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1.5" title="An optional second reference, drawn beside the first">
          <span className="font-semibold">Reference 2</span>
          <select
            className={fieldClass}
            value={state.ref2Product}
            disabled={!ref2Strategy}
            onChange={(e) => patch({ ref2Product: e.target.value as CurveLab2Product | "" })}
            aria-label="Second reference product"
          >
            <option value="">Same product</option>
            {products.map((p) => (
              <option key={p.root} value={p.root}>
                {p.label}
              </option>
            ))}
          </select>
          <select className={fieldClass} value={state.ref2Strategy} onChange={(e) => patch({ ref2Strategy: e.target.value as CurveLab2Strategy | "" })} aria-label="Second reference strategy">
            <option value="">None</option>
            {(meta?.strategies ?? []).map((s) => (
              <option key={s.id} value={s.id}>
                {strategyText(s)}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1.5">
          <span className="font-semibold">From</span>
          <input className={fieldClass} type="date" min={range?.first ?? undefined} max={end || undefined} value={start} onChange={(e) => patch({ start: e.target.value })} />
        </label>
        <label className="flex items-center gap-1.5">
          <span className="font-semibold">To</span>
          <input className={fieldClass} type="date" min={start || undefined} max={range?.last ?? undefined} value={end} onChange={(e) => patch({ end: e.target.value })} />
          <button
            type="button"
            className="text-muted-foreground underline-offset-2 hover:underline disabled:opacity-50"
            disabled={!state.start && !state.end}
            onClick={() => patch({ start: "", end: "" })}
            title={`Last ${DEFAULT_SPAN_DAYS} days to the latest settlement`}
          >
            reset
          </button>
        </label>
        <Button
          size="xs"
          variant="outline"
          disabled={!data || main.loading}
          onClick={() => {
            if (!data || data.days.length === 0) return
            const file = `curve-lab-2_${data.product}_${data.strategy}_${state.price}${state.legs ? `-${data.legs}` : ""}_${state.mode}${jumbos ? "-jumbos" : ""}_${data.days[0].date}_${data.days[data.days.length - 1].date}.csv`
            downloadCsv(file, curvesCsv(data, state.mode, jumbos))
          }}
          title={`Download the strategy's ${PRICE_LABEL[state.price]}s for every day of the range as CSV (columns follow the GD / RD labels and Only Jumbos)`}
        >
          <Download className="size-3" />
          CSV
        </Button>
        <div className="flex items-center gap-1.5" role="radiogroup" aria-label="Labels">
          <span className="font-semibold">Labels</span>
          {(["GD", "RD"] as const).map((m) => (
            <label key={m} className="flex items-center gap-1" title={m === "GD" ? "Generic slots: c1, c2, …" : "Front contract: Z26, F27, …"}>
              <input type="radio" name="curve-lab-2-mode" checked={state.mode === m} onChange={() => patch({ mode: m })} />
              {m}
            </label>
          ))}
        </div>
        <div className="flex items-center gap-1.5">
          <span className="font-semibold">Price</span>
          <div className="flex overflow-hidden rounded-md border border-input" role="radiogroup" aria-label="Price">
            {PRICES.map((p) => (
              <button
                key={p.id}
                type="button"
                role="radio"
                aria-checked={state.price === p.id}
                title={p.hint}
                onClick={() => patch({ price: p.id })}
                className={`h-7 px-2.5 text-xs ${state.price === p.id ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted"}`}
              >
                {p.label}
              </button>
            ))}
          </div>
          <span className="text-muted-foreground">from</span>
          <div className="flex overflow-hidden rounded-md border border-input" role="group" aria-label="Built from">
            {LEGS.map((l) => (
              <button
                key={l.id}
                type="button"
                aria-pressed={state.legs === l.id}
                title={`${l.hint}. Click again to turn it off`}
                onClick={() => patch({ legs: state.legs === l.id ? "" : l.id })}
                className={`h-7 px-2.5 text-xs ${state.legs === l.id ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted"}`}
              >
                {l.label}
              </button>
            ))}
          </div>
        </div>
        <label className="flex items-center gap-1.5">
          <span className="font-semibold">Points</span>
          <input
            className={`${fieldClass} w-14`}
            type="number"
            min={1}
            max={maxDepth}
            value={state.depth}
            onChange={(e) => patch({ depth: Math.min(maxDepth, Math.max(1, Number(e.target.value) || 1)) })}
          />
        </label>
        <label className="flex items-center gap-1.5" title="Curve charts show only the Mar / Jun / Sep / Dec contracts (H, M, U, Z); generic picks become continuous jumbos (J1 = the front jumbo each day)">
          <input type="checkbox" checked={state.onlyJumbos} onChange={(e) => patch({ onlyJumbos: e.target.checked })} />
          <span className="font-semibold">Only Jumbos</span>
        </label>
        <div className="flex items-center gap-1.5" role="radiogroup" aria-label="Y-axis">
          <span className="font-semibold">Y-axis</span>
          {Y_SCALES.map((y) => (
            <label key={y.id} className="flex items-center gap-1" title={y.hint}>
              <input type="radio" name="curve-lab-2-yscale" checked={state.yScale === y.id} onChange={() => setYScale(y.id)} />
              {y.label}
            </label>
          ))}
        </div>
        {state.yScale === "manual" && (
          <div className="flex items-center gap-1.5">
            <input
              className={`${fieldClass} w-16 ${manualValid ? "" : "border-destructive"}`}
              inputMode="decimal"
              aria-label="Y-axis min"
              placeholder="min"
              value={state.yMin}
              onChange={(e) => patch({ yMin: e.target.value })}
            />
            →
            <input
              className={`${fieldClass} w-16 ${manualValid ? "" : "border-destructive"}`}
              inputMode="decimal"
              aria-label="Y-axis max"
              placeholder="max"
              value={state.yMax}
              onChange={(e) => patch({ yMax: e.target.value })}
            />
            <Button size="xs" variant="outline" onClick={() => zoom(0.5)} disabled={!manualValid} title="Zoom in (halve the span)">
              +
            </Button>
            <Button size="xs" variant="outline" onClick={() => zoom(2)} disabled={!manualValid} title="Zoom out (double the span)">
              −
            </Button>
            <Button size="xs" variant="outline" onClick={() => setManual(dayDomain())} disabled={!day} title="Fit the bounds to the day on the slider">
              Fit this day
            </Button>
            <Button size="xs" variant="outline" onClick={() => setManual(rangeDomain)} disabled={!rangeDomain} title="Fit the bounds to the range (2nd–98th percentile)">
              Fit range
            </Button>
          </div>
        )}
        {loading && <span className="text-muted-foreground">Loading…</span>}
      </div>

      {error ? (
        <div className="p-3 text-sm text-destructive">{error}</div>
      ) : data && day ? (
        <>
          {/* Stays in view while the page scrolls. */}
          <div className="sticky top-0 z-40 -mx-2 -mt-2 bg-background px-2 pt-2 pb-1">{sliderBar()}</div>

          {/* The strategy and its reference, half the width each. */}
          <div className="grid grid-cols-2 gap-2">
            <FullscreenPanel controls={sliderBar("pr-9")} className="min-w-0">
              {(full) => (
                <CurveChart
                  points={settlePoints}
                  settlePoints={openPoints}
                  settleLabel="Open"
                  yDomain={yDomain}
                  highlight={highlight.main}
                  convention={CURVE_CONVENTION}
                  label={`${data.product_label} ${data.strategy_label} · ${day.date} — ${curveTitle(data, state.legs)}`}
                  height={full ? undefined : 360}
                  className={`[&_[data-chart-header]]:pr-8 ${full ? "min-h-0 flex-1" : ""}`}
                />
              )}
            </FullscreenPanel>

            {/* The references share the other half: the whole of it for one, a quarter each for two. */}
            <div className={`grid min-w-0 gap-2 ${ref2Strategy ? "grid-cols-2" : "grid-cols-1"}`}>
              {referencePanel("Reference", ref, refDay, refPoints, refYDomain, highlight.ref)}
              {ref2Strategy && referencePanel("Reference 2", ref2, ref2Day, ref2Points, ref2YDomain, highlight.ref2)}
            </div>
          </div>

          <section className="flex flex-wrap items-center gap-2 rounded-md border border-border px-2 py-1.5 text-xs">
            <span className="font-semibold">Contracts</span>
            {picks.length === 0 && <span className="text-muted-foreground">None picked — add up to {MAX_PICKS} {data.strategy_label.toLowerCase()}s to track their relative value.</span>}
            {picks.map((p, i) => (
              <span key={i} className="flex items-center gap-1 rounded-md border border-border py-0.5 pr-0.5 pl-1.5">
                <i className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: `var(--chart-${i + 1})` }} />
                <input
                  className={`${fieldClass} w-14 ${Number.isFinite(Number(p.coef)) && p.coef.trim() !== "" ? "" : "border-destructive"}`}
                  inputMode="decimal"
                  aria-label={`Coefficient ${i + 1}`}
                  title="Coefficient"
                  value={p.coef}
                  onChange={(e) => setPick(i, { coef: e.target.value })}
                />
                ×
                <select className={fieldClass} value={p.ref} onChange={(e) => setPick(i, { ref: e.target.value })} aria-label={`Contract ${i + 1}`} title={pickLegs(p.ref)}>
                  {(options.includes(p.ref) ? options : [p.ref, ...options]).map((o) => (
                    <option key={o} value={o}>
                      {name(o)}
                    </option>
                  ))}
                </select>
                <Button size="xs" variant="ghost" onClick={() => removePick(i)} aria-label={`Remove ${name(p.ref)}`}>
                  ×
                </Button>
              </span>
            ))}
            <Button size="xs" variant="outline" onClick={addPick} disabled={picks.length >= MAX_PICKS || options.length === 0}>
              + Add
            </Button>
            {picks.length > 0 && (
              <div className="ml-auto flex items-center gap-1.5" role="radiogroup" aria-label="Chart values">
                {(["level", "change"] as const).map((v) => (
                  <label key={v} className="flex items-center gap-1" title={v === "level" ? "Prices as they are" : "Each line relative to its first day in the range"}>
                    <input type="radio" name="curve-lab-2-relview" checked={state.relView === v} onChange={() => patch({ relView: v })} />
                    {v === "level" ? "Level" : "Change from start"}
                  </label>
                ))}
              </div>
            )}
          </section>

          {relative && (
            <>
              {relative.comboMissing && <p className="text-xs text-destructive">Every coefficient needs a number for the relative value to be plotted.</p>}
              <RelativeCharts
                dates={relative.dates}
                combo={relative.combo}
                components={relative.components}
                view={state.relView}
                current={day.date}
                controls={sliderBar("pr-9")}
                byYear={state.relByYear}
                onByYear={(on) => patch({ relByYear: on })}
                bands={state.relBands}
                onBands={(b) => patch({ relBands: b })}
                window={state.relWindow}
                onWindow={(w) => patch({ relWindow: w })}
                onPick={playback.pick}
              />
            </>
          )}
        </>
      ) : (
        <div className="p-3 text-sm text-muted-foreground">Loading curves…</div>
      )}
    </div>
  )
}
