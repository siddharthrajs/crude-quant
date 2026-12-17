import { useEffect, useState } from "react"
import { Trash2Icon } from "lucide-react"
import { cn } from "cn"
import { EntryPriceInput } from "@/components/positions/add-position-dialog"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { useAuth } from "@/hooks/use-auth"
import { formatSignedUsd } from "@/lib/format"
import { markOf, positionPnl, rowLabel, signedSize, tenorHeader } from "@/lib/positions-grid"
import { createPosition, deletePosition, type BookMode, type Position, type Side } from "@/lib/positions-api"
import type { RowStore } from "@/lib/row-store"
import { strategyLabel, type Leg } from "@/lib/strategy-resolver"
import type { Tick } from "@/lib/ticks"

export interface GridCell {
  product: string
  productCode: string
  code: string
  tenor: string
  legs: Leg[]
  position: Position | null
}

export interface CellTradeDialogProps {
  cell: GridCell | null
  tickStore: RowStore<Tick>
  mode: BookMode
  onOpenChange: (open: boolean) => void
  onTraded: () => void
  onEdit: (position: Position) => void
  onClose: (position: Position) => void
}

/** Live mark of `legs`, refreshed four times a second while the dialog is open. */
function useMark(legs: Leg[] | null, tickStore: RowStore<Tick>): number | null {
  const [mark, setMark] = useState<number | null>(null)
  useEffect(() => {
    if (!legs) return
    const update = () => setMark(markOf(legs, tickStore))
    update()
    const id = setInterval(update, 250)
    return () => clearInterval(id)
  }, [legs, tickStore])
  return legs ? mark : null
}

/** Trade ticket for one grid cell: strategy and tenor come from the cell, the trader only types lots,
 * entry, SL, TP and a note, then hits Buy or Sell. A trade into a cell already holding a position is
 * netted into it server-side (same side adds, opposite side reduces or flips). */
export function CellTradeDialog({ cell, tickStore, mode, onOpenChange, onTraded, onEdit, onClose }: CellTradeDialogProps) {
  return (
    <Dialog open={cell !== null} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        {cell && <CellTradeForm key={`${cell.product}|${cell.code}|${cell.tenor}`} cell={cell} tickStore={tickStore} mode={mode} onOpenChange={onOpenChange} onTraded={onTraded} onEdit={onEdit} onClose={onClose} />}
      </DialogContent>
    </Dialog>
  )
}

function fmt(v: number | null, decimals = 2): string {
  return v === null ? "—" : v.toFixed(decimals).replace("-", "−")
}

