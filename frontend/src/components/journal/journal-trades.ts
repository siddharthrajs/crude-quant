import type { JournalEntry, JournalFill } from "@/lib/positions-api"

/** One position's lifecycle as a single journal trade: every partial exit of it rolled into one row.
 * It is shaped as a `JournalEntry` so everything that reads entries reads trades too -- `id` is the
 * latest exit's (so notes saved on the trade land on that row), `size` is the lots exited so far,
 * and the prices are size-weighted averages. */
export interface JournalTrade extends JournalEntry {
  /** The journal rows this trade is made of, oldest exit first. */
  exits: JournalEntry[]
  /** Its entries (scale-ins), oldest first; empty when the trade predates entry logging. */
  fills: JournalFill[]
  /** Lots entered but not yet exited as of the latest exit (the position is still open); 0 if unknown. */
  open_size: number
}

const time = (iso: string) => new Date(iso).getTime()

function weighted<T extends { size: number }>(rows: readonly T[], price: (r: T) => number): number {
  let lots = 0
  let notional = 0
  for (const r of rows) {
    lots += r.size
    notional += r.size * price(r)
  }
  return lots === 0 ? 0 : notional / lots
}

/** Groups journal rows into one trade per position lifecycle: same position and same open time
 * (a position that flips side is reopened in place with a new open time, so it starts a new trade). */
export function groupJournalTrades(entries: readonly JournalEntry[]): JournalTrade[] {
  const groups = new Map<string, JournalEntry[]>()
  for (const e of entries) {
    const key = `${e.position_id}|${time(e.opened_at)}`
    const rows = groups.get(key)
    if (rows) rows.push(e)
    else groups.set(key, [e])
  }

  const trades: JournalTrade[] = []
  for (const rows of groups.values()) {
    rows.sort((a, b) => time(a.closed_at) - time(b.closed_at) || a.id - b.id)
    const latest = rows[rows.length - 1]!
    // The latest exit's snapshot is the most complete; fall back to any row that has one.
    const fills = [...(latest.entries ?? [...rows].reverse().find((r) => r.entries?.length)?.entries ?? [])].sort((a, b) => time(a.at) - time(b.at))
    const exited = rows.reduce((s, r) => s + r.size, 0)
    const entered = fills.reduce((s, f) => s + f.size, 0)
    trades.push({
      ...latest,
      size: exited,
      average_price: fills.length ? weighted(fills, (f) => f.price) : weighted(rows, (r) => r.average_price),
      exit_price: weighted(rows, (r) => r.exit_price),
      realized_pnl: rows.reduce((s, r) => s + r.realized_pnl, 0),
      exits: rows,
      fills,
      open_size: Math.max(0, entered - exited),
    })
  }
  return trades
}

/** One line of a trade's timeline in the side pane. */
export type TradeLeg =
  | { kind: "entry"; at: number; size: number; price: number }
  | { kind: "exit"; at: number; size: number; price: number; pnl: number; note: string | null; id: number }

export function tradeLegs(trade: JournalTrade): TradeLeg[] {
  const legs: TradeLeg[] = [
    ...trade.fills.map((f): TradeLeg => ({ kind: "entry", at: time(f.at), size: f.size, price: f.price })),
    ...trade.exits.map((e): TradeLeg => ({ kind: "exit", at: time(e.closed_at), size: e.size, price: e.exit_price, pnl: e.realized_pnl, note: e.exit_note, id: e.id })),
  ]
  // Entries before exits on a tie: a trade can't be exited before it's entered.
  return legs.sort((a, b) => a.at - b.at || (a.kind === b.kind ? 0 : a.kind === "entry" ? -1 : 1))
}
