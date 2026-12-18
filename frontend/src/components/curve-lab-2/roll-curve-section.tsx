import { useCallback, useEffect, useMemo, useState } from "react"
import type { Data, Layout, Shape } from "plotly.js"
import type { Theme } from "@/components/strategy-lab/plot"
import { useAuth } from "@/hooks/use-auth"
import { getRollCurve, type CurveLab2Price, type CurveLab2Product, type CurveLab2Strategy, type RollCurve, type RollSection } from "@/lib/curve-lab-2-api"
import {
  ALL_ROLLS,
  ERA_SPLIT,
  VERDICT_RULE,
  calendarMarks,
  components,
  entryExitGrid,
  heatmap,
  liveRoll,
  rollsFor,
  typicalPath,
  unitLabel,
  verdict,
  type HeatMode,
  type RollFilter,
  type RollUnit,
  type Stat,
  type Tercile,
  type VerdictRow,
} from "@/lib/roll-curve"
import { offsetLabel } from "@/lib/roll-transition"
import { line, offsetLayout, offsets, type Built } from "./roll-chart-layout"
import { ChartPanel } from "./roll-charts"
import { fieldClass } from "./shared"

// The Roll transition view's "Whole curve" panel: the strategy at every position c1 … c12 through each front expiry,
// as a move in excess of its usual drift (lib/roll-curve.ts; backend app/routers/curve_lab_2_roll_curve.py).
//   Verdict       position × section pairs that pass every test in VERDICT_RULE, or the closest ones
//   Heatmap       position × offset; cells with |t| < 2 are faded, so a real roll effect shows as a solid band
//   Entry × exit  for the chosen position: an effect worth trading covers an area, not one cell
//   Typical path  change from E−21 with its 25–75% band, the usual drift, the roll-down levels and the live roll
//   Components    which 1-month spreads inside the strategy did the moving
// Filters: front-spread and level thirds (percentiles at the window's start), the expiring month, before / from 2018.

const STORAGE_KEY = "crude-quant-curve-lab-2-roll-curve"
const MONTH_CODES = "FGHJKMNQUVXZ"
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

interface Persisted {
  position: number
  unit: RollUnit
  mode: HeatMode
  price: CurveLab2Price
  filter: RollFilter
}

const DEFAULTS: Persisted = { position: 4, unit: "ticks", mode: "cumulative", price: "settle", filter: ALL_ROLLS }

function loadPersisted(): Persisted {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULTS
    const p = JSON.parse(raw) as Partial<Persisted>
    return { ...DEFAULTS, ...p, filter: { ...ALL_ROLLS, ...(p.filter ?? {}) } }
  } catch {
    return DEFAULTS
  }
}

function useRollCurve(token: string | null, product: CurveLab2Product, strategy: CurveLab2Strategy, price: CurveLab2Price) {
  const key = `${product}|${strategy}|${price}`
  const [res, setRes] = useState<{ key: string; data: RollCurve | null; error: string | null }>({ key: "", data: null, error: null })
  useEffect(() => {
    if (!token) return
    const ctl = new AbortController()
    getRollCurve(token, { product, strategy, price }, ctl.signal)
      .then((data) => setRes({ key, data, error: null }))
      .catch((e: unknown) => {
        if (!ctl.signal.aborted) setRes({ key, data: null, error: e instanceof Error ? e.message : "Request failed" })
      })
    return () => ctl.abort()
  }, [token, product, strategy, price, key])
  return { data: res.key === key ? res.data : null, error: res.key === key ? res.error : null, loading: res.key !== key }
}

const fmt = (v: number | null | undefined, dp = 1) => (v === null || v === undefined ? "–" : `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(dp)}`)
const dpOf = (u: RollUnit) => (u === "z" ? 2 : u === "usd" ? 0 : 1)
const slotText = (p: number) => (p === 1 ? "c1 (expiring)" : `c${p}→c${p - 1}`)

