import { cn } from "cn"
import { formatSignedUsd } from "@/lib/format"
import { GRID_PRODUCTS } from "@/lib/positions-grid"
import type { BookMode, JournalEntry, Position } from "@/lib/positions-api"

export interface PositionsFooterProps {
  positions: Position[]
  /** Closed trades for this book; the footer sums the ones closed since local midnight. */
  journal: JournalEntry[]
  mode: BookMode
}

function pnlClass(v: number): string {
  return v === 0 ? "text-muted-foreground" : v > 0 ? "text-up" : "text-down"
}

function productCode(product: string): string {
  return GRID_PRODUCTS.find((p) => p.product === product)?.code ?? product
}

/** Book-wide totals pinned under every Positions sub-tab: open positions, gross lots and today's realized
 * P&L summed across all products, with a per-product split of open positions and lots. */
export function PositionsFooter({ positions, journal, mode }: PositionsFooterProps) {
  const open = positions.filter((p) => p.status === "open")
  const byProduct = new Map<string, { count: number; lots: number }>()
  for (const p of open) {
    const s = byProduct.get(p.product) ?? { count: 0, lots: 0 }
    s.count += 1
    s.lots += p.size
    byProduct.set(p.product, s)
  }
  const grossLots = open.reduce((n, p) => n + p.size, 0)
  const products = [...byProduct.entries()].sort(([a], [b]) => a.localeCompare(b))

  // Computed on each render (not memoized) so the figure resets when local midnight passes.
  const midnight = new Date()
  midnight.setHours(0, 0, 0, 0)
  const closedToday = journal.filter((j) => new Date(j.closed_at).getTime() >= midnight.getTime())
  const realizedToday = closedToday.reduce((s, j) => s + j.realized_pnl, 0)

  return (
    <footer className="flex flex-wrap items-baseline gap-x-5 gap-y-1 rounded-md border border-border bg-muted/50 px-3 py-1.5 text-xs text-muted-foreground tabular-nums">
      <span className="font-medium text-foreground">{mode === "paper" ? "Paper book" : "My book"} · all products</span>
      <span>
        Positions <b className="text-foreground">{open.length}</b>
      </span>
      <span>
        Gross lots <b className="text-foreground">{grossLots}</b>
      </span>
      <span title={`${closedToday.length} exit${closedToday.length === 1 ? "" : "s"} since midnight`}>
        Realized today <b className={cn("text-sm", pnlClass(realizedToday))}>{formatSignedUsd(realizedToday, { decimals: 0 })}</b>
      </span>
      {products.length > 0 && (
        <span className="ml-auto flex flex-wrap gap-x-4">
          {products.map(([product, s]) => (
            <span key={product} title={`${s.count} position${s.count === 1 ? "" : "s"}, ${s.lots} gross lots`}>
              {productCode(product)} <b className="text-foreground">{s.lots}</b> lots
            </span>
          ))}
        </span>
      )}
    </footer>
  )
}
