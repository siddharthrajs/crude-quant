import { useEffect, useMemo, useRef, useState } from "react"
import { StrategySelect, TenorPicker, type StrategyOption } from "@/components/positions/strategy-tenor-picker"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import { useAuth } from "@/hooks/use-auth"
import { CURVE_CONVENTION } from "@/lib/conventions"
import { candidateTenors, GRID_PRODUCTS } from "@/lib/positions-grid"
import { createPosition, type BookMode, type Position, type Side } from "@/lib/positions-api"
import { resolveStrategy, strategyLabel, STRATEGY_CODES } from "@/lib/strategy-resolver"

export interface AddPositionDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The book's open positions, so the tenor picker also reaches back to months still held. */
  positions: Position[]
  onCreated: (position: Position) => void
  mode?: BookMode
}

const ENTRY_TICK = CURVE_CONVENTION.tick
const ENTRY_DECIMALS = 2
const ENTRY_MAX_DECIMALS = 3

/** One tick up or down from a typed price. The entry price need not sit on the tick grid, so an
 * off-grid price steps by exactly one tick rather than snapping. Printed at two decimals, three when the
 * price needs them. An empty or unparseable field nudges from zero. */
function nudgePrice(current: string, direction: 1 | -1): string {
  const base = Number(current)
  const from = current.trim() !== "" && Number.isFinite(base) ? base : 0
  const next = Number((from + direction * ENTRY_TICK).toFixed(ENTRY_MAX_DECIMALS))
  return next.toFixed(Math.abs(next * 100 - Math.round(next * 100)) < 1e-6 ? ENTRY_DECIMALS : ENTRY_MAX_DECIMALS)
}

/** A price input that steps by one tick on the arrow keys and on the mouse wheel while it has focus. */
export function EntryPriceInput({ id, value, onChange }: { id: string; value: string; onChange: (value: string) => void }) {
  const ref = useRef<HTMLInputElement>(null)
  const latest = useRef({ value, onChange })
  useEffect(() => {
    latest.current = { value, onChange }
  })

  // Native listener: React's onWheel is passive, so it can't stop the dialog scrolling underneath.
  useEffect(() => {
    const el = ref.current
    if (!el) return
    function onWheel(event: WheelEvent) {
      if (document.activeElement !== el || event.deltaY === 0) return
      event.preventDefault()
      latest.current.onChange(nudgePrice(latest.current.value, event.deltaY < 0 ? 1 : -1))
    }
    el.addEventListener("wheel", onWheel, { passive: false })
    return () => el.removeEventListener("wheel", onWheel)
  }, [])

  return (
    <Input
      ref={ref}
      id={id}
      type="number"
      step={ENTRY_TICK}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return
        e.preventDefault()
        onChange(nudgePrice(value, e.key === "ArrowUp" ? 1 : -1))
      }}
    />
  )
}

