import { useEffect, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { PanelContent, PanelHeader, PanelTitle } from "@/components/ui/panel"
import { useAuth } from "@/hooks/use-auth"
import { CATEGORY_LABEL, cleanTitle, fmtUtc, getNiEvent, type NiEventDetail } from "@/lib/news-impact-api"
import { cn } from "@/lib/utils"

// One burst: its move, range and volume around the onset, then the headlines matched to it as a list.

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
