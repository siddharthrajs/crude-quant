import { useEffect, useMemo, useState } from "react"
import { DataGrid, type ColumnDef } from "@/components/ui/data-grid"
import { Button } from "@/components/ui/button"
import { Panel, PanelActions, PanelContent, PanelHeader, PanelTitle } from "@/components/ui/panel"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useAuth } from "@/hooks/use-auth"
import { cleanTitle, fmtUtc, getNiKeywords, getNiTermHeadlines, type NiKeywords, type NiProduct, type NiTerm, type NiTermHeadline } from "@/lib/news-impact-api"
import { createRowStore } from "@/lib/row-store"
import { cn } from "@/lib/utils"

// Words (and word pairs) in headlines that come right after panic bursts. A headline is a hit when a burst started in
// the 2 minutes before it (weighted by how typical the lag is); a term is ranked by z, how far its hits sit above
// what the base rate predicts. `Stories` counts the separate bursts behind a term -- a story run as five
// headlines is still one. Picking a term lists its headlines; "Show bursts" filters the Bursts view to it.

type Scope = "relevant" | "all"
type Row = NiTerm & { id: string }
const MIN_NS = [5, 8, 15, 30] as const
const pct = (v: number | null) => (v === null ? "—" : `${(v * 100).toFixed(0)}%`)

const COLUMNS: ColumnDef<Row>[] = [
  { key: "term", header: "Term", width: 170, frozen: "left", flash: false, accessor: (r) => r.term },
  { key: "z", header: "z", width: 48, numeric: true, sortable: true, flash: false, accessor: (r) => r.z, format: (v) => (v === null ? "—" : (v as number).toFixed(1)) },
  { key: "lift", header: "Lift", width: 50, numeric: true, sortable: true, flash: false, accessor: (r) => r.lift, format: (v) => (v === null ? "—" : `${(v as number).toFixed(1)}×`) },
  { key: "hit_rate", header: "Hit rate", width: 60, numeric: true, sortable: true, flash: false, accessor: (r) => r.hit_rate, format: (v) => pct(v as number) },
  { key: "n", header: "Headlines", width: 70, numeric: true, sortable: true, flash: false, accessor: (r) => r.n },
  { key: "stories", header: "Stories", width: 58, numeric: true, sortable: true, flash: false, accessor: (r) => r.stories },
  {
    key: "up",
    header: "Up / down",
    width: 72,
    numeric: true,
    flash: false,
    accessor: (r) => r.up_share,
    cell: ({ row }) =>
      row.up_share === null ? (
        <span className="text-muted-foreground">—</span>
      ) : (
        <span>
          <span className="text-emerald-400">{pct(row.up_share)}</span>
          <span className="text-muted-foreground"> / </span>
          <span className="text-red-400">{pct(1 - row.up_share)}</span>
        </span>
      ),
  },
  { key: "mean_move", header: "Avg move t", width: 72, numeric: true, sortable: true, flash: false, accessor: (r) => r.mean_move, format: (v) => (v === null ? "—" : `${(v as number) > 0 ? "+" : ""}${(v as number).toFixed(0)}`) },
]

function TermHeadlines({ term, product, scope, onShowBursts }: { term: string; product: NiProduct; scope: Scope; onShowBursts: () => void }) {
  const { token } = useAuth()
  const [rows, setRows] = useState<NiTermHeadline[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!token) return
    // Keyed by term / product / scope in the parent, so each is a fresh mount.
    const ac = new AbortController()
    getNiTermHeadlines(token, term, product, scope, ac.signal)
      .then(setRows)
      .catch((e: unknown) => !(e instanceof DOMException && e.name === "AbortError") && setError(e instanceof Error ? e.message : "Could not load headlines"))
    return () => ac.abort()
  }, [token, term, product, scope])
  const hits = rows?.filter((r) => r.event_id !== null).length ?? 0
  return (
    <div className="flex h-full min-h-0 flex-col">
      <PanelHeader>
        <PanelTitle>“{term}”</PanelTitle>
        <span className="text-muted-foreground">{rows ? `${rows.length} headlines · ${hits} after a burst` : "…"}</span>
        <PanelActions>
          <Button size="xs" variant="secondary" onClick={onShowBursts}>
            Show bursts
          </Button>
        </PanelActions>
      </PanelHeader>
      <PanelContent className="min-h-0 flex-1 overflow-auto p-2">
        {error && <div className="text-xs text-destructive">{error}</div>}
        <ul className="flex flex-col gap-1">
          {rows?.map((h) => (
            <li key={h.id} className={cn("flex items-start gap-2 rounded border border-border px-2 py-1 text-xs", h.event_id !== null && "border-amber-500/50 bg-accent/30")}>
              <span className="w-24 shrink-0 tabular-nums text-muted-foreground">{fmtUtc(h.published_at)}</span>
              <span className="min-w-0 flex-1">{cleanTitle(h.title)}</span>
              <span className="w-28 shrink-0 text-right tabular-nums text-muted-foreground">
                {h.event_id !== null ? (
                  <span className={(h.event_move ?? 0) > 0 ? "text-emerald-400" : "text-red-400"}>
                    burst {h.lag_s}s before · {(h.event_move ?? 0) > 0 ? "+" : ""}
                    {h.event_move?.toFixed(0)}t
                  </span>
                ) : h.range_ratio !== null ? (
                  `${h.range_ratio.toFixed(1)}× range`
                ) : (
                  "—"
                )}
              </span>
            </li>
          ))}
        </ul>
      </PanelContent>
    </div>
  )
}

