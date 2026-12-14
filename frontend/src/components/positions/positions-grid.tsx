import { Fragment, useEffect, useMemo, useState } from "react"
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, XIcon } from "lucide-react"
import { cn } from "cn"
import { CellTradeDialog, type GridCell } from "@/components/positions/cell-trade-dialog"
import { ClosePositionDialog } from "@/components/positions/close-position-dialog"
import { EditPositionDialog } from "@/components/positions/edit-position-dialog"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import type { InstrumentRecord } from "@/lib/api"
import { formatSignedUsd } from "@/lib/format"
import {
  candidateTenors,
  cellKey,
  DEFAULT_ROWS,
  GRID_PRODUCTS,
  loadRows,
  markOf,
  outrightCoefficients,
  outrightDecomposition,
  positionPnl,
  priceableCodes,
  resolveCells,
  rowLabel,
  saveRows,
  signedSize,
  STRATEGY_GROUPS,
  tenorHeader,
  visibleTenors,
  withUnpricedOutrights,
  type GridProductCode,
} from "@/lib/positions-grid"
import type { BookMode, Position } from "@/lib/positions-api"
import type { RowStore } from "@/lib/row-store"
import type { Tick } from "@/lib/ticks"

export interface PositionsGridProps {
  active: boolean
  tickStore: RowStore<Tick>
  instruments: InstrumentRecord[]
  positions: Position[]
  mode: BookMode
  onChanged: () => void
}

const REFRESH_MS = 250

/** Re-renders the caller every `ms` while `enabled`, so the grid reads fresh marks off the tick store. */
function useHeartbeat(enabled: boolean, ms: number): void {
  const [, setBeat] = useState(0)
  useEffect(() => {
    if (!enabled) return
    const id = setInterval(() => setBeat((b) => b + 1), ms)
    return () => clearInterval(id)
  }, [enabled, ms])
}

function fmtPrice(v: number | null): string {
  if (v === null) return "—"
  const abs = Math.abs(v)
  return (v < 0 ? "−" : "") + abs.toFixed(2)
}

/** Entry / average price: two decimals (the 0.01 tick), three only when a blended average sits off the tick grid. */
function fmtEntry(v: number): string {
  const offTick = Math.abs(v * 100 - Math.round(v * 100)) > 1e-6
  return (v < 0 ? "−" : "") + Math.abs(v).toFixed(offTick ? 3 : 2)
}

function fmtLots(v: number): string {
  const rounded = Math.round(v * 100) / 100
  const body = Number.isInteger(rounded) ? String(Math.abs(rounded)) : Math.abs(rounded).toFixed(2).replace(/0+$/, "")
  return (rounded > 0 ? "+" : rounded < 0 ? "−" : "") + body
}

function fmtPnl(v: number | null): string {
  if (v === null) return "—"
  const abs = Math.abs(v)
  const body = abs >= 10_000 ? `$${(abs / 1000).toFixed(1)}k` : `$${abs.toFixed(0)}`
  return (v > 0 ? "+" : v < 0 ? "−" : "") + body
}

function pnlClass(v: number | null): string {
  return v === null || v === 0 ? "text-muted-foreground" : v > 0 ? "text-up" : "text-down"
}

/** True once the mark has traded through the position's stop or target. */
function hitLevel(position: Position, mark: number | null): "sl" | "tp" | null {
  if (mark === null) return null
  const long = position.side === "long"
  if (position.stop_loss !== null && (long ? mark <= position.stop_loss : mark >= position.stop_loss)) return "sl"
  if (position.take_profit !== null && (long ? mark >= position.take_profit : mark <= position.take_profit)) return "tp"
  return null
}

/** The desk-sheet view of the personal book: tenors across, strategies down, one pill per priceable
 * (strategy, tenor). Click a pill to trade it; filled pills carry signed lots, live mark and live P&L.
 * The top row nets every open position in the product down to outright lots per month. */
