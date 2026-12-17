import { useCallback, useEffect, useMemo, useState } from "react"
import type { Data, Layout } from "plotly.js"
import type { Theme } from "@/components/strategy-lab/plot"
import { fieldClass, useMeta } from "@/components/curve-lab-2/shared"
import { DataGrid, type ColumnDef, type SortState } from "@/components/ui/data-grid"
import { Panel, PanelActions, PanelContent, PanelHeader, PanelTitle } from "@/components/ui/panel"
import { useAuth } from "@/hooks/use-auth"
import type { CurveLab2Product } from "@/lib/curve-lab-2-api"
import { getKinks, type KinkFit, type KinkQuery, type KinkStructure, type LiveKink, type PcaBasis, type SmoothMethod } from "@/lib/curve-fitting-api"
import { createRowStore } from "@/lib/row-store"
import { ChartPanel, Field, Segmented } from "./pca-view"

// The Kinks sub-tab: every spread / fly / double fly scored against two independent fair values (backend
// app/curve_fit/smooth.py and pca.py) — the PCA fit (what the curve's risk factors explain) and a smooth fit of the
// day's curve (what a curve with no local bumps would be). A kink is confirmed only when both say the same thing:
// |z| ≥ threshold in both, same sign. Persistence flags kinks that are usually there (Dec contracts, strip
// boundaries): structural, not something to fade on z alone.
//   Spread curve      the as-of 1-month spread curve against its smooth and PCA fits; bars = distance from smooth
//   Agreement         PCA z against smooth z for every structure shown; the shaded corners are confirmed kinks
//   Scanner           ranked by score = the smaller |z|, signed
//   Detail            the selected structure: value against both fairs, and both residuals as z through the window
//   Kink map          z of the distance from smooth of every 1M fly, through the window
// Live: the models stay fitted on settlements; the curve from the Lightstreamer feed (built from 1M spread mids,
// backend app/curve_fit/live.py) is scored against them every few seconds with each structure's window z-scale. In
// live mode the scanner, tiles and agreement plot rank on the live verdict; the settlement verdict stays as a column.

const STORAGE_KEY = "crude-quant-curve-fitting-kinks"

const DEFAULTS: KinkQuery = { product: "CO", asof: "", window: 250, factors: 3, first_slot: 1, slots: 12, basis: "changes", method: "whittaker", lam: 10, threshold: 1.5, live: false }
const POLL_OPTIONS = [5, 10, 30, 60]
const STALE_AFTER = 120 // s: quotes older than this are flagged

