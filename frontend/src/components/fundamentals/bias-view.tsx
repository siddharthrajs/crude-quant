import { Fragment, useCallback, useEffect, useState } from "react"
import { ChevronRight } from "lucide-react"
import { Panel, PanelActions, PanelContent, PanelHeader, PanelTitle } from "@/components/ui/panel"
import { CONVICTIONS, fmtDay, getBias, useRunPush, type BiasDirection, type BiasResponse, type BiasRow, type Conviction } from "@/lib/fnd-api"
import { cn } from "@/lib/utils"

// The fundamental bias table: for a fixed set of crude spreads and product cracks, the direction the latest Platts
// reports point to and how strongly. Written by the pipeline's last step (python -m app.fundamentals.bias) as one
// JSON file per day; this view shows the newest, marks what moved since the previous table, and refetches on focus,
// every minute and when a scenario run lands, so a new file shows without a reload.

const DIR_CLASS: Record<BiasDirection, string> = {
  bullish: "text-up",
  bearish: "text-down",
  neutral: "text-muted-foreground",
  conditional: "text-foreground",
}
const DIR_DOT: Record<BiasDirection, string> = {
  bullish: "bg-up",
  bearish: "bg-down",
  neutral: "bg-muted-foreground",
  conditional: "bg-muted-foreground/50",
}
const CONV_LABEL: Record<Conviction, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  "very-high": "Very high",
}

function ConvictionMeter({ value }: { value: Conviction }) {
  const n = CONVICTIONS.indexOf(value) + 1
  return (
    <span className="inline-flex items-center gap-2">
      <span className="flex gap-0.5" aria-hidden>
        {CONVICTIONS.map((c, i) => (
          <span key={c} className={cn("h-2.5 w-1.5 rounded-[1px]", i < n ? "bg-foreground/70" : "bg-muted")} />
        ))}
      </span>
      <span>{CONV_LABEL[value] ?? value}</span>
    </span>
  )
}

function change(row: BiasRow, prev: BiasRow | undefined): string | null {
  if (!prev) return null
  const parts: string[] = []
  if (prev.direction !== row.direction) parts.push(`was ${prev.direction}`)
  // A table written on an older conviction scale is not compared on conviction.
  if (prev.conviction !== row.conviction && CONVICTIONS.includes(prev.conviction)) {
    const up = CONVICTIONS.indexOf(row.conviction) > CONVICTIONS.indexOf(prev.conviction)
    parts.push(`conviction ${up ? "up" : "down"} from ${CONV_LABEL[prev.conviction].toLowerCase()}`)
  }
  return parts.length ? parts.join(", ") : null
}

export function BiasView() {
  const [data, setData] = useState<BiasResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState<Set<string>>(new Set())

  const load = useCallback((signal?: AbortSignal) => {
    getBias(null, signal)
      .then((d) => {
        setData(d)
        setError(null)
      })
      .catch((e: Error) => {
        if (e.name !== "AbortError") setError(e.message)
      })
  }, [])

  useEffect(() => {
    const ctl = new AbortController()
    load(ctl.signal)
    const timer = setInterval(() => load(), 60_000)
    const onFocus = () => load()
    window.addEventListener("focus", onFocus)
    return () => {
      ctl.abort()
      clearInterval(timer)
      window.removeEventListener("focus", onFocus)
    }
  }, [load])
  useRunPush(() => load())

  const table = data?.table ?? null
  const prevRows = new Map((data?.prev?.rows ?? []).map((r) => [r.key, r]))
  const toggle = (k: string) =>
    setOpen((s) => {
      const n = new Set(s)
      if (n.has(k)) n.delete(k)
      else n.add(k)
      return n
    })

  return (
    <div className="flex h-full min-h-0 flex-col p-2">
      <Panel kind="bias" className="min-h-0 flex-1">
        <PanelHeader>
          <PanelTitle>Fundamental bias</PanelTitle>
          <PanelActions>
            <span className="text-xs text-muted-foreground">
              {table ? `as of ${fmtDay(table.as_of)}${data?.prev ? ` · vs ${fmtDay(data.prev.as_of)}` : ""}` : ""}
            </span>
          </PanelActions>
        </PanelHeader>
        <PanelContent className="min-h-0 flex-1 overflow-auto">
          {error && <div className="p-4 text-sm text-destructive">Could not load the bias table: {error}</div>}
          {!error && data && !table && (
            <div className="p-4 text-sm text-muted-foreground">
              No bias table yet. Run <code>python -m app.fundamentals.bias build</code> and write the table as in{" "}
              <code>app/fundamentals/prompts/bias_table.md</code>.
            </div>
          )}
          {table && (
            <div className="mx-auto max-w-5xl px-4 py-3">
              <p className="mb-3 text-sm text-muted-foreground">{table.summary}</p>
              <table className="w-full border-collapse text-sm">
                <thead>
                  <tr className="border-b border-border text-left">
                    <th className="w-6" />
                    <th className="py-2 pr-4 font-semibold">Instrument</th>
                    <th className="py-2 pr-4 font-semibold">Fundamental bias</th>
                    <th className="py-2 pr-2 font-semibold">Conviction</th>
                  </tr>
                </thead>
                <tbody>
                  {table.rows.map((r, i) => {
                    const isOpen = open.has(r.key)
                    const moved = change(r, prevRows.get(r.key))
                    const newGroup = r.group && r.group !== table.rows[i - 1]?.group
                    return (
                      <Fragment key={r.key}>
                        {newGroup && (
                          <tr>
                            <td />
                            <td colSpan={3} className="pt-4 pb-1 text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">
                              {r.group}
                            </td>
                          </tr>
                        )}
                        <tr
                          className="cursor-pointer border-b border-border/60 hover:bg-muted/40"
                          onClick={() => toggle(r.key)}
                          aria-expanded={isOpen}
                        >
                          <td className="py-2.5 pl-1 align-top text-muted-foreground">
                            <ChevronRight className={cn("size-4 transition-transform", isOpen && "rotate-90")} />
                          </td>
                          <td className="py-2.5 pr-4 align-top font-medium whitespace-nowrap">{r.instrument}</td>
                          <td className="py-2.5 pr-4 align-top">
                            <span className={cn("inline-flex items-center gap-2", DIR_CLASS[r.direction])}>
                              <span className={cn("size-2 shrink-0 rounded-full", DIR_DOT[r.direction])} />
                              {r.bias}
                            </span>
                            {moved && <span className="ml-2 text-xs text-muted-foreground">({moved})</span>}
                          </td>
                          <td className="py-2.5 pr-2 align-top whitespace-nowrap">
                            <ConvictionMeter value={r.conviction} />
                          </td>
                        </tr>
                        {isOpen && (
                          <tr className="border-b border-border/60 bg-muted/20">
                            <td />
                            <td colSpan={3} className="py-3 pr-4 text-[13px]">
                              <p className="mb-2">{r.rationale}</p>
                              <ul className="mb-2 list-disc space-y-1 pl-5 text-muted-foreground">
                                {r.drivers.map((d) => (
                                  <li key={d}>{d}</li>
                                ))}
                              </ul>
                              {r.risks && (
                                <p className="text-xs">
                                  <span className="font-semibold">Flips if: </span>
                                  {r.risks}
                                </p>
                              )}
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    )
                  })}
                </tbody>
              </table>
              <p className="mt-3 text-xs text-muted-foreground">Sources: {table.sources.join(" · ")}</p>
            </div>
          )}
        </PanelContent>
      </Panel>
    </div>
  )
}