export function PositionsGrid({ active, tickStore, instruments, positions, mode, onChanged }: PositionsGridProps) {
  const [productCode, setProductCode] = useState<GridProductCode>("BRN")
  const product = GRID_PRODUCTS.find((p) => p.code === productCode)!.product
  const [rowsByProduct, setRowsByProduct] = useState<Record<string, string[]>>({})
  const [cell, setCell] = useState<GridCell | null>(null)
  const [editing, setEditing] = useState<Position | null>(null)
  const [closing, setClosing] = useState<Position | null>(null)
  const [addOpen, setAddOpen] = useState(false)

  useHeartbeat(active, REFRESH_MS)

  const availableProducts = useMemo(() => new Set(instruments.map((i) => i.product)), [instruments])
  const candidates = useMemo(() => candidateTenors(product, instruments), [product, instruments])
  // Live instruments plus stand-ins for unlisted months: a cell is tradeable whether or not it can be priced.
  const universe = useMemo(() => withUnpricedOutrights(product, candidates, instruments), [product, candidates, instruments])
  const priceable = useMemo(() => priceableCodes(product, candidates, universe), [product, candidates, universe])
  const decomposition = useMemo(() => outrightDecomposition(universe), [universe])

  const open = useMemo(() => positions.filter((p) => p.status === "open" && p.product === product), [positions, product])
  const byCell = useMemo(() => {
    const m = new Map<string, Position>()
    for (const p of open) if (p.tenor) m.set(cellKey(p.strategy_code, p.tenor), p)
    return m
  }, [open])

  // The trader's own rows (saved per product), then any strategy holding an open position that isn't
  // one of them -- a position is never hidden just because its row was removed.
  const userRows = useMemo(() => {
    const stored = rowsByProduct[product] ?? loadRows(mode, product) ?? DEFAULT_ROWS
    return stored.filter((c) => priceable.has(c))
  }, [rowsByProduct, product, mode, priceable])
  const pinnedRows = useMemo(() => [...new Set(open.map((p) => p.strategy_code))].filter((c) => priceable.has(c) && !userRows.includes(c)), [open, priceable, userRows])
  const rows = useMemo(() => [...userRows, ...pinnedRows], [userRows, pinnedRows])
  const heldCodes = useMemo(() => new Set(open.map((p) => p.strategy_code)), [open])

  const cells = useMemo(() => resolveCells(product, rows, candidates, universe), [product, rows, candidates, universe])
  const coefficients = useMemo(() => outrightCoefficients(positions, product, decomposition), [positions, product, decomposition])
  const tenors = useMemo(() => visibleTenors(candidates, cells, coefficients), [candidates, cells, coefficients])

  function setRows(next: string[]) {
    setRowsByProduct((prev) => ({ ...prev, [product]: next }))
    saveRows(mode, product, next)
  }

  function moveRow(code: string, delta: -1 | 1) {
    const i = userRows.indexOf(code)
    const j = i + delta
    if (i < 0 || j < 0 || j >= userRows.length) return
    const next = [...userRows]
    ;[next[i], next[j]] = [next[j]!, next[i]!]
    setRows(next)
  }

  // Live totals for the product and each row, read straight off the tick store on every heartbeat.
  const marks = new Map<string, number | null>()
  for (const [key, legs] of cells) marks.set(key, markOf(legs, tickStore))
  let productPnl: number | null = 0
  const rowStats = new Map<string, { lots: number; pnl: number | null }>()
  for (const p of open) {
    const mark = p.tenor ? (marks.get(cellKey(p.strategy_code, p.tenor)) ?? markOf(p.legs, tickStore)) : markOf(p.legs, tickStore)
    const pnl = positionPnl(p, mark)
    // A position with no live price adds nothing to the P&L totals rather than blanking them.
    if (pnl !== null) productPnl = (productPnl ?? 0) + pnl
    const s = rowStats.get(p.strategy_code) ?? { lots: 0, pnl: 0 }
    s.lots += signedSize(p)
    if (pnl !== null) s.pnl = (s.pnl ?? 0) + pnl
    rowStats.set(p.strategy_code, s)
  }
  const grossLots = open.reduce((n, p) => n + p.size, 0)
  const netOutright = [...coefficients.values()].reduce((a, b) => a + b, 0)

  const gridTemplate = `7.5rem repeat(${tenors.length}, minmax(4.25rem, 1fr))`
  const productAvailable = availableProducts.has(product)

  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      {/* Toolbar: product switch, book totals, add row. */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="inline-flex rounded-md bg-muted p-0.5">
          {GRID_PRODUCTS.map((p) => {
            const count = positions.filter((x) => x.status === "open" && x.product === p.product).length
            return (
              <button
                key={p.code}
                type="button"
                disabled={instruments.length > 0 && !availableProducts.has(p.product)}
                onClick={() => setProductCode(p.code)}
                className={cn(
                  "flex items-center gap-1.5 rounded-sm px-3.5 py-1 text-sm font-semibold transition-colors disabled:opacity-40",
                  p.code === productCode ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {p.code}
                {count > 0 && <span className="rounded-sm bg-primary/15 px-1 text-[10px] text-primary tabular-nums">{count}</span>}
              </button>
            )
          })}
        </div>

        <div className="flex items-baseline gap-4 text-xs text-muted-foreground tabular-nums">
          <span>
            Live P&amp;L <b className={cn("text-sm", pnlClass(productPnl))}>{formatSignedUsd(productPnl, { decimals: 0 })}</b>
          </span>
          <span>
            Positions <b className="text-foreground">{open.length}</b>
          </span>
          <span>
            Gross lots <b className="text-foreground">{grossLots}</b>
          </span>
          <span title="Sum of the outright row: zero when every position is a pure spread / fly">
            Net outright <b className={cn(pnlClass(netOutright))}>{fmtLots(netOutright) || "0"}</b>
          </span>
        </div>

        <div className="ml-auto flex items-center gap-2">
          {mode === "paper" && <span className="rounded-sm bg-stale-soft px-2 py-0.5 text-[11px] font-medium text-stale">Paper book</span>}
          <Popover open={addOpen} onOpenChange={setAddOpen}>
            <PopoverTrigger render={<Button type="button" size="sm" variant="outline" />}>
              <PlusIcon /> Add row
            </PopoverTrigger>
            <PopoverContent align="end" className="w-72 gap-3">
              {STRATEGY_GROUPS.map((g) => (
                <div key={g.heading} className="flex flex-col gap-1.5">
                  <span className="text-[11px] font-medium text-muted-foreground">{g.heading}</span>
                  <div className="flex flex-wrap gap-1.5">
                    {g.codes.map(({ code }) => {
                      const shown = rows.includes(code)
                      const ok = priceable.has(code)
                      return (
                        <button
                          key={code}
                          type="button"
                          disabled={shown || !ok}
                          title={!ok ? `${code} can't be priced for ${productCode} from the live instruments` : shown ? "Already shown" : `Add ${code}`}
                          onClick={() => setRows([...userRows, code])}
                          className={cn(
                            "rounded-sm border px-2 py-0.5 text-xs font-medium transition-colors",
                            shown ? "border-primary/40 bg-primary/10 text-primary" : ok ? "border-border hover:border-primary hover:bg-primary/10" : "cursor-not-allowed border-transparent text-muted-foreground/40",
                          )}
                        >
                          {rowLabel(code)}
                        </button>
                      )
                    })}
                  </div>
                </div>
              ))}
              <button type="button" className="self-start text-[11px] text-muted-foreground underline-offset-2 hover:underline" onClick={() => setRows(DEFAULT_ROWS.filter((c) => priceable.has(c)))}>
                Reset to default rows
              </button>
            </PopoverContent>
          </Popover>
        </div>
      </div>

      {/* The sheet: hairline grid lines (1px gaps over the border colour), header row and strategy column pinned. */}
      <div className="min-h-0 flex-1 overflow-auto rounded-md border border-border">
        {!productAvailable ? (
          <p className="p-6 text-sm text-muted-foreground">{instruments.length === 0 ? "Loading instruments…" : `${productCode} isn't enabled in instruments.json.`}</p>
        ) : (
          <div className="grid min-w-max gap-px bg-border" style={{ gridTemplateColumns: gridTemplate }}>
            {/* Header */}
            <div className="sticky top-0 left-0 z-30 flex items-center bg-muted px-2 py-1 text-[11px] font-medium text-muted-foreground">Strategy</div>
            {tenors.map((t) => (
              <div key={t} className={cn("sticky top-0 z-20 bg-muted py-1 text-center text-[11px] font-semibold tabular-nums", t[0] === "F" && "text-primary")}>
                {tenorHeader(t)}
              </div>
            ))}

            {/* Outright coefficient row */}
            <div className="sticky left-0 z-10 flex flex-col justify-center bg-muted/70 px-2 py-1 backdrop-blur-none" style={{ backgroundColor: "color-mix(in oklch, var(--muted) 70%, var(--background))" }}>
              <span className="text-xs font-semibold">Outright legs</span>
              <span className="text-[10px] text-muted-foreground">net lots / month</span>
            </div>
            {tenors.map((t) => {
              const v = coefficients.get(t) ?? 0
              return (
                <div
                  key={t}
                  className={cn("flex items-center justify-center py-1 text-xs font-bold tabular-nums", v > 0 ? "bg-up-soft text-up" : v < 0 ? "bg-down-soft text-down" : "text-muted-foreground/40")}
                  style={v === 0 ? { backgroundColor: "color-mix(in oklch, var(--muted) 70%, var(--background))" } : undefined}
                >
                  {v !== 0 ? fmtLots(v) : "0"}
                </div>
              )
            })}

            {/* Strategy rows */}
            {rows.map((code) => {
              const pinned = pinnedRows.includes(code)
              const stats = rowStats.get(code)
              const ui = userRows.indexOf(code)
              return (
                <Fragment key={code}>
                  <div className="group sticky left-0 z-10 flex items-center gap-1 bg-background px-2">
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-xs font-semibold">{rowLabel(code)}</span>
                      {stats ? (
                        <span className="flex gap-1.5 text-[10px] tabular-nums">
                          <span className={stats.lots > 0 ? "text-up" : stats.lots < 0 ? "text-down" : "text-muted-foreground"}>{fmtLots(stats.lots) || "0"} lots</span>
                          <span className={pnlClass(stats.pnl)}>{fmtPnl(stats.pnl)}</span>
                        </span>
                      ) : (
                        <span className="text-[10px] text-muted-foreground/60">{pinned ? "held" : "flat"}</span>
                      )}
                    </div>
                    <div className="flex flex-col opacity-0 transition-opacity group-hover:opacity-100">
                      {!pinned && (
                        <>
                          <button type="button" aria-label={`Move ${code} up`} disabled={ui <= 0} onClick={() => moveRow(code, -1)} className="text-muted-foreground hover:text-foreground disabled:opacity-30">
                            <ArrowUpIcon className="size-3" />
                          </button>
                          <button type="button" aria-label={`Move ${code} down`} disabled={ui >= userRows.length - 1} onClick={() => moveRow(code, 1)} className="text-muted-foreground hover:text-foreground disabled:opacity-30">
                            <ArrowDownIcon className="size-3" />
                          </button>
                        </>
                      )}
                    </div>
                    <button
                      type="button"
                      aria-label={`Remove ${code} row`}
                      title={heldCodes.has(code) ? "Has open positions: it stays visible until they're closed" : `Remove ${code}`}
                      onClick={() => setRows(userRows.filter((c) => c !== code))}
                      disabled={pinned}
                      className="rounded-sm p-0.5 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 hover:bg-destructive/15 hover:text-destructive disabled:hidden"
                    >
                      <XIcon className="size-3.5" />
                    </button>
                  </div>

                  {tenors.map((t) => {
                    const key = cellKey(code, t)
                    const legs = cells.get(key)
                    if (!legs) return <div key={t} className="h-11 bg-muted/40" style={{ backgroundColor: "color-mix(in oklch, var(--muted) 45%, var(--background))" }} />
                    const position = byCell.get(key) ?? null
                    const mark = marks.get(key) ?? null
                    return (
                      <Cell
                        key={t}
                        mark={mark}
                        position={position}
                        label={`${tenorHeader(t)} ${rowLabel(code)}`}
                        onClick={() => setCell({ product, productCode, code, tenor: t, legs, position })}
                      />
                    )
                  })}
                </Fragment>
              )
            })}

            {rows.length === 0 && (
              <div className="col-span-full flex flex-col items-center gap-2 bg-background py-12 text-sm text-muted-foreground">
                No strategy rows.
                <Button type="button" size="sm" variant="outline" onClick={() => setAddOpen(true)}>
                  <PlusIcon /> Add row
                </Button>
              </div>
            )}
          </div>
        )}
      </div>

      <CellTradeDialog
        cell={cell}
        tickStore={tickStore}
        mode={mode}
        onOpenChange={(o) => {
          if (!o) setCell(null)
        }}
        onTraded={onChanged}
        onEdit={(p) => {
          setCell(null)
          setEditing(p)
        }}
        onClose={(p) => {
          setCell(null)
          setClosing(p)
        }}
      />
      <EditPositionDialog
        position={editing}
        mode={mode}
        onOpenChange={(o) => {
          if (!o) setEditing(null)
        }}
        onSaved={() => {
          setEditing(null)
          onChanged()
        }}
      />
      <ClosePositionDialog
        position={closing}
        tickStore={tickStore}
        mode={mode}
        onOpenChange={(o) => {
          if (!o) setClosing(null)
        }}
        onClosed={() => {
          setClosing(null)
          onChanged()
        }}
      />
    </div>
  )
}

/** One sheet cell. Flat: live mark only. Held: live mark on top, signed lots @ entry in the middle,
 * live P&L underneath, tinted by side with a solid side-coloured bar on the left. */
function Cell({ mark, position, label, onClick }: { mark: number | null; position: Position | null; label: string; onClick: () => void }) {
  const base = "flex h-11 flex-col items-center justify-center bg-background text-[10px] tabular-nums transition-colors focus-visible:z-10 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
  if (!position) {
    return (
      <button type="button" onClick={onClick} title={`${label}${mark === null ? " · no live price" : ""} · click to trade`} className={cn(base, "text-muted-foreground hover:bg-accent hover:text-foreground")}>
        {mark === null ? "" : fmtPrice(mark)}
      </button>
    )
  }
  const lots = signedSize(position)
  const pnl = positionPnl(position, mark)
  const hit = hitLevel(position, mark)
  return (
    <button
      type="button"
      onClick={onClick}
      title={`${label} · ${lots > 0 ? "long" : "short"} ${position.size} @ ${position.average_price}${position.stop_loss !== null ? ` · SL ${position.stop_loss}` : ""}${position.take_profit !== null ? ` · TP ${position.take_profit}` : ""}${hit ? ` · ${hit === "sl" ? "STOP" : "TARGET"} hit` : ""}`}
      className={cn(
        base,
        "relative border-l-[3px] hover:brightness-110",
        lots > 0 ? "border-l-up bg-up-soft" : "border-l-down bg-down-soft",
        hit === "sl" && "outline-2 -outline-offset-2 outline-destructive",
        hit === "tp" && "outline-2 -outline-offset-2 outline-expiring",
      )}
    >
      {mark === null ? (
        // No live price: just the position itself, lots over entry.
        <>
          <b className={cn("text-[15px] leading-4 font-extrabold", lots > 0 ? "text-up" : "text-down")}>{fmtLots(lots)}</b>
          <span className="text-[9px] leading-[10px] text-muted-foreground" title="Entry price">
            @{fmtEntry(position.average_price)}
          </span>
        </>
      ) : (
        <>
          {/* Live price top-left, entry top-right, lots dead centre, live P&L bottom-centre. */}
          <span className="absolute top-0.5 left-1 text-[9px] leading-[10px] font-medium text-foreground/80" title="Live price">
            {fmtPrice(mark)}
          </span>
          <span className="absolute top-0.5 right-1 text-[9px] leading-[10px] text-muted-foreground" title="Entry price">
            @{fmtEntry(position.average_price)}
          </span>
          <b className={cn("text-[15px] leading-4 font-extrabold", lots > 0 ? "text-up" : "text-down")}>{fmtLots(lots)}</b>
          <span className={cn("absolute inset-x-0 bottom-0.5 text-center text-[9px] leading-[10px] font-semibold", pnlClass(pnl))} title="Live P&L">
            {fmtPnl(pnl)}
          </span>
        </>
      )}
    </button>
  )
}
