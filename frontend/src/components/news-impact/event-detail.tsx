import { useCallback, useEffect, useState } from "react"
import type { Data, Layout, Shape } from "plotly.js"
import { Badge } from "@/components/ui/badge"
import { PanelContent, PanelHeader, PanelTitle } from "@/components/ui/panel"
import { Plot, type Theme } from "@/components/strategy-lab/plot"
import { useAuth } from "@/hooks/use-auth"
import { CATEGORY_LABEL, cleanTitle, fmtUtc, getNiEvent, type NiEventDetail } from "@/lib/news-impact-api"
import { cn } from "@/lib/utils"

// One burst: the front contract's price and volume second by second around the onset (t = 0), the headlines
// matched to it (solid markers, at the second FinancialJuice stamped them) and every other headline nearby (faded),
// then the matched headlines as a list.

const signed = (v: number, d = 0) => `${v > 0 ? "+" : ""}${v.toFixed(d)}`

function Stat({ label, value, tone }: { label: string; value: string; tone?: "up" | "down" }) {
  return (
    <div className="flex flex-col">
      <span className="text-[10px] uppercase tracking-wide text-muted-foreground">{label}</span>
      <span className={cn("text-sm font-semibold tabular-nums", tone === "up" && "text-emerald-400", tone === "down" && "text-red-400")}>{value}</span>
    </div>
  )
}