function loadQuery(): KinkQuery {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    return raw ? { ...DEFAULTS, ...(JSON.parse(raw) as Partial<KinkQuery>) } : DEFAULTS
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

type Show = "confirmed" | "tradeable" | "all"

const num = (v: number | null | undefined, dp = 3) => (v === null || v === undefined || !Number.isFinite(v) ? "–" : v.toFixed(dp).replace("-", "−"))
const pct = (v: number | null | undefined, dp = 1) => (v === null || v === undefined ? "–" : `${(v * 100).toFixed(dp)}%`)

interface Row extends KinkStructure {
  /** The live scoring when live and every leg has a price, else null. */
  lv: LiveKink | null
  /** The verdict ranked on: live in live mode (null when the structure has no live price), else settlement. */
  act_score: number | null
  act_pz: number | null
  act_sz: number | null
  act_confirmed: boolean
  absscore: number | null
}

function toRow(s: KinkStructure, data: KinkFit, live: boolean): Row {
  const lv = live ? (data.live?.structures?.[s.id] ?? null) : null
  if (!live) return { ...s, lv, act_score: s.score, act_pz: s.pca_z, act_sz: s.smooth_z, act_confirmed: s.confirmed, absscore: Math.abs(s.score) }
  return {
    ...s,
    lv,
    act_score: lv?.score ?? null,
    act_pz: lv?.pca_z ?? null,
    act_sz: lv?.smooth_z ?? null,
    act_confirmed: lv?.confirmed ?? false,
    absscore: lv ? Math.abs(lv.score) : null,
  }
}

function zCell(z: number | null, threshold: number, what: string) {
  if (z === null) return <span className="text-muted-foreground">–</span>
  return (
    <span style={{ color: z > 0 ? "var(--down)" : "var(--up)" }} className={Math.abs(z) >= threshold ? "font-semibold" : "opacity-70"} title={`${z > 0 ? "rich" : "cheap"} vs ${what}`}>
      {num(z, 2)}
    </span>
  )
}

function columns(threshold: number, live: boolean): ColumnDef<Row>[] {
  const liveCols: ColumnDef<Row>[] = live
    ? [
        {
          key: "settle",
          header: "Settle score",
          width: 76,
          numeric: true,
          sortable: true,
          flash: false,
          accessor: (r) => r.score,
          cell: ({ row }) => (row.score === 0 ? <span className="text-muted-foreground">0</span> : zCell(row.score, threshold, "both models at settlement")),
        },
        {
          key: "move",
          header: "Move σ",
          width: 62,
          numeric: true,
          sortable: true,
          flash: "fill",
          accessor: (r) => r.lv?.move_sd ?? null,
          cell: ({ row }) => <span title="Move since the last settlement, in the structure's PCA residual sd">{num(row.lv?.move_sd, 2)}</span>,
        },
        { key: "lval", header: "Live", width: 62, numeric: true, sortable: true, flash: "fill", accessor: (r) => r.lv?.value ?? null, format: (v) => num(v as number | null) },
      ]
    : []
  return [
    { key: "gd", header: "Structure", width: 112, frozen: "left", sortable: true, flash: false, accessor: (r) => r.gd, cell: ({ row }) => <span className="font-semibold">{row.gd}</span> },
    { key: "rd", header: "Contracts", width: 136, sortable: true, flash: false, accessor: (r) => r.rd },
    { key: "type", header: "Type", width: 74, sortable: true, flash: false, accessor: (r) => r.strategy_label },
    {
      key: "score",
      header: "Score",
      width: 60,
      numeric: true,
      sortable: true,
      flash: false,
      accessor: (r) => r.act_score,
      cell: ({ row }) => (row.act_score === 0 ? <span className="text-muted-foreground">0</span> : zCell(row.act_score, threshold, "both models")),
    },
    { key: "absscore", header: "|Score|", width: 58, numeric: true, sortable: true, flash: false, accessor: (r) => r.absscore, format: (v) => num(v as number | null, 2) },
    { key: "pz", header: "PCA z", width: 58, numeric: true, sortable: true, flash: false, accessor: (r) => r.act_pz, cell: ({ row }) => zCell(row.act_pz, threshold, "PCA fair") },
    { key: "sz", header: "Smooth z", width: 66, numeric: true, sortable: true, flash: false, accessor: (r) => r.act_sz, cell: ({ row }) => zCell(row.act_sz, threshold, "smooth fair") },
    ...liveCols,
    {
      key: "flag",
      header: "Flag",
      width: 86,
      sortable: true,
      flash: false,
      accessor: (r) => (r.act_confirmed ? (r.structural ? "structural" : "kink") : r.structural ? "structural" : ""),
      cell: ({ row }) =>
        row.act_confirmed && !row.structural ? (
          <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-semibold text-primary">KINK</span>
        ) : row.structural ? (
          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground" title="Usually this far from the smooth curve: structural, do not fade on z alone">
            STRUCT{row.act_confirmed ? " ✓" : ""}
          </span>
        ) : null,
    },
    { key: "dist", header: "Dist", width: 60, numeric: true, sortable: true, flash: false, accessor: (r) => r.dist, format: (v) => num(v as number) },
    { key: "mean", header: "Usual", width: 60, numeric: true, sortable: true, flash: false, accessor: (r) => r.dist_mean, format: (v) => num(v as number) },
    { key: "pers", header: "Persist", width: 58, numeric: true, sortable: true, flash: false, accessor: (r) => r.persistence, format: (v) => num(v as number | null, 2) },
    { key: "phl", header: "HL PCA", width: 60, numeric: true, sortable: true, flash: false, accessor: (r) => r.pca_half_life, format: (v) => num(v as number | null, 1) },
    { key: "shl", header: "HL smth", width: 62, numeric: true, sortable: true, flash: false, accessor: (r) => r.smooth_half_life, format: (v) => num(v as number | null, 1) },
    { key: "value", header: "Value", width: 62, numeric: true, sortable: true, flash: false, accessor: (r) => r.value, format: (v) => num(v as number) },
    { key: "pf", header: "PCA fair", width: 64, numeric: true, sortable: true, flash: false, accessor: (r) => r.pca_fair, format: (v) => num(v as number) },
    { key: "sf", header: "Smth fair", width: 66, numeric: true, sortable: true, flash: false, accessor: (r) => r.smooth_fair, format: (v) => num(v as number) },
    {
      key: "hedge",
      header: "PCA-neutral wts",
      width: 132,
      flash: false,
      accessor: (r) => r.hedge?.join(":") ?? null,
      cell: ({ row }) => <span className="text-muted-foreground tabular-nums">{row.hedge ? row.hedge.map((w) => num(w, 2)).join(" : ") : "–"}</span>,
    },
  ]
}

const dot = (w: number[], x: number[]) => w.reduce((acc, wi, j) => acc + (wi ? wi * x[j] : 0), 0)

function slotWeights(s: KinkStructure, n: number): number[] {
  const w = new Array<number>(n).fill(0)
  s.legs.forEach((j, i) => (w[j] = s.weights[i]))
  return w
}

function zSeries(r: number[], demean: boolean) {
  const m = demean ? r.reduce((a, b) => a + b, 0) / r.length : 0
  const sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, r.length - 1))
  return r.map((v) => (sd > 1e-12 ? (v - m) / sd : 0))
}