function Seg<T extends string>({ label, value, options, onChange, title }: { label: string; value: T; options: { id: T; label: string; title?: string }[]; onChange: (v: T) => void; title?: string }) {
  return (
    <div className="flex items-center gap-1.5" title={title}>
      <span className="font-semibold">{label}</span>
      <div className="flex overflow-hidden rounded-md border border-input" role="radiogroup" aria-label={label}>
        {options.map((o) => (
          <button
            key={o.id}
            type="button"
            role="radio"
            aria-checked={value === o.id}
            title={o.title}
            onClick={() => onChange(o.id)}
            className={`h-7 px-2 text-xs ${value === o.id ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted"}`}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  )
}

const THIRDS: { id: Tercile; label: string }[] = [
  { id: "all", label: "All" },
  { id: "low", label: "Low" },
  { id: "mid", label: "Mid" },
  { id: "high", label: "High" },
]

/** Hover text for a heatmap cell. */
const cellText = (s: Stat | null, unit: RollUnit) =>
  s ? `mean ${fmt(s.mean, dpOf(unit))} · median ${fmt(s.median, dpOf(unit))}<br>t ${fmt(s.t, 2)} (${s.years} yrs) · ${Math.round(100 * s.hit)}% same way · n ${s.n}` : ""

/** Symmetric colour range: the 95th percentile of |mean| across cells, so one outlier does not wash the map out. */
function zRange(cells: (Stat | null)[][]): number {
  const v = cells.flat().filter((s): s is Stat => s !== null).map((s) => Math.abs(s.mean)).sort((a, b) => a - b)
  return v.length ? Math.max(v[Math.floor(0.95 * (v.length - 1))], 1e-6) : 1
}

/** Two layers: every cell faded, then only cells with |t| ≥ 2 at full strength (with the colour bar). */
function maskedHeat(t: Theme, x: (number | string)[], y: (number | string)[], cells: (Stat | null)[][], unit: RollUnit, xName: string, yName: string): Data[] {
  const zmax = zRange(cells)
  const colorscale: [number, string][] = [
    [0, t.c("var(--down)")],
    [0.5, t.c("var(--muted)")],
    [1, t.c("var(--up)")],
  ]
  const z = cells.map((r) => r.map((s) => (s ? s.mean : null)))
  const zs = cells.map((r) => r.map((s) => (s && s.t !== null && Math.abs(s.t) >= 2 ? s.mean : null)))
  const text = cells.map((r) => r.map((s) => cellText(s, unit)))
  const hover = `${yName} %{y} · ${xName} %{x}<br>%{text}<extra></extra>`
  // Plotly takes a 2-D text array on heatmaps; its typings only allow 1-D, hence the casts.
  return [
    { type: "heatmap", x, y, z, text, zmin: -zmax, zmax, colorscale, opacity: 0.28, showscale: false, hovertemplate: hover, xgap: 1, ygap: 1 } as unknown as Data,
    {
      type: "heatmap",
      x,
      y,
      z: zs,
      text,
      zmin: -zmax,
      zmax,
      colorscale,
      hoverongaps: false,
      hovertemplate: `${hover.replace("<extra>", " · |t| ≥ 2<extra>")}`,
      colorbar: { thickness: 8, title: { text: unitLabel[unit], side: "right", font: { size: 9 } }, tickfont: { size: 9, color: t.c("var(--muted-foreground)") } },
      xgap: 1,
      ygap: 1,
    } as unknown as Data,
  ]
}

export function RollCurveSection({ product, strategy, sections }: { product: CurveLab2Product; strategy: CurveLab2Strategy; sections: RollSection[] }) {
  const { token } = useAuth()
  const [state, setState] = useState<Persisted>(loadPersisted)
  const patch = (p: Partial<Persisted>) => setState((s) => ({ ...s, ...p }))
  const setFilter = (f: Partial<RollFilter>) => setState((s) => ({ ...s, filter: { ...s.filter, ...f } }))
  const { data, error, loading } = useRollCurve(token, product, strategy, state.price)

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
    } catch {
      /* storage unavailable */
    }
  }, [state])

  const depth = data?.depth ?? 12
  const position = Math.min(Math.max(1, state.position), depth)
  const { unit, mode, filter } = state
  const win = data?.window ?? 21
  const x = useMemo(() => offsets(win), [win])
  const live = useMemo(() => (data ? liveRoll(data) : null), [data])
  const anchor = live ?? data?.events[data.events.length - 1] ?? null
  const rolls = useMemo(() => (data ? rollsFor(data, position, filter) : []), [data, position, filter])
  const heat = useMemo(() => (data ? heatmap(data, filter, unit, mode) : null), [data, filter, unit, mode])
  const grid = useMemo(() => (data ? entryExitGrid(data, position, filter, unit) : null), [data, position, filter, unit])
  const rows = useMemo(() => (data ? verdict(data, sections, filter, unit) : []), [data, sections, filter, unit])
  const path = useMemo(() => (data ? typicalPath(data, position, filter, unit) : null), [data, position, filter, unit])
  const comps = useMemo(() => (data ? components(data, position, filter, unit) : []), [data, position, filter, unit])
  const marks = useMemo(() => (data ? calendarMarks(data, position, filter) : null), [data, position, filter])

  const revision = `${product}|${strategy}|${state.price}|${unit}|${mode}|${position}|${JSON.stringify(filter)}`
  const contractAt = (p: number) => anchor?.rows[p - 1] ?? "?"

  const buildHeat = useCallback(
    (t: Theme): Built => {
      if (!heat) return { data: [], layout: {} }
      const y = heat.positions.map(slotText)
      const ticks = heat.offsets.filter((o) => o % 5 === 0)
      const extra: Partial<Shape>[] = [
        { type: "line", xref: "x", yref: "paper", x0: 0, x1: 0, y0: 0, y1: 1, line: { color: t.c("var(--foreground)"), width: 1 } },
        { type: "rect", xref: "paper", yref: "y", x0: 0, x1: 1, y0: slotText(position), y1: slotText(position), line: { color: t.c("var(--foreground)"), width: 1 } },
      ]
      return {
        data: maskedHeat(t, heat.offsets, y, heat.cells, unit, "offset", "position"),
        layout: {
          hovermode: "closest",
          margin: { l: 86, r: 12, t: 8, b: 28 },
          xaxis: { tickvals: ticks, ticktext: ticks.map(offsetLabel), zeroline: false },
          yaxis: { type: "category", autorange: "reversed", tickfont: { size: 10 } },
          shapes: extra,
        } as Partial<Layout>,
      }
    },
    [heat, unit, position],
  )

  const buildGrid = useCallback(
    (t: Theme): Built => {
      if (!grid) return { data: [], layout: {} }
      const ticks = grid.offsets.filter((o) => o % 5 === 0)
      const axis = { tickvals: ticks, ticktext: ticks.map(offsetLabel), zeroline: false }
      return {
        data: maskedHeat(t, grid.offsets, grid.offsets, grid.cells, unit, "exit", "entry"),
        layout: {
          hovermode: "closest",
          margin: { l: 52, r: 12, t: 8, b: 32 },
          xaxis: { ...axis, title: { text: "exit", font: { size: 10 } } },
          yaxis: { ...axis, title: { text: "entry", font: { size: 10 } } },
          shapes: [
            { type: "line", xref: "x", yref: "paper", x0: 0, x1: 0, y0: 0, y1: 1, line: { color: t.c("var(--muted-foreground)"), width: 1, dash: "dot" } },
            { type: "line", xref: "paper", yref: "y", x0: 0, x1: 1, y0: 0, y1: 0, line: { color: t.c("var(--muted-foreground)"), width: 1, dash: "dot" } },
          ],
        } as Partial<Layout>,
      }
    },
    [grid, unit],
  )

  const pathUnit = unit === "z" ? "ticks" : unit
  const buildPath = useCallback(
    (t: Theme): Built => {
      if (!path || !marks) return { data: [], layout: {} }
      const extra: Partial<Shape>[] = []
      // Offsets where most of these rolls are inside the index roll (5th–9th settlement day of the month).
      let runStart: number | null = null
      marks.indexShare.forEach((share, i) => {
        const o = i - win
        if (share >= 0.5 && runStart === null) runStart = o
        if ((share < 0.5 || i === marks.indexShare.length - 1) && runStart !== null) {
          const end = share >= 0.5 ? o : o - 1
          extra.push({ type: "rect", xref: "x", yref: "paper", x0: runStart - 0.5, x1: end + 0.5, y0: 0, y1: 0.06, fillcolor: t.c("var(--chart-5)", 0.5), line: { width: 0 } })
          runStart = null
        }
      })
      if (marks.otherExpiry !== null)
        extra.push({ type: "line", xref: "x", yref: "paper", x0: marks.otherExpiry, x1: marks.otherExpiry, y0: 0, y1: 1, line: { color: t.c("var(--chart-5)"), width: 1, dash: "dot" } })
      const hline = (y: number, color: string, dash: "dash" | "dot"): Partial<Shape> => ({ type: "line", xref: "paper", yref: "y", x0: 0, x1: 1, y0: y, y1: y, line: { color, width: 1, dash } })
      if (path.rolldown !== null) extra.push(hline(path.rolldown, t.c("var(--chart-3)"), "dash"))
      if (path.rolldownStatic !== null) extra.push(hline(path.rolldownStatic, t.c("var(--chart-3)"), "dot"))
      const base = offsetLayout(t, win, sections, true, extra)
      const f = pathUnit === "usd" ? ".0f" : ".1f"
      const traces: Data[] = [
        { type: "scatter", mode: "lines", x, y: path.hi, line: { width: 0 }, hoverinfo: "skip", showlegend: false },
        { type: "scatter", mode: "lines", x, y: path.lo, line: { width: 0 }, fill: "tonexty", fillcolor: t.c("var(--chart-1)", 0.16), name: "25–75%", hoverinfo: "skip" },
        line("Median", x, path.median, t.c("var(--chart-1)"), { width: 2.5, format: f }),
        line("Usual drift", x, path.drift, t.c("var(--muted-foreground)"), { dash: "dash", width: 1.5, format: f }),
      ]
      if (path.live) traces.push(line(`Live ${anchor?.out ?? ""} roll`, x, path.live, t.c("var(--chart-4)"), { width: 2, format: f, dates: live?.dates }))
      return { data: traces, layout: { ...base, yaxis: { ...base.yaxis, tickformat: f } } }
    },
    [path, marks, sections, win, x, pathUnit, anchor, live],
  )

  const buildComps = useCallback(
    (t: Theme): Built => {
      if (!path) return { data: [], layout: {} }
      const colors = ["var(--chart-1)", "var(--chart-2)", "var(--chart-3)", "var(--chart-4)", "var(--chart-5)"]
      const f = pathUnit === "usd" ? ".0f" : ".1f"
      const traces: Data[] = comps.slice(0, 5).map((c, i) => line(c.label, x, c.values, t.c(colors[i]), { format: f }))
      traces.push(line("Strategy (median)", x, path.median, t.c("var(--foreground)"), { width: 1.5, dash: "dot", format: f }))
      const base = offsetLayout(t, win, sections, false)
      return { data: traces, layout: { ...base, yaxis: { ...base.yaxis, tickformat: f } } }
    },
    [comps, path, x, win, sections, pathUnit],
  )

  const passing = rows.filter((r) => r.pass)
  const shown = passing.length ? passing : rows.slice(0, 6)
  const monthOptions = [{ id: "all", label: "All" }, ...MONTH_CODES.split("").map((c, i) => ({ id: c, label: `${c} (${MONTHS[i]})` }))]

  return (
    <section className="flex min-w-0 flex-col gap-2 rounded-md border border-border p-2">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs">
        <span className="text-sm font-semibold">Whole curve</span>
        <span className="text-muted-foreground">
          {data ? `${data.strategy_label} at every position through ${data.product_label}'s front expiries` : "Loading…"} · moves are in excess of each roll's usual drift (mean daily
          change over the {data?.base_days ?? 250} days before its window)
        </span>
        {loading && <span className="text-muted-foreground">Loading…</span>}
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
        <label className="flex items-center gap-1.5" title="Position p: the strategy starting in contract N+p−1, in slot c(p) before E and c(p−1) after">
          <span className="font-semibold">Position</span>
          <select className={`${fieldClass} font-mono`} value={position} onChange={(e) => patch({ position: Number(e.target.value) })}>
            {Array.from({ length: depth }, (_, i) => i + 1).map((p) => (
              <option key={p} value={p}>
                {slotText(p)} · {contractAt(p)}…
              </option>
            ))}
          </select>
        </label>
        <Seg label="Units" value={unit} onChange={(v) => patch({ unit: v })} options={[{ id: "ticks", label: "Ticks" }, { id: "usd", label: "$" }, { id: "z", label: "z", title: "Move over the roll's own daily vol × √days" }]} />
        <Seg
          label="Heatmap"
          value={mode}
          onChange={(v) => patch({ mode: v })}
          options={[
            { id: "cumulative", label: "From E−21", title: "Excess move from the window's start to each day" },
            { id: "daily", label: "Daily", title: "Excess move into each day: when the move happens" },
          ]}
        />
        <Seg label="Prices" value={state.price} onChange={(v) => patch({ price: v })} options={[{ id: "settle", label: "Settle" }, { id: "close", label: "Close", title: "Last trade: checks the effect is not settlement noise" }]} />
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
        <Seg label="Front spread" value={filter.front} onChange={(v) => setFilter({ front: v })} options={THIRDS} title="c1 − c2 at E−21, by its percentile over the 750 days before (thirds)" />
        <Seg label="Level" value={filter.level} onChange={(v) => setFilter({ level: v })} options={THIRDS} title="The strategy's level at E−21, by its percentile for its slot over the 250 days before (thirds)" />
        <label className="flex items-center gap-1.5">
          <span className="font-semibold">Expiring</span>
          <select className={fieldClass} value={filter.month} onChange={(e) => setFilter({ month: e.target.value })}>
            {monthOptions.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
        <Seg
          label="Era"
          value={filter.era}
          onChange={(v) => setFilter({ era: v })}
          options={[
            { id: "all", label: "All" },
            { id: "pre", label: `Before ${ERA_SPLIT}` },
            { id: "post", label: `${ERA_SPLIT}+` },
          ]}
        />
        <span className="text-muted-foreground">
          {rolls.length} rolls at {slotText(position)}
          {live && anchor && ` · live: ${anchor.out} expires ${anchor.expiry} (estimated offsets)`}
          {live && live.front_spread_pct !== null && ` · front spread now ${fmt(live.front_spread, 2)} (${Math.round(live.front_spread_pct)}th pct)`}
        </span>
      </div>

      {error ? (
        <div className="p-2 text-sm text-destructive">{error}</div>
      ) : !data ? (
        <div className="p-2 text-sm text-muted-foreground">Loading the whole curve…</div>
      ) : (
        <>
          <VerdictTable rows={shown} passing={passing.length > 0} unit={unit} contractAt={contractAt} />
          <div className="grid gap-2 xl:grid-cols-2">
            <ChartPanel
              title={`Roll map: ${data.strategy_label.toLowerCase()} by position`}
              sub={`${mode === "daily" ? "excess move into each day" : "excess move from E−21"}, ${unitLabel[unit]} · faded = |t| < 2 · box = chosen position`}
              build={buildHeat}
              revision={`heat|${revision}`}
            />
            <ChartPanel title={`Entry × exit at ${slotText(position)}`} sub={`excess move, ${unitLabel[unit]} · faded = |t| < 2 · a real effect covers an area`} build={buildGrid} revision={`grid|${revision}`} />
            <ChartPanel
              title={`Typical path at ${slotText(position)}`}
              sub={`change from E−21, ${unitLabel[pathUnit]} · ${rolls.length} rolls · dashed green = typical roll-down, dotted = first-day roll-down · yellow strip = index roll · dotted yellow = ${data.other_label} expiry`}
              build={buildPath}
              revision={`path|${revision}`}
            />
            <ChartPanel
              title="Which spreads move it"
              sub={`median contribution of each 1-month spread from E−21, ${unitLabel[pathUnit]} (medians need not add up)`}
              build={buildComps}
              revision={`comp|${revision}`}
            />
          </div>
        </>
      )}
    </section>
  )
}

