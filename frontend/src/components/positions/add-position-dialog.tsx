import { useEffect, useMemo, useRef, useState } from "react"
import { CUSTOM_STRATEGY_PREFIX, StrategySelect, TenorPicker, type StrategyOption } from "@/components/positions/strategy-tenor-picker"
import { useLivePrice } from "@/components/positions/use-live-price"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import { useAuth } from "@/hooks/use-auth"
import { CURVE_CONVENTION } from "@/lib/curve-series"
import { formatPrice } from "@/lib/format"
import type { InstrumentRecord, StructureRecord } from "@/lib/api"
import { createPosition, type BookMode, type Position, type Side } from "@/lib/positions-api"
import type { RowStore } from "@/lib/row-store"
import { resolveStrategy, strategyLabel, STRATEGY_CODES, type Leg } from "@/lib/strategy-resolver"
import type { Tick } from "@/lib/ticks"

export interface AddPositionDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  instruments: InstrumentRecord[]
  customStructures: StructureRecord[]
  tickStore: RowStore<Tick>
  onCreated: (position: Position) => void
  mode?: BookMode
}

function compareSortKey(a: number[], b: number[]): number {
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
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

export function AddPositionDialog({ open, onOpenChange, instruments, customStructures, tickStore, onCreated, mode = "live" }: AddPositionDialogProps) {
  const { token } = useAuth()
  const [product, setProduct] = useState("")
  // A standard strategy code ("1MF") or `custom:<id>`, picked separately from the tenor.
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

  const products = useMemo(() => {
    const seen = new Map<string, string>()
    for (const i of instruments) if (!seen.has(i.product)) seen.set(i.product, i.product_label)
    return [...seen.entries()]
  }, [instruments])

  const productStructures = useMemo(
    () => customStructures.filter((s) => s.product === product || s.product === null),
    [customStructures, product],
  )

  // Every month an outright or a quoted 3- or 6-month spread starts in: Brent's quoted 3MS/6MS run past its last
  // outright, so their front months are tenors too (only the strategies they can price will resolve there).
  const tenors = useMemo(() => {
    const listed = instruments
      .filter((i) => i.product === product && ["OUTRIGHT", "3MS", "6MS"].includes(i.instrument_type))
      .sort((a, b) => compareSortKey(a.sort_key, b.sort_key))
      .map((i) => i.tenor.split("-")[0]!)
    return [...new Set(listed)]
  }, [instruments, product])

  // strategy code -> tenor -> legs, for every combination that resolves to live instruments. Only what's
  // live is offered: there's no point letting someone pick a strategy the desk can't currently price.
  const resolvable = useMemo(() => {
    const map = new Map<string, Map<string, Leg[]>>()
    if (!product) return map
    for (const code of STRATEGY_CODES) {
      const byTenor = new Map<string, Leg[]>()
      for (const t of tenors) {
        const legs = resolveStrategy(code, product, t, instruments)
        if (legs) byTenor.set(t, legs)
      }
      if (byTenor.size > 0) map.set(code, byTenor)
    }
    return map
  }, [product, tenors, instruments])

  const availableCodes = useMemo(() => new Set(resolvable.keys()), [resolvable])
  const isCustom = strategyKey?.startsWith(CUSTOM_STRATEGY_PREFIX) ?? false

  // Tenors the grid lets you click: those the chosen strategy prices at, or with no strategy yet, any
  // tenor at least one strategy prices at.
  const enabledTenors = useMemo(() => {
    if (strategyKey && !isCustom) return new Set(resolvable.get(strategyKey)?.keys() ?? [])
    return new Set([...resolvable.values()].flatMap((byTenor) => [...byTenor.keys()]))
  }, [resolvable, strategyKey, isCustom])

  // Derived, not reset via an effect: a pick that stops resolving (live curve rolled, product changed)
  // just reads as unpicked, with no state to keep in sync by hand.
  const effectiveStrategy = useMemo<StrategyOption | null>(() => {
    if (!strategyKey) return null
    if (strategyKey.startsWith(CUSTOM_STRATEGY_PREFIX)) {
      const id = strategyKey.slice(CUSTOM_STRATEGY_PREFIX.length)
      const s = productStructures.find((c) => c.id === id)
      return s ? { key: s.id, label: s.label, legs: s.legs, tenor: null, code: s.id, isCustom: true } : null
    }
    const legs = tenor ? resolvable.get(strategyKey)?.get(tenor) : undefined
    if (!tenor || !legs) return null
    return { key: `${tenor}:${strategyKey}`, label: strategyLabel(strategyKey, tenor), legs, tenor, code: strategyKey, isCustom: false }
  }, [strategyKey, tenor, resolvable, productStructures])

  function pickStrategy(key: string) {
    setStrategyKey(key)
    // A tenor the new strategy can't price is cleared rather than silently swapped for another month.
    if (!key.startsWith(CUSTOM_STRATEGY_PREFIX) && tenor && !resolvable.get(key)?.has(tenor)) setTenor(null)
  }

  const livePrice = useLivePrice(effectiveStrategy?.legs ?? null, tickStore)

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
                onChange={pickStrategy}
                availableCodes={availableCodes}
                customStructures={productStructures}
                disabled={!product}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="add-position-tenor">Tenor</Label>
              <TenorPicker
                id="add-position-tenor"
                tenors={tenors}
                enabled={enabledTenors}
                value={isCustom ? null : tenor}
                onChange={setTenor}
                disabled={!product || isCustom}
                placeholder={!product ? "Pick a product first" : isCustom ? "Set by structure" : "Select a tenor"}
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
              <div className="flex gap-1.5">
                <EntryPriceInput id="add-position-entry" value={entryPrice} onChange={setEntryPrice} />
                <Button type="button" variant="outline" size="sm" disabled={livePrice === null} onClick={() => setEntryPrice(livePrice === null ? "" : livePrice.toFixed(2))}>
                  Use live
                </Button>
              </div>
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
            <span className="text-muted-foreground">Live price</span>
            <span className="font-semibold text-primary tabular-nums">{livePrice === null ? "—" : formatPrice(livePrice, { kind: "decimal", decimals: 2 })}</span>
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