export function EventDetail({ eventId }: { eventId: number }) {
  const { token } = useAuth()
  const [ev, setEv] = useState<NiEventDetail | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!token) return
    // Keyed by event id in the parent, so a different burst is a fresh mount: no state to reset here.
    const ac = new AbortController()
    getNiEvent(token, eventId, ac.signal)
      .then(setEv)
      .catch((e: unknown) => !(e instanceof DOMException && e.name === "AbortError") && setError(e instanceof Error ? e.message : "Could not load the burst"))
    return () => ac.abort()
  }, [token, eventId])

  const build = useCallback(
    (t: Theme): { data: Data[]; layout: Partial<Layout> } => {
      if (!ev?.trace) return { data: [], layout: {} }
      const { t: x, px, vol, net } = ev.trace
      const lo = Math.min(...px)
      const hi = Math.max(...px)
      const top = hi + (hi - lo || 0.1) * 0.12
      const matched = new Set(ev.headlines.map((h) => h.id))
      const marker = (h: { title: string; category: string; kind: string }, off: number) =>
        `${off >= 0 ? "+" : ""}${off}s · ${CATEGORY_LABEL[h.category] ?? h.category}${h.kind === "calendar" ? " · print" : ""}<br>${cleanTitle(h.title).replace(/(.{70}\S*)\s/g, "$1<br>")}`
      const others = ev.nearby.filter((h) => !matched.has(h.id))
      const shapes: Partial<Shape>[] = [
        { type: "line", x0: 0, x1: 0, yref: "paper", y0: 0, y1: 1, line: { color: t.c("var(--foreground)", 0.5), width: 1, dash: "dot" } },
        ...ev.headlines.map((h) => ({
          type: "line" as const,
          x0: h.lag_s,
          x1: h.lag_s,
          yref: "paper" as const,
          y0: 0,
          y1: 1,
          line: { color: t.c(h.is_primary ? "var(--chart-2)" : "var(--chart-4)", h.is_primary ? 0.9 : 0.45), width: h.is_primary ? 1.5 : 1 },
        })),
      ]
      return {
        data: [
          {
            type: "bar",
            name: "Volume",
            x,
            y: vol,
            yaxis: "y2",
            marker: { color: net.map((n) => t.c(n > 0 ? "var(--chart-2)" : n < 0 ? "var(--destructive)" : "var(--muted-foreground)", 0.45)) },
            hovertemplate: "%{x}s · %{y} lots<extra></extra>",
          },
          { type: "scatter", mode: "lines", name: ev.contract, x, y: px, line: { color: t.c("var(--chart-1)"), width: 1.6, shape: "hv" }, hovertemplate: "%{x}s · %{y:.2f}<extra></extra>" },
          {
            type: "scatter",
            mode: "markers",
            name: "Matched headlines",
            x: ev.headlines.map((h) => h.lag_s),
            y: ev.headlines.map(() => top),
            text: ev.headlines.map((h) => marker(h, h.lag_s)),
            hovertemplate: "%{text}<extra></extra>",
            marker: { symbol: "triangle-down", size: ev.headlines.map((h) => (h.is_primary ? 13 : 9)), color: ev.headlines.map((h) => t.c(h.is_primary ? "var(--chart-2)" : "var(--chart-4)")) },
          },
          {
            type: "scatter",
            mode: "markers",
            name: "Other headlines",
            x: others.map((h) => h.offset_s),
            y: others.map(() => top),
            text: others.map((h) => marker(h, h.offset_s)),
            hovertemplate: "%{text}<extra></extra>",
            marker: { symbol: "triangle-down", size: 7, color: t.c("var(--muted-foreground)", 0.5) },
          },
        ],
        layout: {
          margin: { l: 48, r: 40, t: 24, b: 30 },
          hovermode: "closest",
          showlegend: false,
          bargap: 0,
          shapes,
          xaxis: { title: { text: "Seconds from burst onset (UTC)", font: { size: 10 } }, zeroline: false },
          yaxis: { title: { text: "Price", font: { size: 10 } }, range: [lo - (hi - lo || 0.1) * 0.05, top + (hi - lo || 0.1) * 0.08] },
          yaxis2: { overlaying: "y", side: "right", showgrid: false, rangemode: "tozero", title: { text: "Lots / s", font: { size: 10 } } },
        },
      }
    },
    [ev],
  )

  if (error) return <div className="p-3 text-xs text-destructive">{error}</div>
  if (!ev) return <div className="p-3 text-xs text-muted-foreground">Loading…</div>

  const up = ev.peak_ticks > 0
  return (
    <div className="flex h-full min-h-0 flex-col">
      <PanelHeader>
        <PanelTitle>
          {ev.contract} · {fmtUtc(ev.onset)} UTC
        </PanelTitle>
        {ev.scheduled && <Badge variant="secondary">scheduled print</Badge>}
      </PanelHeader>
      <PanelContent className="flex min-h-0 flex-1 flex-col gap-2 p-2">
        <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
          <Stat label="Peak move" value={`${signed(ev.peak_ticks)} t`} tone={up ? "up" : "down"} />
          <Stat label="After 60 s" value={`${signed(ev.move_ticks)} t`} tone={ev.move_ticks > 0 ? "up" : ev.move_ticks < 0 ? "down" : undefined} />
          <Stat label="Range 60 s" value={`${ev.range_ticks.toFixed(0)} t`} />
          <Stat label="Volume 60 s" value={ev.volume.toLocaleString()} />
          <Stat label="Net aggressor" value={signed(ev.net_aggr)} tone={ev.net_aggr > 0 ? "up" : ev.net_aggr < 0 ? "down" : undefined} />
          <Stat label="Range / volume vs normal" value={`${ev.range_ratio.toFixed(0)}× / ${ev.vol_ratio.toFixed(0)}×`} />
        </div>
        <div className="h-72 shrink-0">
          {ev.trace ? <Plot build={build} revision={`ev-${ev.id}`} /> : <div className="p-3 text-xs text-muted-foreground">This day’s trades are not cached.</div>}
        </div>
        <div className="min-h-0 flex-1 overflow-auto">
          <div className="mb-1 text-[10px] uppercase tracking-wide text-muted-foreground">
            Headlines published {ev.headlines.length ? "after the onset" : "— none in the window"} · FinancialJuice trails the market ~38 s
          </div>
          <ul className="flex flex-col gap-1">
            {ev.headlines.map((h) => (
              <li key={h.id} className={cn("flex items-start gap-2 rounded border border-border px-2 py-1 text-xs", h.is_primary && "border-chart-2/60 bg-accent/30")}>
                <span className="w-12 shrink-0 tabular-nums text-muted-foreground">{signed(h.lag_s)}s</span>
                <Badge variant="outline" className="shrink-0">
                  {h.kind === "calendar" ? "PRINT" : (CATEGORY_LABEL[h.category] ?? h.category)}
                </Badge>
                <span className="min-w-0 flex-1">
                  {h.link ? (
                    <a href={h.link} target="_blank" rel="noreferrer" className="hover:underline">
                      {cleanTitle(h.title)}
                    </a>
                  ) : (
                    cleanTitle(h.title)
                  )}
                </span>
                <span className="w-10 shrink-0 text-right tabular-nums text-muted-foreground" title="How typical the lag is">
                  {(h.weight * 100).toFixed(0)}%
                </span>
              </li>
            ))}
          </ul>
        </div>
      </PanelContent>
    </div>
  )
}