function Check({ ok, label }: { ok: boolean; label: string }) {
  return (
    <span className={ok ? "text-foreground" : "text-muted-foreground line-through"} title={label}>
      {ok ? "✓" : "✗"} {label}
    </span>
  )
}

function VerdictTable({ rows, passing, unit, contractAt }: { rows: VerdictRow[]; passing: boolean; unit: RollUnit; contractAt: (p: number) => string }) {
  const dp = dpOf(unit)
  return (
    <div className="min-w-0 rounded-md border border-border p-2 text-xs">
      <div className="mb-1 flex flex-wrap items-baseline gap-x-3">
        <span className="font-semibold">{passing ? `Roll effects found: ${rows.length}` : "No roll effect passes every test under these filters"}</span>
        <span className="text-muted-foreground">{passing ? "" : "closest by |t| below · "}Test: {VERDICT_RULE}</span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] border-collapse">
          <thead className="text-muted-foreground">
            <tr className="border-b border-border">
              <th className="py-1 pr-2 text-left font-normal">Position</th>
              <th className="px-2 text-left font-normal">Section</th>
              <th className="px-2 text-right font-normal">Mean</th>
              <th className="px-2 text-right font-normal">Median</th>
              <th className="px-2 text-right font-normal" title="Mean of the year means over their standard error">t</th>
              <th className="px-2 text-right font-normal">Same way</th>
              <th className="px-2 text-right font-normal">Before {ERA_SPLIT}</th>
              <th className="px-2 text-right font-normal">{ERA_SPLIT}+</th>
              <th className="px-2 text-right font-normal">Ticks</th>
              <th className="pl-2 text-left font-normal">Checks</th>
            </tr>
          </thead>
          <tbody className="font-mono">
            {rows.map((r) => (
              <tr key={`${r.position}|${r.section.id}`} className="border-b border-border/50">
                <td className="py-1 pr-2">
                  {slotText(r.position)} <span className="text-muted-foreground">{contractAt(r.position)}</span>
                </td>
                <td className="px-2 font-sans">
                  {r.section.label}{" "}
                  <span className="text-muted-foreground">
                    {offsetLabel(r.section.from)}…{offsetLabel(r.section.to)}
                  </span>
                </td>
                <td className="px-2 text-right">{fmt(r.stat.mean, dp)}</td>
                <td className="px-2 text-right">{fmt(r.stat.median, dp)}</td>
                <td className="px-2 text-right">{fmt(r.stat.t, 2)}</td>
                <td className="px-2 text-right">
                  {Math.round(100 * r.stat.hit)}% <span className="text-muted-foreground">of {r.stat.n}</span>
                </td>
                <td className="px-2 text-right">{fmt(r.pre, dp)}</td>
                <td className="px-2 text-right">{fmt(r.post, dp)}</td>
                <td className="px-2 text-right">{fmt(r.ticks, 1)}</td>
                <td className="flex flex-wrap gap-x-2 pl-2 font-sans">
                  <Check ok={r.checks.t} label="|t|≥2" />
                  <Check ok={r.checks.hit} label="≥65%" />
                  <Check ok={r.checks.eras} label="both eras" />
                  <Check ok={r.checks.neighbour} label="neighbour" />
                  <Check ok={r.checks.cost} label="> cost" />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