export function AddPositionDialog({ open, onOpenChange, positions, onCreated, mode = "live" }: AddPositionDialogProps) {
  const { token } = useAuth()
  const [product, setProduct] = useState("")
  // A standard strategy code ("1MF"), picked separately from the tenor.
  const [strategyKey, setStrategyKey] = useState<string | null>(null)
  const [tenor, setTenor] = useState<string | null>(null)
  const [size, setSize] = useState("1")
  const [side, setSide] = useState<Side>("long")
  const [entryPrice, setEntryPrice] = useState("0.00")
  const [stopLoss, setStopLoss] = useState("")
  const [takeProfit, setTakeProfit] = useState("")
  const [shareWithTeam, setShareWithTeam] = useState(false)
  const [entryNote, setEntryNote] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const products = useMemo(() => GRID_PRODUCTS.map((p) => [p.product, p.label] as const), [])

  // The forward months, reaching back to any month this product is still held at.
  const tenors = useMemo(() => (product ? candidateTenors(product, positions) : []), [product, positions])
  const enabledTenors = useMemo(() => new Set(tenors), [tenors])
  const availableCodes = useMemo(() => new Set<string>(STRATEGY_CODES), [])

  const effectiveStrategy = useMemo<StrategyOption | null>(() => {
    if (!strategyKey || !tenor || !product) return null
    const legs = resolveStrategy(strategyKey, product, tenor)
    if (!legs) return null
    return { key: `${tenor}:${strategyKey}`, label: strategyLabel(strategyKey, tenor), legs, tenor, code: strategyKey }
  }, [strategyKey, tenor, product])

  function reset() {
    setProduct("")
    setStrategyKey(null)
    setTenor(null)
    setSize("1")
    setSide("long")
    setEntryPrice("0.00")
    setStopLoss("")
    setTakeProfit("")
    setShareWithTeam(false)
    setEntryNote("")
    setError(null)
  }

  const sizeValue = Number(size)
  const entryPriceValue = Number(entryPrice)
  const canSubmit =
    Boolean(product) &&
    effectiveStrategy !== null &&
    Number.isInteger(sizeValue) &&
    sizeValue > 0 &&
    entryPrice.trim() !== "" &&
    Number.isFinite(entryPriceValue) &&
    !submitting

  async function submit() {
    if (!token || !canSubmit || !effectiveStrategy) return
    setSubmitting(true)
    setError(null)
    try {
      const position = await createPosition(token, {
        product,
        strategy_code: effectiveStrategy.code,
        strategy_label: effectiveStrategy.label,
        tenor: effectiveStrategy.tenor,
        legs: effectiveStrategy.legs,
        size: sizeValue,
        side,
        average_price: entryPriceValue,
        stop_loss: stopLoss.trim() === "" ? null : Number(stopLoss),
        take_profit: takeProfit.trim() === "" ? null : Number(takeProfit),
        share_with_team: shareWithTeam,
        entry_note: entryNote.trim() === "" ? null : entryNote.trim(),
      }, mode)
      onCreated(position)
      reset()
      onOpenChange(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create the position.")
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset()
        onOpenChange(next)
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{mode === "paper" ? "Add paper position" : "Add position"}</DialogTitle>
          <DialogDescription>Opens in your personal book. Check "Share with team" to also open a linked copy in the team book.</DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-3 gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="add-position-product">Product</Label>
              <Select
                value={product}
                onValueChange={(v) => {
                  setProduct(v as string)
                  setStrategyKey(null)
                  setTenor(null)
                }}
              >
                <SelectTrigger id="add-position-product" className="w-full">
                  <SelectValue>{(v: string) => products.find(([key]) => key === v)?.[1] ?? "Select a product"}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {products.map(([key, label]) => (
                    <SelectItem key={key} value={key}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="add-position-strategy">Strategy</Label>
              <StrategySelect
                id="add-position-strategy"
                value={strategyKey}
                onChange={setStrategyKey}
                availableCodes={availableCodes}
                disabled={!product}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="add-position-tenor">Tenor</Label>
              <TenorPicker
                id="add-position-tenor"
                tenors={tenors}
                enabled={enabledTenors}
                value={tenor}
                onChange={setTenor}
                disabled={!product}
                placeholder={!product ? "Pick a product first" : "Select a tenor"}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="add-position-size">Size (lots)</Label>
              <Input id="add-position-size" type="number" min={1} step={1} value={size} onChange={(e) => setSize(e.target.value)} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="add-position-side">Position</Label>
              <Select value={side} onValueChange={(v) => setSide(v as Side)}>
                <SelectTrigger id="add-position-side">
                  <SelectValue>{(v: Side) => (v === "long" ? "Long" : "Short")}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="long">Long</SelectItem>
                  <SelectItem value="short">Short</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="add-position-entry">Entry price</Label>
              <EntryPriceInput id="add-position-entry" value={entryPrice} onChange={setEntryPrice} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="add-position-stop">Stop loss</Label>
              <Input id="add-position-stop" type="number" step="any" placeholder="Optional" value={stopLoss} onChange={(e) => setStopLoss(e.target.value)} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="add-position-take">Take profit</Label>
              <Input id="add-position-take" type="number" step="any" placeholder="Optional" value={takeProfit} onChange={(e) => setTakeProfit(e.target.value)} />
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="add-position-note">Entry note</Label>
            <Textarea
              id="add-position-note"
              rows={3}
              maxLength={2000}
              placeholder="Why are you putting this trade on? (optional)"
              value={entryNote}
              onChange={(e) => setEntryNote(e.target.value)}
            />
          </div>

          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={shareWithTeam} onCheckedChange={(checked) => setShareWithTeam(checked === true)} />
            Share with team
          </label>

          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>

        <DialogFooter>
          <div className="mr-auto flex items-baseline gap-1.5 text-xs">
            {effectiveStrategy && <span className="font-medium">{effectiveStrategy.label}</span>}
          </div>
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="button" disabled={!canSubmit} onClick={submit}>
            {submitting ? "Adding…" : "Add position"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
