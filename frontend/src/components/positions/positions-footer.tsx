import { useEffect, useState } from "react"
import { cn } from "cn"
import { formatSignedUsd } from "@/lib/format"
import { GRID_PRODUCTS, markOf, positionPnl } from "@/lib/positions-grid"
import type { BookMode, Position } from "@/lib/positions-api"
import type { RowStore } from "@/lib/row-store"
import type { Tick } from "@/lib/ticks"

export interface PositionsFooterProps {
  active: boolean
  tickStore: RowStore<Tick>
  positions: Position[]
  mode: BookMode
}

const REFRESH_MS = 500

function pnlClass(v: number | null): string {
  return v === null || v === 0 ? "text-muted-foreground" : v > 0 ? "text-up" : "text-down"
}

function productCode(product: string): string {
  return GRID_PRODUCTS.find((p) => p.product === product)?.code ?? product
}

/** Book-wide totals pinned under every Positions sub-tab: open positions, gross lots and live P&L
 * summed across all products, with a per-product P&L split. Re-reads marks off the tick store on a
 * timer while the tab is showing. */
export function PositionsFooter({ active, tickStore, positions, mode }: PositionsFooterProps) {
  const [, setBeat] = useState(0)
  useEffect(() => {
    if (!active) return
    const id = setInterval(() => setBeat((b) => b + 1), REFRESH_MS)
    return () => clearInterval(id)
  }, [active])

  const open = positions.filter((p) => p.status === "open")
  let total = 0
  let unpriced = 0
  const byProduct = new Map<string, { count: number; lots: number; pnl: number }>()
  for (const p of open) {
    const pnl = positionPnl(p, markOf(p.legs, tickStore))
    const s = byProduct.get(p.product) ?? { count: 0, lots: 0, pnl: 0 }
    s.count += 1
    s.lots += p.size
    // A position with no live price adds nothing to the P&L rather than blanking the total.
    if (pnl === null) unpriced += 1
    else {
      s.pnl += pnl
      total += pnl
    }
    byProduct.set(p.product, s)
  }
  const grossLots = open.reduce((n, p) => n + p.size, 0)
  const products = [...byProduct.entries()].sort(([a], [b]) => a.localeCompare(b))

  return (
    <footer className="flex flex-wrap items-baseline gap-x-5 gap-y-1 rounded-md border border-border bg-muted/50 px-3 py-1.5 text-xs text-muted-foreground tabular-nums">
      <span className="font-medium text-foreground">{mode === "paper" ? "Paper book" : "My book"} · all products</span>
      <span>
        Positions <b className="text-foreground">{open.length}</b>
      </span>
      <span>
        Gross lots <b className="text-foreground">{grossLots}</b>
      </span>
      <span title={unpriced > 0 ? `${unpriced} position${unpriced === 1 ? "" : "s"} without a live price are left out` : undefined}>
        Live P&amp;L <b className={cn("text-sm", pnlClass(total))}>{formatSignedUsd(total, { decimals: 0 })}</b>
        {unpriced > 0 && <span className="ml-1 text-[10px] text-stale">({unpriced} unpriced)</span>}
      </span>
      {products.length > 0 && (
        <span className="ml-auto flex flex-wrap gap-x-4">
          {products.map(([product, s]) => (
            <span key={product} title={`${s.count} position${s.count === 1 ? "" : "s"}, ${s.lots} gross lots`}>
              {productCode(product)} <b className={pnlClass(s.pnl)}>{formatSignedUsd(s.pnl, { decimals: 0 })}</b>
            </span>
          ))}
        </span>
      )}
    </footer>
  )
}
