import { useEffect, useMemo, useState } from "react"
import { DataGrid, type ColumnDef } from "@/components/ui/data-grid"
import { Button } from "@/components/ui/button"
import { Panel, PanelActions, PanelContent, PanelHeader, PanelTitle } from "@/components/ui/panel"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useAuth } from "@/hooks/use-auth"
import { CATEGORY_LABEL, cleanTitle, fmtUtc, getNiEvents, type NiEvent, type NiProduct } from "@/lib/news-impact-api"
import { createRowStore } from "@/lib/row-store"
import { cn } from "@/lib/utils"
import { EventDetail } from "./event-detail"

// Every burst, newest first, with the headline it is pinned on; picking one opens its chart. Filters: product,
// a minimum score, only bursts with a relevant (oil / geo) headline, and a term (set from the Keywords view).

type Row = NiEvent & { key: string }
type ProductFilter = NiProduct | "all"
const SCORES = [0, 7, 9, 11] as const

const COLUMNS: ColumnDef<Row>[] = [
  { key: "onset", header: "Onset (UTC)", width: 108, frozen: "left", flash: false, accessor: (r) => r.onset, format: (v) => fmtUtc(String(v)) },
  { key: "contract", header: "Contract", width: 64, flash: false, accessor: (r) => r.contract },
  {
    key: "peak",
    header: "Peak t",
    width: 60,
    numeric: true,
    flash: false,
    accessor: (r) => r.peak_ticks,
    cell: ({ row }) => <span className={row.peak_ticks > 0 ? "text-emerald-400" : "text-red-400"}>{`${row.peak_ticks > 0 ? "▲ " : "▼ "}${Math.abs(row.peak_ticks).toFixed(0)}`}</span>,
  },
  { key: "range", header: "Range t", width: 58, numeric: true, flash: false, accessor: (r) => r.range_ticks, format: (v) => (v as number).toFixed(0) },
  { key: "volume", header: "Lots 60s", width: 66, numeric: true, flash: false, accessor: (r) => r.volume, format: (v) => (v as number).toLocaleString() },
  { key: "score", header: "Score", width: 50, numeric: true, flash: false, accessor: (r) => r.score, format: (v) => (v as number).toFixed(1) },
  { key: "lag", header: "Lag", width: 48, numeric: true, flash: false, accessor: (r) => r.primary?.lag_s ?? null, format: (v) => (v === null ? "—" : `${(v as number) > 0 ? "+" : ""}${v}s`) },
  {
    key: "headline",
    header: "Headline (published after the onset)",
    width: 520,
    flash: false,
    accessor: (r) => r.primary?.title ?? "",
    cell: ({ row }) =>
      row.primary ? (
        <span className="flex min-w-0 items-center gap-1.5" title={cleanTitle(row.primary.title)}>
          <span className={cn("shrink-0 text-[10px] font-semibold", row.primary.kind === "calendar" ? "text-sky-400" : row.primary.category === "irrelevant" ? "text-muted-foreground" : "text-amber-400")}>
            {row.primary.kind === "calendar" ? "PRINT" : (CATEGORY_LABEL[row.primary.category] ?? row.primary.category)}
          </span>
          <span className="truncate">{cleanTitle(row.primary.title)}</span>
          {row.n_headlines > 1 && <span className="shrink-0 text-muted-foreground">+{row.n_headlines - 1}</span>}
        </span>
      ) : (
        <span className="text-muted-foreground">no headline within 2 min</span>
      ),
  },
]

export function EventsView({ term, onClearTerm, revision }: { term: string | null; onClearTerm: () => void; revision: number }) {
  const { token } = useAuth()
  const [product, setProduct] = useState<ProductFilter>("all")
  const [minScore, setMinScore] = useState<number>(0)
  const [relevantOnly, setRelevantOnly] = useState(false)
  const [rows, setRows] = useState<Row[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [picked, setSelected] = useState<number | null>(null)
  const [store] = useState(() => createRowStore<Row>({ getRowId: (r) => r.key }))

  useEffect(() => {
    if (!token) return
    const ac = new AbortController()
    getNiEvents(token, product, term, ac.signal)
      .then((evs) => {
        setRows(evs.map((e) => ({ ...e, key: String(e.id) })))
        setError(null)
      })
      .catch((e: unknown) => !(e instanceof DOMException && e.name === "AbortError") && setError(e instanceof Error ? e.message : "Could not load bursts"))
    return () => ac.abort()
  }, [token, product, term, revision])

  const shown = useMemo(
    () => (rows ?? []).filter((r) => r.score >= minScore && (!relevantOnly || (r.primary && (r.primary.kind === "calendar" || r.primary.category !== "irrelevant")))),
    [rows, minScore, relevantOnly],
  )

  useEffect(() => {
    store.clear()
    store.applyDeltas({ upsert: shown })
  }, [shown, store])

  // The picked burst while it is still shown, else the newest one.
  const selected = picked !== null && shown.some((r) => r.id === picked) ? picked : (shown[0]?.id ?? null)

  const withHeadline = shown.filter((r) => r.primary).length

  return (
    <div className="flex h-full min-h-0 gap-2 p-2">
      <Panel kind="book" className="min-w-0 flex-[3]">
        <PanelHeader>
          <PanelTitle>Bursts</PanelTitle>
          <span className="text-muted-foreground">
            {rows ? `${shown.length} shown · ${withHeadline} with a headline` : "…"}
          </span>
          <PanelActions className="flex items-center gap-2">
            {term && (
              <Button variant="secondary" size="xs" onClick={onClearTerm} title="Clear the term filter">
                term: {term} ✕
              </Button>
            )}
            <Tabs value={product} onValueChange={(v) => setProduct(v as ProductFilter)}>
              <TabsList>
                <TabsTrigger value="all">All</TabsTrigger>
                <TabsTrigger value="CL">WTI</TabsTrigger>
                <TabsTrigger value="CO">Brent</TabsTrigger>
              </TabsList>
            </Tabs>
            <Tabs value={String(minScore)} onValueChange={(v) => setMinScore(Number(v))}>
              <TabsList>
                {SCORES.map((s) => (
                  <TabsTrigger key={s} value={String(s)}>
                    {s === 0 ? "Any score" : `≥ ${s}`}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
            <label className="flex items-center gap-1 text-xs text-muted-foreground">
              <input type="checkbox" checked={relevantOnly} onChange={(e) => setRelevantOnly(e.target.checked)} />
              Oil / geo / print only
            </label>
          </PanelActions>
        </PanelHeader>
        <PanelContent className="min-h-0 flex-1">
          {error ? (
            <div className="p-3 text-xs text-destructive">{error}</div>
          ) : (
            <DataGrid
              store={store}
              columns={COLUMNS}
              preset="watchlist"
              label="Bursts"
              focusedRowId={selected !== null ? String(selected) : null}
              onRowActivate={(row) => setSelected(row.id)}
              onFocusedRowChange={(id) => {
                const row = id ? store.getRow(id) : undefined
                if (row) setSelected(row.id)
              }}
              getRowProps={(row) => (row.id === selected ? { className: "bg-accent/40" } : undefined)}
              emptyState={<div className="p-3 text-xs text-muted-foreground">{rows ? "No bursts match." : "Loading…"}</div>}
            />
          )}
        </PanelContent>
      </Panel>
      <Panel kind="event-detail" className="min-w-[460px] flex-[2]">
        {selected !== null ? <EventDetail key={selected} eventId={selected} /> : <div className="p-4 text-xs text-muted-foreground">Pick a burst.</div>}
      </Panel>
    </div>
  )
}
