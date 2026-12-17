import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react"
import type { Data, Layout } from "plotly.js"
import { Plot, type Theme } from "@/components/strategy-lab/plot"
import { FullscreenPanel } from "@/components/curve-lab-2/fullscreen-panel"
import { fieldClass, useMeta } from "@/components/curve-lab-2/shared"
import { DataGrid, type ColumnDef, type SortState } from "@/components/ui/data-grid"
import { Panel, PanelActions, PanelContent, PanelHeader, PanelTitle } from "@/components/ui/panel"
import { useAuth } from "@/hooks/use-auth"
import type { CurveLab2Product } from "@/lib/curve-lab-2-api"
import { getPca, type PcaBasis, type PcaFit, type PcaQuery, type PcaStructure } from "@/lib/curve-fitting-api"
import { createRowStore } from "@/lib/row-store"

// The PCA sub-tab: a PCA of the product's settlement curve in generic slots over a window (backend
// app/curve_fit/pca.py), and every spread / fly / double fly on it scored against the PCA fair value.
//   Loadings          each factor's shape across the slots (level, slope, curvature, ...)
//   Variance          share of variance per component, and how stable each factor is against the previous window
//   Curve vs fair     the as-of curve, the PCA-fitted curve and the residual per slot
//   Scanner           every structure: value, fair, residual, z, half-life, factor share, PCA-neutral weights
//   Detail            the selected structure through the window: value against fair, and its residual with ±1σ/±2σ
//   Scores            the factors through the window

const STORAGE_KEY = "crude-quant-curve-fitting-pca"
const PC_COLORS = ["var(--chart-1)", "var(--chart-2)", "var(--chart-3)", "var(--chart-4)", "var(--chart-5)", "var(--muted-foreground)"]

const DEFAULTS: PcaQuery = { product: "CL", asof: "", window: 250, factors: 3, first_slot: 1, slots: 18, basis: "changes" }

function loadQuery(): PcaQuery {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    return raw ? { ...DEFAULTS, ...(JSON.parse(raw) as Partial<PcaQuery>) } : DEFAULTS
  } catch {
    return DEFAULTS
  }
}

type Family = "all" | "spread" | "fly" | "dfly" | "spaced"
const FAMILIES: { id: Family; label: string; match: (s: string) => boolean }[] = [
  { id: "all", label: "All", match: () => true },
  { id: "spread", label: "Spreads", match: (s) => s === "spread" },
  { id: "fly", label: "Flies", match: (s) => s === "fly" },
  { id: "dfly", label: "DFlies", match: (s) => s === "dfly" || s === "dfly12" },
  { id: "spaced", label: "3M / 6M", match: (s) => /\d$/.test(s) && s !== "dfly12" },
]

const num = (v: number | null | undefined, dp = 3) => (v === null || v === undefined || !Number.isFinite(v) ? "–" : v.toFixed(dp).replace("-", "−"))
const pct = (v: number | null | undefined, dp = 1) => (v === null || v === undefined ? "–" : `${(v * 100).toFixed(dp)}%`)

interface Row extends PcaStructure {
  absz: number | null
}