function CellTradeForm({ cell, tickStore, mode, onOpenChange, onTraded, onEdit, onClose }: { cell: GridCell } & Omit<CellTradeDialogProps, "cell">) {
  const { token } = useAuth()
  const mark = useMark(cell.legs, tickStore)
  const [lots, setLots] = useState("1")
  // Prefilled with the live mark the first time one is known; never overwritten after the trader types.
  const [entry, setEntry] = useState<string | null>(null)
  const [stopLoss, setStopLoss] = useState("")
  const [takeProfit, setTakeProfit] = useState("")
  const [note, setNote] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState<Side | null>(null)
  // Trash is two clicks: the first arms it (icon turns into a red "Delete?"), the second removes.
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)

  useEffect(() => {
    if (!confirmDelete) return
    const id = setTimeout(() => setConfirmDelete(false), 3000)
    return () => clearTimeout(id)
  }, [confirmDelete])

  const entryText = entry ?? (mark === null ? "" : mark.toFixed(2))
  const lotsValue = Number(lots)
  const entryValue = Number(entryText)
  const valid = Number.isInteger(lotsValue) && lotsValue > 0 && entryText.trim() !== "" && Number.isFinite(entryValue)
  const position = cell.position
  const pnl = position ? positionPnl(position, mark) : null

  async function submit(side: Side) {
    if (!token || !valid || submitting) return
    setSubmitting(side)
    setError(null)
    try {
      await createPosition(
        token,
        {
          product: cell.product,
          strategy_code: cell.code,
          strategy_label: strategyLabel(cell.code, cell.tenor),
          tenor: cell.tenor,
          legs: cell.legs,
          size: lotsValue,
          side,
          average_price: entryValue,
          stop_loss: stopLoss.trim() === "" ? null : Number(stopLoss),
          take_profit: takeProfit.trim() === "" ? null : Number(takeProfit),
          share_with_team: false,
          entry_note: note.trim() === "" ? null : note.trim(),
        },
        mode,
      )
      onTraded()
      onOpenChange(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not book the trade.")
    } finally {
      setSubmitting(null)
    }
  }

  async function remove(target: Position) {
    if (!token || deleting) return
    if (!confirmDelete) {
      setConfirmDelete(true)
      return
    }
    setDeleting(true)
    setError(null)
    try {
      await deletePosition(token, target.id, mode)
      onTraded()
      onOpenChange(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove the position.")
      setConfirmDelete(false)
    } finally {
      setDeleting(false)
    }
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex items-baseline gap-2">
          <span>
            {tenorHeader(cell.tenor)} {rowLabel(cell.code)}
          </span>
          <span className="rounded-sm bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">{cell.productCode}</span>
          {mode === "paper" && <span className="rounded-sm bg-stale-soft px-2 py-0.5 text-[11px] font-medium text-stale">Paper</span>}
        </DialogTitle>
        <DialogDescription className="flex items-baseline gap-2">
          <span>Live</span>
          <span className="text-lg font-semibold text-foreground tabular-nums">{fmt(mark)}</span>
        </DialogDescription>
      </DialogHeader>

      {position && (
        <div className={cn("flex items-center gap-3 rounded-md border px-3 py-2 text-xs", signedSize(position) > 0 ? "border-up/40 bg-up-soft" : "border-down/40 bg-down-soft")}>
          <span className={cn("text-base font-bold tabular-nums", signedSize(position) > 0 ? "text-up" : "text-down")}>
            {signedSize(position) > 0 ? "+" : "−"}
            {position.size}
          </span>
          <div className="flex flex-1 flex-col tabular-nums">
            <span>
              Avg <b>{fmt(position.average_price)}</b>
              {position.stop_loss !== null && <> · SL {fmt(position.stop_loss)}</>}
              {position.take_profit !== null && <> · TP {fmt(position.take_profit)}</>}
            </span>
            <span className={cn("font-semibold", pnl === null ? "text-muted-foreground" : pnl >= 0 ? "text-up" : "text-down")}>{formatSignedUsd(pnl, { decimals: 0 })}</span>
          </div>
          <Button type="button" size="sm" variant="outline" onClick={() => onEdit(position)}>
            Edit
          </Button>
          <Button
            type="button"
            size="sm"
            variant={confirmDelete ? "destructive" : "ghost"}
            disabled={deleting}
            aria-label="Remove position without journaling"
            title="Remove position: deletes it outright, nothing goes to the trade journal"
            onClick={() => remove(position)}
            className={cn(!confirmDelete && "px-2 text-muted-foreground hover:bg-destructive/15 hover:text-destructive")}
          >
            <Trash2Icon />
            {confirmDelete && (deleting ? "Removing…" : "Delete?")}
          </Button>
        </div>
      )}

      <div className="grid grid-cols-2 gap-3">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="cell-lots">Lots</Label>
          <Input id="cell-lots" type="number" min={1} step={1} value={lots} autoFocus onChange={(e) => setLots(e.target.value)} />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="cell-entry">Entry price</Label>
          <div className="flex gap-1.5">
            <EntryPriceInput id="cell-entry" value={entryText} onChange={setEntry} />
            <Button type="button" variant="outline" size="sm" disabled={mark === null} onClick={() => setEntry(mark === null ? "" : mark.toFixed(2))}>
              Live
            </Button>
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="cell-sl">Stop loss</Label>
          <Input id="cell-sl" type="number" step="any" placeholder="Optional" value={stopLoss} onChange={(e) => setStopLoss(e.target.value)} />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="cell-tp">Take profit</Label>
          <Input id="cell-tp" type="number" step="any" placeholder="Optional" value={takeProfit} onChange={(e) => setTakeProfit(e.target.value)} />
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <Label htmlFor="cell-note">Note</Label>
        <Textarea id="cell-note" rows={2} maxLength={2000} placeholder="Why this trade? (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
      </div>

      {error && <p className="text-xs text-destructive">{error}</p>}

      <div className="grid grid-cols-2 gap-3">
        <Button type="button" disabled={!valid || submitting !== null} onClick={() => submit("short")} className="h-10 bg-down text-white hover:bg-down/90">
          {submitting === "short" ? "Selling…" : `Sell ${valid ? lotsValue : ""}`}
        </Button>
        <Button type="button" disabled={!valid || submitting !== null} onClick={() => submit("long")} className="h-10 bg-up text-white hover:bg-up/90">
          {submitting === "long" ? "Buying…" : `Buy ${valid ? lotsValue : ""}`}
        </Button>
      </div>

      {position && (
        <Button type="button" variant="outline" onClick={() => onClose(position)} className="h-10 w-full">
          Close position
        </Button>
      )}
    </>
  )
}
