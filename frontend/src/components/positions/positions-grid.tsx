import { Fragment, useMemo, useState } from "react"
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, XIcon } from "lucide-react"
import { cn } from "cn"
import { CellTradeDialog, type GridCell } from "@/components/positions/cell-trade-dialog"
import { ClosePositionDialog } from "@/components/positions/close-position-dialog"
import { EditPositionDialog } from "@/components/positions/edit-position-dialog"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import {
  candidateTenors,
  cellKey,
  DEFAULT_ROWS,
  GRID_PRODUCTS,
  loadRows,
  outrightCoefficients,
  resolveCells,
  rowLabel,
  saveRows,
  signedSize,
  STRATEGY_GROUPS,
  tenorHeader,
  visibleTenors,
  type GridProductCode,
} from "@/lib/positions-grid"
import type { BookMode, Position } from "@/lib/positions-api"

export interface PositionsGridProps {
  positions: Position[]
  mode: BookMode
  onChanged: () => void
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

function lotsClass(v: number): string {
  return v === 0 ? "text-muted-foreground" : v > 0 ? "text-up" : "text-down"
}

/** The desk-sheet view of the personal book: tenors across, strategies down, one pill per
 * (strategy, tenor). Click a pill to trade it; filled pills carry signed lots and the entry price.
 * The top row nets every open position in the product down to outright lots per month. */
export function PositionsGrid({ positions, mode, onChanged }: PositionsGridProps) {
  const [productCode, setProductCode] = useState<GridProductCode>("BRN")
  const product = GRID_PRODUCTS.find((p) => p.code === productCode)!.product
  const [rowsByProduct, setRowsByProduct] = useState<Record<string, string[]>>({})
  const [cell, setCell] = useState<GridCell | null>(null)
  const [editing, setEditing] = useState<Position | null>(null)
  const [closing, setClosing] = useState<Position | null>(null)
  const [addOpen, setAddOpen] = useState(false)

  const candidates = useMemo(() => candidateTenors(product, positions), [product, positions])
  const known = useMemo(() => new Set(STRATEGY_GROUPS.flatMap((g) => g.codes.map((c) => c.code))), [])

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
    return stored.filter((c) => known.has(c))
  }, [rowsByProduct, product, mode, known])
  const pinnedRows = useMemo(() => [...new Set(open.map((p) => p.strategy_code))].filter((c) => known.has(c) && !userRows.includes(c)), [open, known, userRows])
  const rows = useMemo(() => [...userRows, ...pinnedRows], [userRows, pinnedRows])
  const heldCodes = useMemo(() => new Set(open.map((p) => p.strategy_code)), [open])

  const cells = useMemo(() => resolveCells(product, rows, candidates), [product, rows, candidates])
  const coefficients = useMemo(() => outrightCoefficients(positions, product), [positions, product])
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

  // Net lots per strategy row.
  const rowLots = new Map<string, number>()
  for (const p of open) rowLots.set(p.strategy_code, (rowLots.get(p.strategy_code) ?? 0) + signedSize(p))
  const grossLots = open.reduce((n, p) => n + p.size, 0)
  const netOutright = [...coefficients.values()].reduce((a, b) => a + b, 0)

  const gridTemplate = `7.5rem repeat(${tenors.length}, minmax(4.25rem, 1fr))`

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
            Positions <b className="text-foreground">{open.length}</b>
          </span>
          <span>
            Gross lots <b className="text-foreground">{grossLots}</b>
          </span>
          <span title="Sum of the outright row: zero when every position is a pure spread / fly">
            Net outright <b className={cn(lotsClass(netOutright))}>{fmtLots(netOutright) || "0"}</b>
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
                      return (
                        <button
                          key={code}
                          type="button"
                          disabled={shown}
                          title={shown ? "Already shown" : `Add ${code}`}
                          onClick={() => setRows([...userRows, code])}
                          className={cn(
                            "rounded-sm border px-2 py-0.5 text-xs font-medium transition-colors",
                            shown ? "border-primary/40 bg-primary/10 text-primary" : "border-border hover:border-primary hover:bg-primary/10",
                          )}
                        >
                          {rowLabel(code)}
                        </button>
                      )
                    })}
                  </div>
                </div>
              ))}
              <button type="button" className="self-start text-[11px] text-muted-foreground underline-offset-2 hover:underline" onClick={() => setRows(DEFAULT_ROWS)}>
                Reset to default rows
              </button>
            </PopoverContent>
          </Popover>
        </div>
      </div>

      {/* The sheet: hairline grid lines (1px gaps over the border colour), header row and strategy column pinned. */}
      <div className="min-h-0 flex-1 overflow-auto rounded-md border border-border">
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
            const lots = rowLots.get(code)
            const ui = userRows.indexOf(code)
            return (
              <Fragment key={code}>
                <div className="group sticky left-0 z-10 flex items-center gap-1 bg-background px-2">
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-xs font-semibold">{rowLabel(code)}</span>
                    {lots !== undefined ? (
                      <span className={cn("text-[10px] tabular-nums", lotsClass(lots))}>{fmtLots(lots) || "0"} lots</span>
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
                  return (
                    <Cell
                      key={t}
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
      </div>

      <CellTradeDialog
        cell={cell}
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

/** One sheet cell. Flat: empty, click to trade. Held: signed lots over the entry price, tinted by side with a
 * solid side-coloured bar on the left. */
function Cell({ position, label, onClick }: { position: Position | null; label: string; onClick: () => void }) {
  const base = "flex h-11 flex-col items-center justify-center bg-background text-[10px] tabular-nums transition-colors focus-visible:z-10 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
  if (!position) {
    return <button type="button" onClick={onClick} title={`${label} · click to trade`} aria-label={`Trade ${label}`} className={cn(base, "text-muted-foreground hover:bg-accent hover:text-foreground")} />
  }
  const lots = signedSize(position)
  return (
    <button
      type="button"
      onClick={onClick}
      title={`${label} · ${lots > 0 ? "long" : "short"} ${position.size} @ ${position.average_price}${position.stop_loss !== null ? ` · SL ${position.stop_loss}` : ""}${position.take_profit !== null ? ` · TP ${position.take_profit}` : ""}`}
      className={cn(base, "relative border-l-[3px] hover:brightness-110", lots > 0 ? "border-l-up bg-up-soft" : "border-l-down bg-down-soft")}
    >
      <b className={cn("text-[15px] leading-4 font-extrabold", lots > 0 ? "text-up" : "text-down")}>{fmtLots(lots)}</b>
      <span className="text-[9px] leading-[10px] text-muted-foreground" title="Entry price">
        @{fmtEntry(position.average_price)}
      </span>
    </button>
  )
}