export function KeywordsView({ onShowBursts, revision }: { onShowBursts: (term: string) => void; revision: number }) {
  const { token } = useAuth()
  const [product, setProduct] = useState<NiProduct>("CL")
  const [scope, setScope] = useState<Scope>("relevant")
  const [minN, setMinN] = useState<number>(8)
  // The table with the request it answers: a table for other filters reads as still loading.
  const [loaded, setLoaded] = useState<{ key: string; value: NiKeywords } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [picked, setSelected] = useState<string | null>(null)
  const [store] = useState(() => createRowStore<Row>({ getRowId: (r) => r.id }))
  const reqKey = `${product}|${scope}|${minN}|${revision}`
  const data = loaded?.key === reqKey ? loaded.value : null

  useEffect(() => {
    if (!token) return
    const ac = new AbortController()
    getNiKeywords(token, product, scope, minN, ac.signal)
      .then((d) => {
        setLoaded({ key: `${product}|${scope}|${minN}|${revision}`, value: d })
        setError(null)
      })
      .catch((e: unknown) => !(e instanceof DOMException && e.name === "AbortError") && setError(e instanceof Error ? e.message : "Could not load keywords"))
    return () => ac.abort()
  }, [token, product, scope, minN, revision])

  const rows = useMemo(() => (data?.terms ?? []).map((t) => ({ ...t, id: t.term })), [data])
  useEffect(() => {
    store.clear()
    store.applyDeltas({ upsert: rows })
  }, [rows, store])
  // The picked term while it is still listed, else the top one.
  const selected = picked && rows.some((r) => r.term === picked) ? picked : (rows[0]?.term ?? null)

  return (
    <div className="flex h-full min-h-0 gap-2 p-2">
      <Panel kind="book" className="min-w-0 flex-[3]">
        <PanelHeader>
          <PanelTitle>Keywords after bursts</PanelTitle>
          <span className="text-muted-foreground">
            {data ? `${data.n_headlines.toLocaleString()} headlines · base hit rate ${data.base_rate === null ? "—" : pct(data.base_rate)} · ${rows.length} terms` : "…"}
          </span>
          <PanelActions className="flex items-center gap-2">
            <Tabs value={product} onValueChange={(v) => setProduct(v as NiProduct)}>
              <TabsList>
                <TabsTrigger value="CL">WTI</TabsTrigger>
                <TabsTrigger value="CO">Brent</TabsTrigger>
              </TabsList>
            </Tabs>
            <Tabs value={scope} onValueChange={(v) => setScope(v as Scope)}>
              <TabsList>
                <TabsTrigger value="relevant">Oil / geo headlines</TabsTrigger>
                <TabsTrigger value="all">All headlines</TabsTrigger>
              </TabsList>
            </Tabs>
            <Tabs value={String(minN)} onValueChange={(v) => setMinN(Number(v))}>
              <TabsList>
                {MIN_NS.map((n) => (
                  <TabsTrigger key={n} value={String(n)}>
                    n ≥ {n}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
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
              label="Keywords"
              focusedRowId={selected}
              onRowActivate={(row) => setSelected(row.term)}
              onFocusedRowChange={(id) => {
                const row = id ? store.getRow(id) : undefined
                if (row) setSelected(row.term)
              }}
              getRowProps={(row) => (row.term === selected ? { className: "bg-accent/40" } : undefined)}
              emptyState={<div className="p-3 text-xs text-muted-foreground">{data ? "No terms yet — run an update." : "Loading…"}</div>}
            />
          )}
        </PanelContent>
      </Panel>
      <Panel kind="term-detail" className="min-w-[440px] flex-[2]">
        {selected ? (
          <TermHeadlines key={`${selected}-${product}-${scope}`} term={selected} product={product} scope={scope} onShowBursts={() => onShowBursts(selected)} />
        ) : (
          <div className="p-4 text-xs text-muted-foreground">Pick a term.</div>
        )}
      </Panel>
    </div>
  )
}