export function KinksView() {
  const { token } = useAuth()
  const { meta } = useMeta(token)
  const [query, setQuery] = useState<KinkQuery>(loadQuery)
  const [res, setRes] = useState<{ key: string; data: KinkFit | null; error: string | null }>({ key: "", data: null, error: null })
  const [family, setFamily] = useState<Family>("fly")
  const [show, setShow] = useState<Show>("confirmed")
  const [sort, setSort] = useState<SortState>({ key: "absscore", dir: "desc" })
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [store] = useState(() => createRowStore<Row>({ getRowId: (r) => r.id }))
  const [pollSec, setPollSec] = useState(10)
  const [pollTick, setPollTick] = useState(0)
  const [lastPoll, setLastPoll] = useState<number | null>(null)

  const set = <K extends keyof KinkQuery>(key: K, v: KinkQuery[K]) =>
    setQuery((q) => {
      const next = { ...q, [key]: v }
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
      } catch {
        /* storage unavailable */
      }
      return next
    })

  const isLive = Boolean(query.live)
  const key = JSON.stringify(query)

  // Live polling: the settlement fit is cached server-side, so each poll is the feed snapshot plus a projection.
  useEffect(() => {
    if (!isLive) return
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") setPollTick((n) => n + 1)
    }, pollSec * 1000)
    return () => window.clearInterval(id)
  }, [isLive, pollSec])

  useEffect(() => {
    if (!token) return
    const ctl = new AbortController()
    const q = JSON.parse(key) as KinkQuery
    getKinks(token, q, ctl.signal)
      .then((data) => {
        const fresh = res.key !== key
        setRes({ key, data, error: null })
        setLastPoll(Date.now())
        if (fresh) store.clear()
        store.applyDeltas({ upsert: data.structures.map((s) => toRow(s, data, Boolean(q.live))) })
        setSelectedId((cur) => (cur && data.structures.some((s) => s.id === cur) ? cur : null))
      })
      .catch((e: unknown) => {
        if (!ctl.signal.aborted) setRes((r) => ({ key, data: r.data, error: e instanceof Error ? e.message : "Request failed" }))
      })
    return () => ctl.abort()
    // res.key is read only to tell a new query from a poll of the same one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, key, store, pollTick])

  const data = res.data
  const loading = Boolean(token) && res.key !== key
  const threshold = data?.threshold ?? query.threshold
  const live = isLive && res.key === key ? (data?.live ?? null) : null

  const rows = useMemo(() => (data ? data.structures.map((s) => toRow(s, data, isLive && res.key === key)) : []), [data, isLive, res.key, key])
  const filter = useMemo(() => {
    const fam = FAMILIES.find((f) => f.id === family)!
    return (r: Row) => fam.match(r.strategy) && (show === "all" || (r.act_confirmed && (show === "confirmed" || !r.structural)))
  }, [family, show])
  const cols = useMemo(() => columns(threshold, isLive), [threshold, isLive])

  const selected = useMemo(() => {
    const hit = selectedId ? rows.find((s) => s.id === selectedId) : undefined
    if (hit) return hit
    return [...rows].filter(filter).sort((a, b) => (b.absscore ?? -1) - (a.absscore ?? -1))[0] ?? null
  }, [rows, selectedId, filter])

  const products = meta?.products ?? [
    { root: "CL" as const, label: "WTI", first: null, last: null },
    { root: "CO" as const, label: "Brent", first: null, last: null },
    { root: "WTCLCO" as const, label: "CLBZZ", first: null, last: null },
  ]
  const lastDay = products.find((p) => p.root === query.product)?.last ?? undefined
  const rev = data ? `${data.product}|${data.asof}|${data.window}|${data.factors}|${data.first_slot}|${data.slots.length}|${data.basis}|${data.method}|${data.lam}` : ""

  const counts = useMemo(() => {
    const fam = FAMILIES.find((f) => f.id === family)!
    const inFam = rows.filter((s) => fam.match(s.strategy) && s.act_score !== null)
    const conf = inFam.filter((s) => s.act_confirmed)
    return {
      total: inFam.length,
      confirmed: conf.length,
      rich: conf.filter((s) => (s.act_score ?? 0) > 0 && !s.structural).length,
      cheap: conf.filter((s) => (s.act_score ?? 0) < 0 && !s.structural).length,
      structural: inFam.filter((s) => s.structural).length,
      agree: inFam.filter((s) => s.act_score !== 0).length,
    }
  }, [rows, family])

  // As-of 1-month spread curve vs its smooth and PCA fits.
  const spreadRefs = live?.tenors ?? data?.refs
  const spreadLabels = useMemo(() => (spreadRefs ? spreadRefs.slice(0, -1).map((r, j) => `${r}/${spreadRefs[j + 1]}`) : []), [spreadRefs])
  const buildSpreadCurve = useCallback(
    (t: Theme) => {
      if (!data) return { data: [] }
      const lc = live?.spread_curve
      const { actual, smooth, pca } = lc ?? data.spread_curve
      const d = actual.map((v, j) => (v === null ? null : v - smooth[j]))
      return {
        data: [
          { type: "bar", name: "Actual − smooth (rhs)", x: spreadLabels, y: d, yaxis: "y2", marker: { color: d.map((r) => t.c((r ?? 0) > 0 ? "var(--down)" : "var(--up)", 0.55)) }, hovertemplate: "%{y:.3f}" },
          ...(lc
            ? [{ type: "scatter", mode: "lines", name: "Last settle", x: spreadLabels, y: data.spread_curve.actual, line: { color: t.c("var(--muted-foreground)", 0.7), width: 1, dash: "dot" }, hovertemplate: "%{y:.3f}" }]
            : []),
          { type: "scatter", mode: "lines+markers", name: lc ? "1M spread · live" : "1M spread", x: spreadLabels, y: actual, connectgaps: false, line: { color: t.c("var(--foreground)"), width: 2 }, marker: { size: 4 }, hovertemplate: "%{y:.3f}" },
          { type: "scatter", mode: "lines", name: data.method === "whittaker" ? `Smooth (λ ${data.lam})` : "Nelson–Siegel", x: spreadLabels, y: smooth, line: { color: t.c("var(--chart-3)"), width: 1.75 }, hovertemplate: "%{y:.3f}" },
          { type: "scatter", mode: "lines", name: "PCA fit", x: spreadLabels, y: pca, line: { color: t.c("var(--chart-2)"), width: 1.25, dash: "dash" }, hovertemplate: "%{y:.3f}" },
        ] as Data[],
        layout: {
          xaxis: { type: "category", tickangle: -45 },
          yaxis2: { overlaying: "y", side: "right", showgrid: false, zeroline: true, zerolinecolor: t.c("var(--muted-foreground)", 0.5), tickfont: { size: 10, color: t.c("var(--muted-foreground)") } },
          margin: { l: 44, r: 44, t: 26, b: 64 },
        } as Partial<Layout>,
      }
    },
    [data, live, spreadLabels],
  )

  // PCA z vs smooth z for the family shown: agreement plot.
  const buildAgreement = useCallback(
    (t: Theme) => {
      if (!data) return { data: [] }
      const fam = FAMILIES.find((f) => f.id === family)!
      const pts = rows.filter((s) => fam.match(s.strategy) && s.act_pz !== null && s.act_sz !== null)
      const lim = Math.max(3, ...pts.map((s) => Math.max(Math.abs(s.act_pz!), Math.abs(s.act_sz!)))) * 1.05
      const th = data.threshold
      const corner = (sx: number, sy: number, color: string) => ({
        type: "rect",
        xref: "x",
        yref: "y",
        x0: sx * th,
        x1: sx * lim,
        y0: sy * th,
        y1: sy * lim,
        fillcolor: t.c(color, 0.08),
        line: { width: 0 },
        layer: "below",
      })
      const group = (name: string, sel: (s: Row) => boolean, color: string, size: number, symbol = "circle") => {
        const g = pts.filter(sel)
        return {
          type: "scatter",
          mode: "markers",
          name: `${name} (${g.length})`,
          x: g.map((s) => s.act_pz),
          y: g.map((s) => s.act_sz),
          text: g.map((s) => `${s.gd} ${s.rd}`),
          marker: { color: t.c(color, 0.85), size, symbol, line: { width: 0 } },
          hovertemplate: "%{text}<br>PCA z %{x:.2f} · smooth z %{y:.2f}<extra></extra>",
        } as Data
      }
      return {
        data: [
          group("Other", (s) => !s.act_confirmed && !s.structural, "var(--muted-foreground)", 5),
          group("Structural", (s) => s.structural, "var(--chart-4)", 7, "diamond"),
          group("Confirmed kink", (s) => s.act_confirmed && !s.structural, "var(--chart-1)", 9),
        ],
        layout: {
          hovermode: "closest",
          shapes: [corner(1, 1, "var(--down)"), corner(-1, -1, "var(--up)")],
          xaxis: { title: { text: "PCA z", font: { size: 10 } }, range: [-lim, lim], zeroline: true },
          yaxis: { title: { text: "Smooth z", font: { size: 10 } }, range: [-lim, lim], zeroline: true },
          margin: { l: 48, r: 12, t: 26, b: 40 },
        } as Partial<Layout>,
      }
    },
    [data, rows, family],
  )

  const series = useMemo(() => {
    if (!data || !selected) return null
    const w = slotWeights(selected, data.slots.length)
    const value = data.levels.map((x) => dot(w, x))
    const pcaFair = data.pca_fitted.map((x) => dot(w, x))
    const smoothFair = data.smooth_fitted.map((x) => dot(w, x))
    return {
      value,
      pcaFair,
      smoothFair,
      zPca: zSeries(value.map((v, i) => v - pcaFair[i]), false),
      zSmooth: zSeries(value.map((v, i) => v - smoothFair[i]), true),
    }
  }, [data, selected])

  // The live point sits at today's date after the window's last settlement.
  const liveX = useMemo(() => {
    const d = new Date()
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
  }, [])
  const lv = selected?.lv ?? null
  const liveMarker = (t: Theme, name: string, y: number | null, color: string) =>
    ({
      type: "scatter",
      mode: "markers",
      name,
      x: [liveX],
      y: [y],
      marker: { color: t.c(color), size: 10, symbol: "star", line: { color: t.c("var(--background)"), width: 1 } },
      hovertemplate: "%{y:.3f}",
    }) as Data

  const buildDetail = useCallback(
    (t: Theme) => {
      if (!data || !series) return { data: [] }
      return {
        data: [
          { type: "scatter", mode: "lines", name: "Value", x: data.dates, y: series.value, line: { color: t.c("var(--foreground)"), width: 1.75 }, hovertemplate: "%{y:.3f}" },
          { type: "scatter", mode: "lines", name: "PCA fair", x: data.dates, y: series.pcaFair, line: { color: t.c("var(--chart-2)"), width: 1.25, dash: "dash" }, hovertemplate: "%{y:.3f}" },
          { type: "scatter", mode: "lines", name: "Smooth fair", x: data.dates, y: series.smoothFair, line: { color: t.c("var(--chart-3)"), width: 1.25 }, hovertemplate: "%{y:.3f}" },
          ...(lv
            ? [
                liveMarker(t, "Live", lv.value, "var(--foreground)"),
                liveMarker(t, "Live PCA fair", lv.pca_fair, "var(--chart-2)"),
                liveMarker(t, "Live smooth fair", lv.smooth_fair, "var(--chart-3)"),
              ]
            : []),
        ] as Data[],
        layout: { xaxis: { type: "date", hoverformat: "%a %d %b %Y" } } as Partial<Layout>,
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, series, lv],
  )

  const buildZ = useCallback(
    (t: Theme) => {
      if (!data || !series) return { data: [] }
      const th = data.threshold
      const line = (y: number) => ({ type: "line", xref: "paper", yref: "y", x0: 0, x1: 1, y0: y, y1: y, line: { color: t.c("var(--muted-foreground)", 0.7), width: 1, dash: "dash" } })
      return {
        data: [
          { type: "scatter", mode: "lines", name: "PCA z", x: data.dates, y: series.zPca, line: { color: t.c("var(--chart-2)"), width: 1.5 }, hovertemplate: "%{y:.2f}" },
          { type: "scatter", mode: "lines", name: "Smooth z", x: data.dates, y: series.zSmooth, line: { color: t.c("var(--chart-3)"), width: 1.5 }, hovertemplate: "%{y:.2f}" },
          ...(lv ? [liveMarker(t, "Live PCA z", lv.pca_z, "var(--chart-2)"), liveMarker(t, "Live smooth z", lv.smooth_z, "var(--chart-3)")] : []),
        ] as Data[],
        layout: { shapes: [line(th), line(-th)], xaxis: { type: "date", hoverformat: "%a %d %b %Y" }, yaxis: { zeroline: true } } as Partial<Layout>,
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, series, lv],
  )

  // Kink map: z of every 1M fly's distance from the smooth curve, through the window.
  const buildMap = useCallback(
    (t: Theme) => {
      if (!data) return { data: [] }
      const n = data.slots.length
      const rows: number[][] = []
      const labels: string[] = []
      for (let p = 0; p + 2 < n; p++) {
        const r = data.levels.map((x, i) => x[p] - 2 * x[p + 1] + x[p + 2] - (data.smooth_fitted[i][p] - 2 * data.smooth_fitted[i][p + 1] + data.smooth_fitted[i][p + 2]))
        rows.push(zSeries(r, true))
        labels.push(`${data.refs[p]}-${data.refs[p + 1]}-${data.refs[p + 2]}`)
      }
      return {
        data: [
          {
            type: "heatmap",
            x: data.dates,
            y: labels,
            z: rows,
            zmin: -3,
            zmax: 3,
            colorscale: [
              [0, t.c("var(--up)")],
              [0.5, t.c("var(--background)")],
              [1, t.c("var(--down)")],
            ],
            colorbar: { thickness: 8, tickfont: { size: 9, color: t.c("var(--muted-foreground)") } },
            hovertemplate: "%{y}<br>%{x|%d %b %Y}<br>z %{z:.2f}<extra></extra>",
          },
        ] as Data[],
        layout: { hovermode: "closest", xaxis: { type: "date" }, yaxis: { type: "category", autorange: "reversed", tickfont: { size: 9 } }, margin: { l: 96, r: 12, t: 10, b: 30 } } as Partial<Layout>,
      }
    },
    [data],
  )

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-auto p-3">
      {/* Controls */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Segmented label="Product" value={query.product} options={products.map((p) => ({ id: p.root as CurveLab2Product, label: p.label }))} onChange={(v) => set("product", v)} />
        <Field label="Prices">
          <Segmented
            label="Prices"
            value={isLive ? "live" : "settle"}
            options={[
              { id: "settle", label: "Settle", hint: "Score the last settlement in the window" },
              { id: "live", label: "Live", hint: "Score the live Lightstreamer curve against the settlement-fitted models" },
            ]}
            onChange={(v) =>
              setQuery((q) => {
                const next = { ...q, live: v === "live", asof: v === "live" ? "" : q.asof }
                try {
                  localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
                } catch {
                  /* storage unavailable */
                }
                return next
              })
            }
          />
          {isLive && (
            <select className={fieldClass} value={pollSec} onChange={(e) => setPollSec(Number(e.target.value))} title="Refresh interval">
              {POLL_OPTIONS.map((p) => (
                <option key={p} value={p}>
                  every {p}s
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="As of">
          <input type="date" className={fieldClass} value={query.asof ?? ""} max={lastDay} disabled={isLive} title={isLive ? "Live scores against the latest window" : undefined} onChange={(e) => set("asof", e.target.value)} />
          {query.asof && (
            <button type="button" className="text-[11px] underline-offset-2 hover:underline" onClick={() => set("asof", "")}>
              latest
            </button>
          )}
        </Field>
        <Field label="Window">
          <select className={fieldClass} value={query.window} onChange={(e) => set("window", Number(e.target.value))}>
            {[60, 120, 250, 500, 750].map((w) => (
              <option key={w} value={w}>
                {w} days
              </option>
            ))}
          </select>
        </Field>
        <Field label="PCA factors">
          <Segmented label="Factors" value={query.factors} options={[2, 3, 4, 5].map((k) => ({ id: k, label: String(k) }))} onChange={(v) => set("factors", v)} />
        </Field>
        <Field label="PCA on">
          <Segmented
            label="Basis"
            value={query.basis}
            options={[
              { id: "changes" as PcaBasis, label: "Changes", hint: "Covariance of daily changes: the curve's risk factors" },
              { id: "levels" as PcaBasis, label: "Levels", hint: "Covariance of levels: factors of the curve's shape over the window" },
            ]}
            onChange={(v) => set("basis", v)}
          />
        </Field>
        <Field label="Curve">
          <select className={fieldClass} value={query.first_slot} onChange={(e) => set("first_slot", Number(e.target.value))} title="c2 leaves the expiring front month out">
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
        <Field label="Smooth fit">
          <Segmented
            label="Smoother"
            value={query.method}
            options={[
              { id: "whittaker" as SmoothMethod, label: "Spline", hint: "Penalised (Whittaker) smoother on the 1M spread curve: removes local bends, keeps the broad shape" },
              { id: "nelson-siegel" as SmoothMethod, label: "Nelson–Siegel", hint: "Level + slope + hump against months out: coarser, best on long curves" },
            ]}
            onChange={(v) => set("method", v)}
          />
          <select className={fieldClass} value={query.lam} disabled={query.method !== "whittaker"} onChange={(e) => set("lam", Number(e.target.value))} title="Smoothing penalty λ: higher is stiffer">
            {[2, 5, 10, 25, 100].map((l) => (
              <option key={l} value={l}>
                λ {l}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Both |z| ≥">
          <Segmented label="Threshold" value={query.threshold} options={[1, 1.5, 2, 2.5].map((k) => ({ id: k, label: String(k) }))} onChange={(v) => set("threshold", v)} />
        </Field>
        <span className="text-xs text-muted-foreground">
          {loading ? "Fitting…" : data ? `${data.product_label} · fit to ${data.asof} · ${data.dates.length} days · PCA explains ${pct(data.explained, 2)}` : ""}
        </span>
      </div>
      {res.error && res.key === key && <div className="rounded-md border border-panel-error px-3 py-2 text-xs text-destructive">{res.error}</div>}
      {isLive && live && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-md border border-border bg-card px-3 py-1.5 text-xs">
          <span className="flex items-center gap-1.5 font-semibold">
            <span className={`inline-block size-2 rounded-full ${live.error ? "bg-destructive" : (live.quote_age ?? Infinity) > STALE_AFTER ? "bg-amber-500" : "bg-emerald-500"}`} />
            LIVE
          </span>
          {live.error ? (
            <span className="text-destructive">{live.error}</span>
          ) : (
            <>
              <span className="text-muted-foreground">
                {live.coverage}/{live.tenors.length} slots priced ({live.tenors.filter((_, j) => live.source?.[j]).join(" ") || "none"})
              </span>
              <span className={(live.quote_age ?? Infinity) > STALE_AFTER ? "text-amber-600" : "text-muted-foreground"}>
                newest quote {live.quote_age == null ? "–" : live.quote_age < 90 ? `${Math.round(live.quote_age)}s` : `${Math.round(live.quote_age / 60)}m`} ago
                {(live.quote_age ?? 0) > STALE_AFTER ? " · stale (market closed?)" : ""}
              </span>
              <span className="text-muted-foreground">{Object.keys(live.structures ?? {}).length} structures scored live</span>
              {live.rolled && <span className="text-amber-600">slots rolled since the last settlement · Move σ off</span>}
            </>
          )}
          <span className="ml-auto text-muted-foreground">{lastPoll ? `refreshed ${new Date(lastPoll).toLocaleTimeString()}` : ""}</span>
        </div>
      )}

      {data && (
        <>
          <div className="flex flex-wrap gap-2">
            {[
              [isLive ? "Live kinks" : "Confirmed kinks", String(counts.confirmed), `of ${counts.total} ${FAMILIES.find((f) => f.id === family)!.label.toLowerCase()}${isLive ? " priced live" : ""}`],
              ["Rich", String(counts.rich), "tradeable, both z > +thr"],
              ["Cheap", String(counts.cheap), "tradeable, both z < −thr"],
              ["Structural", String(counts.structural), "persistence ≥ 1: usual kinks"],
              ["Models agree on sign", pct(counts.total ? counts.agree / counts.total : null, 0), "of structures shown"],
            ].map(([k, v, h]) => (
              <div key={k} className="flex min-w-32 flex-col gap-0.5 rounded-md border border-border bg-card px-3 py-1.5">
                <span className="text-[10px] tracking-wide text-muted-foreground uppercase">{k}</span>
                <span className="text-base leading-tight font-semibold tabular-nums">{v}</span>
                <span className="text-[10px] text-muted-foreground">{h}</span>
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
            <ChartPanel title={`1M spread curve vs smooth and PCA fits · ${live?.spread_curve ? "live" : data.asof}`} height={270} build={buildSpreadCurve} revision={`${rev}|${isLive}`} />
            <ChartPanel title={`Agreement${isLive ? " (live)" : ""} · PCA z vs smooth z · shaded = confirmed (both |z| ≥ ${data.threshold}, same sign)`} height={270} build={buildAgreement} revision={`${rev}|${family}|${data.threshold}|${isLive}`} />
          </div>

          <div className="grid grid-cols-1 gap-3 xl:grid-cols-5">
            <Panel kind="kink-scanner" className="h-[520px] xl:col-span-3">
              <PanelHeader>
                <PanelTitle>Kink scanner</PanelTitle>
                <span className="text-muted-foreground">· score = smaller |z|, signed · &gt; 0 rich, &lt; 0 cheap</span>
                <PanelActions className="gap-2">
                  <Segmented
                    label="Show"
                    value={show}
                    options={[
                      { id: "confirmed" as Show, label: "Confirmed", hint: "Both models past the threshold, same sign" },
                      { id: "tradeable" as Show, label: "Ex-structural", hint: "Confirmed, and not a kink that is usually there" },
                      { id: "all" as Show, label: "All" },
                    ]}
                    onChange={setShow}
                  />
                  <Segmented label="Structures" value={family} options={FAMILIES.map((f) => ({ id: f.id, label: f.label }))} onChange={setFamily} />
                </PanelActions>
              </PanelHeader>
              <PanelContent className="min-h-0 flex-1">
                <DataGrid
                  store={store}
                  columns={cols}
                  preset="watchlist"
                  label="Kink scanner"
                  filter={filter}
                  sort={sort}
                  onSortChange={setSort}
                  focusedRowId={selected?.id ?? null}
                  onRowActivate={(row) => setSelectedId(row.id)}
                  onFocusedRowChange={(id) => id && setSelectedId(id)}
                  getRowProps={(row) => (row.id === selected?.id ? { className: "bg-accent/40" } : undefined)}
                  emptyState={<div className="p-4 text-xs text-muted-foreground">No confirmed kinks at this threshold. Lower it, or show all.</div>}
                />
              </PanelContent>
            </Panel>

            <div className="flex min-w-0 flex-col gap-3 xl:col-span-2">
              {selected && series ? (
                <>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                    <span className="font-semibold">{selected.gd}</span>
                    <span className="text-muted-foreground">{selected.rd}</span>
                    {selected.act_confirmed && !selected.structural && (
                      <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                        {isLive ? "LIVE " : ""}KINK {(selected.act_score ?? 0) > 0 ? "RICH" : "CHEAP"}
                      </span>
                    )}
                    {isLive && !lv && <span className="text-[10px] text-muted-foreground">no live price on every leg</span>}
                    {selected.structural && <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">STRUCTURAL</span>}
                    <span className="ml-auto text-muted-foreground" title="Leg weights neutral to PC1 … PC(legs − 1), first leg fixed">
                      PCA-neutral {selected.hedge ? selected.hedge.map((w) => num(w, 2)).join(" : ") : "–"}
                    </span>
                  </div>
                  <div className="grid grid-cols-4 gap-2 text-xs">
                    {[
                      [isLive ? "PCA z live" : "PCA z", num(selected.act_pz, 2)],
                      [isLive ? "Smooth z live" : "Smooth z", num(selected.act_sz, 2)],
                      ["Dist / usual", `${num(lv ? lv.dist : selected.dist)} / ${num(selected.dist_mean)}`],
                      ["Half-life", `${num(selected.pca_half_life, 1)} / ${num(selected.smooth_half_life, 1)} d`],
                    ].map(([k, v]) => (
                      <div key={k} className="rounded-md border border-border bg-card px-2 py-1">
                        <div className="text-[10px] text-muted-foreground uppercase">{k}</div>
                        <div className="font-semibold tabular-nums">{v}</div>
                      </div>
                    ))}
                  </div>
                  <ChartPanel title={`${selected.gd}: value vs PCA fair and smooth fair${lv ? " · ★ live" : ""}`} height={190} build={buildDetail} revision={`${rev}|${selected.id}|${isLive}`} />
                  <ChartPanel title={`${selected.gd}: both residuals as z · ±${data.threshold} dashed${lv ? " · ★ live" : ""}`} height={190} build={buildZ} revision={`${rev}|${selected.id}|${data.threshold}|${isLive}`} />
                </>
              ) : (
                <div className="rounded-md border border-dashed border-border p-4 text-xs text-muted-foreground">Pick a structure in the scanner.</div>
              )}
            </div>
          </div>

          <ChartPanel title="Kink map · 1M flies, z of distance from the smooth curve (red rich, green cheap)" height={Math.max(240, 16 * (data.slots.length - 2) + 50)} build={buildMap} revision={rev} />

          <p className="text-[11px] leading-relaxed text-muted-foreground">
            Two independent fair values. PCA: each day's curve projected onto the first {data.factors} factors of the {data.basis === "changes" ? "daily-change" : "level"} covariance; its residual has zero
            mean over the window. Smooth: {data.method === "whittaker" ? `a penalised fit (λ ${data.lam}, 2nd-difference penalty) of each day's 1-month spread curve, rebuilt into levels` : "a Nelson–Siegel fit of each day's levels against months out"}; the distance of a
            structure from it is compared with its own window mean (smooth z), so a kink that is always there does not read as a signal. Persistence = |mean distance| / sd: ≥ 1 is
            structural (Dec contracts, strip boundaries) — do not fade it on z alone. Models are fitted on settlements (in-sample z over the window). Live: the feed curve is built from
            1-month spread mids (best of direct and implied) anchored on the first priced outright, projected onto the PCA factors using the priced slots, smoothed with unpriced spreads
            weighted out, and scored with each structure's window z-scale. Structures need a live price on every leg.
          </p>
        </>
      )}
    </div>
  )
}
