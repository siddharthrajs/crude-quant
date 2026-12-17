import { useCallback } from "react"
import type { Data, Layout } from "plotly.js"
import { Plot, type Theme } from "@/components/strategy-lab/plot"
import { monthStats, pathBand, type SeasonalityRow, type SeasonalityTable } from "@/lib/curve-seasonality"

// The Seasonality view's two charts: every year's path through the window with the median and middle half, and one
// calendar month year by year. `counted` says which years are in the statistics.

export type PathMode = "change" | "level"

const fmt = (v: number, signed = false) => `${signed && v > 0 ? "+" : ""}${v.toFixed(2)}`.replace("-", "−")

export function PathChart({
  table,
  mode,
  counted,
  focusYear,
  showYears,
  revision,
}: {
  table: SeasonalityTable
  mode: PathMode
  counted: (r: SeasonalityRow) => boolean
  focusYear: number | null
  /** Draw every counted year as a thin grey line; the median and band use them either way. */
  showYears: boolean
  revision: string
}) {
  const build = useCallback(
    (t: Theme): { data: Data[]; layout: Partial<Layout> } => {
      const special = (r: SeasonalityRow) => r.shift === 0 || r.year === focusYear
      const lines = table.rows
        .filter((r) => counted(r) || special(r))
        .flatMap((r) => {
          const base = mode === "change" ? r.path.base : 0
          return base === null ? [] : [{ r, x: r.path.x, y: r.path.y.map((v) => v - base) }]
        })
      const band = pathBand(lines.filter((l) => counted(l.r)))
      const line = (l: (typeof lines)[number], color: string, width: number, showlegend: boolean): Data => ({
        type: "scatter",
        mode: "lines",
        name: l.r.code,
        showlegend,
        x: l.x,
        y: l.y,
        text: l.r.path.dates,
        line: { color, width },
        hovertemplate: `${l.r.code}<br>%{text}: %{y:.2f}<extra></extra>`,
      })
      return {
        data: [
          { type: "scatter", mode: "lines", x: band.x, y: band.lo, line: { width: 0 }, showlegend: false, hoverinfo: "skip" },
          { type: "scatter", mode: "lines", name: "Middle half of years", x: band.x, y: band.hi, fill: "tonexty", fillcolor: t.c("var(--chart-2)", 0.18), line: { width: 0 }, hoverinfo: "skip" },
          ...lines.filter((l) => showYears && !special(l.r)).map((l) => line(l, t.c("var(--muted-foreground)", 0.35), 1, false)),
          { type: "scatter", mode: "lines", name: "Median", x: band.x, y: band.median, line: { color: t.c("var(--chart-2)"), width: 2 }, hovertemplate: "Median: %{y:.2f}<extra></extra>" },
          ...lines.filter((l) => special(l.r)).map((l) => line(l, t.c(l.r.shift === 0 ? "var(--chart-1)" : "var(--chart-4)"), 2, true)),
        ],
        layout: {
          hovermode: "closest",
          xaxis: { range: [0, 12], tickmode: "array", tickvals: table.columns.map((_, i) => i), ticktext: table.columns.map((c) => c.label), zeroline: false },
          yaxis: { title: { text: mode === "change" ? "change, $/bbl" : "$/bbl", font: { size: 10 } } },
        },
      }
    },
    [table, mode, counted, focusYear, showYears],
  )
  return <Plot build={build} revision={revision} />
}

export function MonthChart({ table, month, counted, revision }: { table: SeasonalityTable; month: number; counted: (r: SeasonalityRow) => boolean; revision: string }) {
  const build = useCallback(
    (t: Theme): { data: Data[]; layout: Partial<Layout> } => {
      const bars = table.rows
        .filter((r) => counted(r) || r.shift === 0)
        .flatMap((r) => {
          const c = r.cells[month]
          return c ? [{ r, c, label: `${r.year}${c.complete ? "" : "*"}` }] : []
        })
        .reverse()
      const median = monthStats(bars.filter((b) => counted(b.r) && b.c.complete).map((b) => b.c.change))?.median
      const notes = [
        median === undefined ? "" : `dashed: median ${fmt(median, true)}`,
        bars.some((b) => b.r.shift === 0) ? "paler bar: the typed contract" : "",
        bars.some((b) => !b.c.complete) ? "* still running" : "",
      ].filter(Boolean)
      return {
        data: [
          {
            type: "bar",
            x: bars.map((b) => b.label),
            y: bars.map((b) => b.c.change),
            marker: { color: bars.map((b) => t.c(b.c.change >= 0 ? "var(--up)" : "var(--down)", b.r.shift === 0 ? 0.45 : 0.9)) },
            text: bars.map(
              (b) =>
                `${b.r.code}${b.c.complete ? "" : " (month still running)"}<br>${b.c.from} → ${b.c.to}<br>${fmt(b.c.start)} → ${fmt(b.c.end)} (${fmt(b.c.change, true)})<br>furthest ${fmt(b.c.up, true)} / ${fmt(b.c.down, true)}`,
            ),
            textposition: "none",
            hovertemplate: "%{text}<extra></extra>",
          },
          {
            type: "scatter",
            mode: "lines",
            x: bars.flatMap((b) => [b.label, b.label, null]),
            y: bars.flatMap((b) => [b.c.down, b.c.up, null]),
            line: { color: t.c("var(--foreground)", 0.7), width: 1.5 },
            hoverinfo: "skip",
          },
        ],
        layout: {
          showlegend: false,
          hovermode: "closest",
          bargap: 0.35,
          xaxis: { type: "category" },
          yaxis: { title: { text: "change, $/bbl", font: { size: 10 } } },
          shapes: median === undefined ? [] : [{ type: "line", xref: "paper", yref: "y", x0: 0, x1: 1, y0: median, y1: median, line: { color: t.c("var(--chart-2)"), width: 1.5, dash: "dash" } }],
          annotations: [{ xref: "paper", yref: "paper", x: 1, y: 1, xanchor: "right", yanchor: "bottom", showarrow: false, text: notes.join(" · "), font: { size: 10, color: t.c("var(--muted-foreground)") } }],
        },
      }
    },
    [table, month, counted],
  )
  return <Plot build={build} revision={revision} />
}