export function Segmented<T extends string | number>({ value, options, onChange, label }: { value: T; options: { id: T; label: string; hint?: string }[]; onChange: (v: T) => void; label: string }) {
  return (
    <div className="flex overflow-hidden rounded-md border border-input" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button
          key={String(o.id)}
          type="button"
          role="radio"
          aria-checked={value === o.id}
          title={o.hint}
          onClick={() => onChange(o.id)}
          className={`h-7 px-2.5 text-xs ${value === o.id ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted"}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
      {label}
      {children}
    </label>
  )
}

export function ChartPanel({ title, height, build, revision }: { title: ReactNode; height: number; build: (t: Theme) => { data: Data[]; layout?: Partial<Layout> }; revision: string }) {
  return (
    <FullscreenPanel className="flex min-w-0 flex-col">
      {(full) => (
        <>
          <div className="mb-1 pr-8 text-xs">{title}</div>
          <div className={full ? "min-h-0 flex-1" : ""} style={full ? undefined : { height }}>
            <Plot build={build} revision={revision} />
          </div>
        </>
      )}
    </FullscreenPanel>
  )
}

/** The structure's weights spread over the fit's slots. */
function slotWeights(s: PcaStructure, n: number, hedged: boolean): number[] {
  const w = new Array<number>(n).fill(0)
  const ws = hedged && s.hedge ? s.hedge : s.weights
  s.legs.forEach((j, i) => (w[j] = ws[i]))
  return w
}

const dot = (w: number[], x: number[]) => w.reduce((acc, wi, j) => acc + (wi ? wi * x[j] : 0), 0)

function zCell(z: number | null) {
  if (z === null) return <span className="text-muted-foreground">–</span>
  const strong = Math.abs(z) >= 2
  return (
    <span style={{ color: z > 0 ? "var(--down)" : "var(--up)" }} className={strong ? "font-semibold" : undefined} title={z > 0 ? "rich vs PCA fair value" : "cheap vs PCA fair value"}>
      {num(z, 2)}
    </span>
  )
}

function columns(k: number): ColumnDef<Row>[] {
  return [
    { key: "gd", header: "Structure", width: 116, frozen: "left", sortable: true, flash: false, accessor: (r) => r.gd, cell: ({ row }) => <span className="font-semibold">{row.gd}</span> },
    { key: "rd", header: "Contracts", width: 140, sortable: true, flash: false, accessor: (r) => r.rd },
    { key: "type", header: "Type", width: 78, sortable: true, flash: false, accessor: (r) => r.strategy_label },
    { key: "value", header: "Value", width: 64, numeric: true, sortable: true, flash: false, accessor: (r) => r.value, format: (v) => num(v as number) },
    { key: "fair", header: "Fair", width: 64, numeric: true, sortable: true, flash: false, accessor: (r) => r.fair, format: (v) => num(v as number) },
    { key: "resid", header: "Resid", width: 64, numeric: true, sortable: true, flash: false, accessor: (r) => r.resid, format: (v) => num(v as number) },
    { key: "z", header: "z", width: 54, numeric: true, sortable: true, flash: false, accessor: (r) => r.z, cell: ({ row }) => zCell(row.z) },
    { key: "absz", header: "|z|", width: 50, numeric: true, sortable: true, flash: false, accessor: (r) => r.absz, format: (v) => num(v as number | null, 2) },
    { key: "hl", header: "HL (d)", width: 56, numeric: true, sortable: true, flash: false, accessor: (r) => r.half_life, format: (v) => num(v as number | null, 1) },
    { key: "share", header: "Factor %", width: 64, numeric: true, sortable: true, flash: false, accessor: (r) => r.factor_share, format: (v) => pct(v as number | null, 0) },
    {
      key: "hedge",
      header: "PCA-neutral wts",
      width: 136,
      flash: false,
      accessor: (r) => r.hedge?.join(":") ?? null,
      cell: ({ row }) => <span className="text-muted-foreground tabular-nums">{row.hedge ? row.hedge.map((w) => num(w, 2)).join(" : ") : "–"}</span>,
    },
    { key: "zh", header: "z neutral", width: 64, numeric: true, sortable: true, flash: false, accessor: (r) => r.z_hedged, cell: ({ row }) => zCell(row.z_hedged) },
    ...Array.from({ length: k }, (_, i): ColumnDef<Row> => ({
      key: `b${i}`,
      header: `β PC${i + 1}`,
      width: 62,
      numeric: true,
      sortable: true,
      flash: false,
      accessor: (r) => r.exposures[i],
      format: (v) => num(v as number),
    })),
  ]
}

export function PcaView() {
  const { token } = useAuth()
  const { meta } = useMeta(token)
  const [query, setQuery] = useState<PcaQuery>(loadQuery)
  const [res, setRes] = useState<{ key: string; data: PcaFit | null; error: string | null }>({ key: "", data: null, error: null })
  const [family, setFamily] = useState<Family>("fly")
  const [minZ, setMinZ] = useState("")
  const [sort, setSort] = useState<SortState>({ key: "absz", dir: "desc" })
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [hedged, setHedged] = useState(false)
  const [store] = useState(() => createRowStore<Row>({ getRowId: (r) => r.id }))

  const set = <K extends keyof PcaQuery>(key: K, v: PcaQuery[K]) =>
    setQuery((q) => {
      const next = { ...q, [key]: v }
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
      } catch {
        /* storage unavailable */
      }
      return next
    })

  const key = JSON.stringify(query)
  useEffect(() => {
    if (!token) return
    const ctl = new AbortController()
    getPca(token, JSON.parse(key) as PcaQuery, ctl.signal)
      .then((data) => {
        setRes({ key, data, error: null })
        store.clear()
        store.applyDeltas({ upsert: data.structures.map((s) => ({ ...s, absz: s.z === null ? null : Math.abs(s.z) })) })
        setSelectedId((cur) => (cur && data.structures.some((s) => s.id === cur) ? cur : null))
      })
      .catch((e: unknown) => {
        if (!ctl.signal.aborted) setRes((r) => ({ key, data: r.data, error: e instanceof Error ? e.message : "Request failed" }))
      })
    return () => ctl.abort()
  }, [token, key, store])

  const data = res.data
  const loading = Boolean(token) && res.key !== key
  const minZNum = Number(minZ.replace("−", "-"))
  const filter = useMemo(() => {
    const fam = FAMILIES.find((f) => f.id === family)!
    const lo = minZ.trim() && Number.isFinite(minZNum) ? Math.abs(minZNum) : 0
    return (r: Row) => fam.match(r.strategy) && (lo === 0 || (r.absz ?? 0) >= lo)
  }, [family, minZ, minZNum])
  const cols = useMemo(() => columns(data?.factors ?? query.factors), [data?.factors, query.factors])

  // The default selection: the largest |z| among the structures shown.
  const selected = useMemo(() => {
    if (!data) return null
    const hit = selectedId ? data.structures.find((s) => s.id === selectedId) : undefined
    if (hit) return hit
    const shown = data.structures.filter((s) => filter({ ...s, absz: s.z === null ? null : Math.abs(s.z) }) && s.z !== null)
    return shown.sort((a, b) => Math.abs(b.z!) - Math.abs(a.z!))[0] ?? null
  }, [data, selectedId, filter])

  const products = meta?.products ?? [
    { root: "CL" as const, label: "WTI", first: null, last: null },
    { root: "CO" as const, label: "Brent", first: null, last: null },
    { root: "WTCLCO" as const, label: "CLBZZ", first: null, last: null },
  ]
  const lastDay = products.find((p) => p.root === query.product)?.last ?? undefined
  const slotLabels = useMemo(() => (data ? data.slots.map((s, j) => `${s} ${data.refs[j]}`) : []), [data])
  const rev = data ? `${data.product}|${data.asof}|${data.window}|${data.factors}|${data.first_slot}|${data.slots.length}|${data.basis}` : ""

  const buildLoadings = useCallback(
    (t: Theme) => ({
      data: (data?.loadings ?? []).map(
        (l, i): Data => ({ type: "scatter", mode: "lines+markers", name: `PC${i + 1}`, x: slotLabels, y: l, line: { color: t.c(PC_COLORS[i]), width: 2 }, marker: { size: 4 }, hovertemplate: "%{y:.3f}" }),
      ),
      layout: { xaxis: { type: "category", tickangle: -45 }, yaxis: { zeroline: true }, margin: { l: 44, r: 12, t: 26, b: 56 } } as Partial<Layout>,
    }),
    [data, slotLabels],
  )

  const buildScree = useCallback(
    (t: Theme) => {
      const ex = (data?.explained ?? []).slice(0, 8)
      const cum = ex.map((_, i) => ex.slice(0, i + 1).reduce((a, b) => a + b, 0))
      const x = ex.map((_, i) => `PC${i + 1}`)
      return {
        data: [
          { type: "bar", name: "Explained", x, y: ex, marker: { color: ex.map((_, i) => t.c(i < (data?.factors ?? 0) ? PC_COLORS[i] : "var(--muted-foreground)", i < (data?.factors ?? 0) ? 1 : 0.4)) }, hovertemplate: "%{y:.2%}" },
          { type: "scatter", mode: "lines+markers", name: "Cumulative", x, y: cum, line: { color: t.c("var(--foreground)", 0.7), width: 1.5, dash: "dot" }, hovertemplate: "%{y:.2%}" },
        ] as Data[],
        layout: { xaxis: { type: "category" }, yaxis: { type: "log", tickformat: ".1%", dtick: 1 }, margin: { l: 52, r: 12, t: 26, b: 30 } } as Partial<Layout>,
      }
    },
    [data],
  )

  const buildCurve = useCallback(
    (t: Theme) => {
      if (!data) return { data: [] }
      const last = data.levels.length - 1
      const lv = data.levels[last]
      const ft = data.fitted[last]
      const rs = lv.map((v, j) => v - ft[j])
      return {
        data: [
          { type: "bar", name: "Residual (rhs)", x: slotLabels, y: rs, yaxis: "y2", marker: { color: rs.map((r) => t.c(r > 0 ? "var(--down)" : "var(--up)", 0.55)) }, hovertemplate: "%{y:.3f}" },
          { type: "scatter", mode: "lines+markers", name: "Settle", x: slotLabels, y: lv, line: { color: t.c("var(--foreground)"), width: 2 }, marker: { size: 4 }, hovertemplate: "%{y:.2f}" },
          { type: "scatter", mode: "lines", name: "PCA fair", x: slotLabels, y: ft, line: { color: t.c("var(--chart-2)"), width: 1.5, dash: "dash" }, hovertemplate: "%{y:.2f}" },
        ] as Data[],
        layout: {
          xaxis: { type: "category", tickangle: -45 },
          yaxis2: { overlaying: "y", side: "right", showgrid: false, zeroline: true, zerolinecolor: t.c("var(--muted-foreground)", 0.5), tickfont: { size: 10, color: t.c("var(--muted-foreground)") } },
          margin: { l: 44, r: 44, t: 26, b: 56 },
        } as Partial<Layout>,
      }
    },
    [data, slotLabels],
  )

  const series = useMemo(() => {
    if (!data || !selected) return null
    const w = slotWeights(selected, data.slots.length, hedged && selected.hedge !== null)
    const value = data.levels.map((x) => dot(w, x))
    const fair = data.fitted.map((x) => dot(w, x))
    const resid = value.map((v, i) => v - fair[i])
    const sd = Math.sqrt(resid.reduce((a, r) => a + r * r, 0) / Math.max(1, resid.length - 1))
    return { value, fair, resid, sd }
  }, [data, selected, hedged])

  const buildDetail = useCallback(
    (t: Theme) => {
      if (!data || !series) return { data: [] }
      return {
        data: [
          { type: "scatter", mode: "lines", name: "Value", x: data.dates, y: series.value, line: { color: t.c("var(--foreground)"), width: 1.75 }, hovertemplate: "%{y:.3f}" },
          { type: "scatter", mode: "lines", name: "PCA fair", x: data.dates, y: series.fair, line: { color: t.c("var(--chart-2)"), width: 1.5, dash: "dash" }, hovertemplate: "%{y:.3f}" },
        ] as Data[],
        layout: { xaxis: { type: "date", hoverformat: "%a %d %b %Y" } } as Partial<Layout>,
      }
    },
    [data, series],
  )

  const buildResid = useCallback(
    (t: Theme) => {
      if (!data || !series) return { data: [] }
      const band = (k: number, dash: string, alpha: number) =>
        [k, -k].map((s) => ({ type: "line", xref: "paper", yref: "y", x0: 0, x1: 1, y0: s * series.sd, y1: s * series.sd, line: { color: t.c("var(--muted-foreground)", alpha), width: 1, dash } }))
      return {
        data: [
          { type: "scatter", mode: "lines", name: "Residual", x: data.dates, y: series.resid, line: { color: t.c("var(--chart-1)"), width: 1.75 }, fill: "tozeroy", fillcolor: t.c("var(--chart-1)", 0.08), hovertemplate: "%{y:.3f}" },
        ] as Data[],
        layout: {
          shapes: [...band(1, "dot", 0.6), ...band(2, "dash", 0.8)],
          xaxis: { type: "date", hoverformat: "%a %d %b %Y" },
          yaxis: { zeroline: true },
          showlegend: false,
        } as Partial<Layout>,
      }
    },
    [data, series],
  )

  const buildScores = useCallback(
    (t: Theme) => ({
      data: (data?.loadings ?? []).map(
        (_, i): Data => ({
          type: "scatter",
          mode: "lines",
          name: `PC${i + 1}`,
          x: data!.dates,
          y: data!.scores.map((s) => s[i]),
          yaxis: i === 0 ? "y" : "y2",
          line: { color: t.c(PC_COLORS[i]), width: i === 0 ? 2 : 1.5 },
          hovertemplate: "%{y:.3f}",
        }),
      ),
      layout: {
        xaxis: { type: "date", hoverformat: "%a %d %b %Y" },
        yaxis: { title: { text: "PC1", font: { size: 10 } } },
        yaxis2: { overlaying: "y", side: "right", showgrid: false, title: { text: "PC2+", font: { size: 10 } }, tickfont: { size: 10, color: t.c("var(--muted-foreground)") } },
        margin: { l: 52, r: 52, t: 26, b: 30 },
      } as Partial<Layout>,
    }),
    [data],
  )

  const shownSel = selected ? (hedged && selected.hedge ? `${selected.gd} PCA-neutral` : selected.gd) : ""

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-auto p-3">
      {/* Controls */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Segmented label="Product" value={query.product} options={products.map((p) => ({ id: p.root as CurveLab2Product, label: p.label }))} onChange={(v) => set("product", v)} />
        <Field label="As of">
          <input type="date" className={fieldClass} value={query.asof ?? ""} max={lastDay} onChange={(e) => set("asof", e.target.value)} />
          {query.asof && (
            <button type="button" className="text-[11px] underline-offset-2 hover:underline" onClick={() => set("asof", "")}>
              latest
            </button>
          )}
        </Field>
        <Field label="Window">
          <select className={fieldClass} value={query.window} onChange={(e) => set("window", Number(e.target.value))}>
            {[60, 120, 250, 500, 750, 1000].map((w) => (
              <option key={w} value={w}>
                {w} days
              </option>
            ))}
          </select>
        </Field>
        <Field label="Factors">
          <Segmented label="Factors" value={query.factors} options={[2, 3, 4, 5].map((k) => ({ id: k, label: String(k) }))} onChange={(v) => set("factors", v)} />
        </Field>
        <Field label="Curve">
          <select className={fieldClass} value={query.first_slot} onChange={(e) => set("first_slot", Number(e.target.value))} title="First slot of the fit: c2 leaves the expiring front month out">
            {[1, 2, 3].map((s) => (
              <option key={s} value={s}>
                from c{s}
              </option>
            ))}
          </select>
          <select className={fieldClass} value={query.slots} onChange={(e) => set("slots", Number(e.target.value))}>
            {[12, 18, 24, 30].map((n) => (
              <option key={n} value={n}>
                {n} slots
              </option>
            ))}
          </select>
        </Field>
        <Field label="Covariance of">
          <Segmented
            label="Basis"
            value={query.basis}
            options={[
              { id: "changes" as PcaBasis, label: "Changes", hint: "Daily changes (contract-consistent across rolls): the curve's risk factors" },
              { id: "levels" as PcaBasis, label: "Levels", hint: "Settlement levels: factors of the curve's shape over the window" },
            ]}
            onChange={(v) => set("basis", v)}
          />
        </Field>
        <span className="text-xs text-muted-foreground">
          {loading ? "Fitting…" : data ? `${data.product_label} · as of ${data.asof} · ${data.dates.length} days · ${data.dates[0]} → ${data.asof}` : ""}
        </span>
      </div>
      {res.error && res.key === key && <div className="rounded-md border border-panel-error px-3 py-2 text-xs text-destructive">{res.error}</div>}

      {data && (
        <>
          {/* Summary tiles */}
          <div className="flex flex-wrap gap-2">
            {data.loadings.map((_, i) => (
              <div key={i} className="flex min-w-28 flex-col gap-0.5 rounded-md border border-border bg-card px-3 py-1.5">
                <span className="text-[10px] tracking-wide text-muted-foreground uppercase" style={{ color: PC_COLORS[i] }}>
                  PC{i + 1} {["level", "slope", "curvature"][i] ?? ""}
                </span>
                <span className="text-base leading-tight font-semibold tabular-nums">{pct(data.explained[i], 2)}</span>
                <span className="text-[10px] text-muted-foreground" title="|cos| between this factor's loadings now and on the previous window: below ~0.9 the factor's shape has moved">
                  stability {data.stability ? num(data.stability[i], 2) : "–"}
                </span>
              </div>
            ))}
            <div className="flex min-w-28 flex-col gap-0.5 rounded-md border border-border bg-card px-3 py-1.5">
              <span className="text-[10px] tracking-wide text-muted-foreground uppercase">Total, {data.factors} factors</span>
              <span className="text-base leading-tight font-semibold tabular-nums">{pct(data.explained.slice(0, data.factors).reduce((a, b) => a + b, 0), 2)}</span>
              <span className="text-[10px] text-muted-foreground">of {data.basis === "changes" ? "daily-change" : "level"} variance</span>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 xl:grid-cols-3">
            <ChartPanel title="Loadings by slot" height={250} build={buildLoadings} revision={rev} />
            <ChartPanel title="Variance explained (log scale)" height={250} build={buildScree} revision={rev} />
            <ChartPanel title={`Curve vs PCA fair · ${data.asof}`} height={250} build={buildCurve} revision={rev} />
          </div>

          <div className="grid grid-cols-1 gap-3 xl:grid-cols-5">
            <Panel kind="pca-scanner" className="h-[520px] xl:col-span-3">
              <PanelHeader>
                <PanelTitle>Scanner</PanelTitle>
                <span className="text-muted-foreground">· residual vs PCA fair, as of {data.asof} · z &gt; 0 rich, &lt; 0 cheap</span>
                <PanelActions className="gap-2">
                  <Segmented label="Structures" value={family} options={FAMILIES.map((f) => ({ id: f.id, label: f.label }))} onChange={setFamily} />
                  <input className={`${fieldClass} w-20`} placeholder="min |z|" value={minZ} onChange={(e) => setMinZ(e.target.value)} aria-label="Minimum |z|" />
                </PanelActions>
              </PanelHeader>
              <PanelContent className="min-h-0 flex-1">
                <DataGrid
                  store={store}
                  columns={cols}
                  preset="watchlist"
                  label="PCA structure scanner"
                  filter={filter}
                  sort={sort}
                  onSortChange={setSort}
                  focusedRowId={selected?.id ?? null}
                  onRowActivate={(row) => setSelectedId(row.id)}
                  onFocusedRowChange={(id) => id && setSelectedId(id)}
                  getRowProps={(row) => (row.id === selected?.id ? { className: "bg-accent/40" } : undefined)}
                  emptyState={<div className="p-4 text-xs text-muted-foreground">No structures match.</div>}
                />
              </PanelContent>
            </Panel>

            <div className="flex min-w-0 flex-col gap-3 xl:col-span-2">
              {selected && series ? (
                <>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                    <span className="font-semibold">{selected.gd}</span>
                    <span className="text-muted-foreground">{selected.rd}</span>
                    <span className="text-muted-foreground">
                      weights {(hedged && selected.hedge ? selected.hedge : selected.weights).map((w) => num(w, 2)).join(" : ")}
                    </span>
                    <label className="ml-auto flex items-center gap-1.5 text-muted-foreground" title={selected.hedge ? "Re-weight the legs to be neutral to the first factors (first leg fixed)" : "Needs more factors than legs − 1"}>
                      <input type="checkbox" checked={hedged} disabled={!selected.hedge} onChange={(e) => setHedged(e.target.checked)} />
                      PCA-neutral weights
                    </label>
                  </div>
                  <div className="grid grid-cols-4 gap-2 text-xs">
                    {[
                      ["z", num(hedged && selected.hedge ? selected.z_hedged : selected.z, 2)],
                      ["Resid", num(series.resid[series.resid.length - 1])],
                      ["1σ", num(series.sd)],
                      ["Half-life", selected.half_life === null ? "–" : `${num(selected.half_life, 1)} d`],
                    ].map(([k, v]) => (
                      <div key={k} className="rounded-md border border-border bg-card px-2 py-1">
                        <div className="text-[10px] text-muted-foreground uppercase">{k}</div>
                        <div className="font-semibold tabular-nums">{v}</div>
                      </div>
                    ))}
                  </div>
                  <ChartPanel title={`${shownSel}: value vs PCA fair`} height={190} build={buildDetail} revision={`${rev}|${selected.id}|${hedged}`} />
                  <ChartPanel title={`${shownSel}: residual · ±1σ dotted, ±2σ dashed`} height={190} build={buildResid} revision={`${rev}|${selected.id}|${hedged}`} />
                </>
              ) : (
                <div className="rounded-md border border-dashed border-border p-4 text-xs text-muted-foreground">Pick a structure in the scanner.</div>
              )}
            </div>
          </div>

          <ChartPanel title="Factor scores through the window (PC1 left axis, others right)" height={230} build={buildScores} revision={rev} />

          <p className="text-[11px] leading-relaxed text-muted-foreground">
            Fit: eigen-decomposition of the covariance of {data.basis === "changes" ? "contract-consistent daily settlement changes (rolls excluded)" : "settlement levels"} over the window. Fair value
            projects each day's curve onto the first {data.factors} factors; the residual is what they leave. z and half-life are in-sample over the window (AR(1) on the residual).
            Factor % is the share of the structure's variance the factors explain — low means mostly idiosyncratic. PCA-neutral weights keep the first leg and solve the others to zero
            exposure to PC1 … PC(legs − 1).
          </p>
        </>
      )}
    </div>
  )
}
