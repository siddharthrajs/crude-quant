import { useMemo, useState } from "react"
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon } from "lucide-react"
import { cn } from "cn"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select"
import type { Leg } from "@/lib/strategy-resolver"
import { MONTH_CODES } from "@/lib/tenor"

export interface StrategyOption {
  key: string
  /** "X26 1MF" for a standard tenor+code strategy; the structure's own label for a custom one. */
  label: string
  legs: Leg[]
  tenor: string | null
  code: string
  isCustom: boolean
}

/** Select values for custom structures carry this prefix so they can't collide with a standard code. */
export const CUSTOM_STRATEGY_PREFIX = "custom:"

const STRATEGY_GROUPS: { heading: string; codes: { code: string; label: string }[] }[] = [
  { heading: "Outright", codes: [{ code: "OUT", label: "Outright" }] },
  { heading: "Spreads", codes: [1, 2, 3, 6, 12].map((n) => ({ code: `${n}MS`, label: `${n}MS` })) },
  { heading: "Flies", codes: [1, 2, 3, 6, 12].map((n) => ({ code: `${n}MF`, label: `${n}MF` })) },
  {
    heading: "Double flies",
    codes: [...[1, 2, 3, 6, 12].map((n) => ({ code: `${n}MDF`, label: `${n}MDF` })), { code: "1MDF12", label: "1MDF12 (1:2)" }],
  },
]

const STANDARD_LABELS = new Map(STRATEGY_GROUPS.flatMap((g) => g.codes.map((c) => [c.code, c.label] as const)))

export interface StrategySelectProps {
  id?: string
  /** A standard strategy code, `custom:<id>`, or null when nothing is picked. */
  value: string | null
  onChange: (value: string) => void
  /** Standard codes that resolve at one or more live tenors; the rest are shown disabled. */
  availableCodes: ReadonlySet<string>
  customStructures: { id: string; label: string }[]
  disabled?: boolean
}

/** Strategy type picked by mouse: standard codes grouped by kind, then the user's custom structures. */
export function StrategySelect({ id, value, onChange, availableCodes, customStructures, disabled }: StrategySelectProps) {
  const customLabels = useMemo(() => new Map(customStructures.map((s) => [`${CUSTOM_STRATEGY_PREFIX}${s.id}`, s.label])), [customStructures])

  return (
    <Select value={value} onValueChange={(v) => v && onChange(v as string)} disabled={disabled}>
      <SelectTrigger id={id} className="w-full">
        <SelectValue>
          {(v: string | null) => (v ? (STANDARD_LABELS.get(v) ?? customLabels.get(v) ?? v) : disabled ? "Pick a product first" : "Select a strategy")}
        </SelectValue>
      </SelectTrigger>
      <SelectContent className="max-h-80">
        {STRATEGY_GROUPS.map((group, i) => (
          <SelectGroup key={group.heading}>
            {i > 0 && <SelectSeparator />}
            <SelectLabel>{group.heading}</SelectLabel>
            {group.codes.map(({ code, label }) => (
              <SelectItem key={code} value={code} disabled={!availableCodes.has(code)}>
                {label}
              </SelectItem>
            ))}
          </SelectGroup>
        ))}
        {customStructures.length > 0 && (
          <SelectGroup>
            <SelectSeparator />
            <SelectLabel>Custom</SelectLabel>
            {customStructures.map((s) => (
              <SelectItem key={s.id} value={`${CUSTOM_STRATEGY_PREFIX}${s.id}`}>
                {s.label}
              </SelectItem>
            ))}
          </SelectGroup>
        )}
      </SelectContent>
    </Select>
  )
}

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

function tenorName(tenor: string): string {
  const month = MONTH_CODES.indexOf(tenor[0] ?? "")
  return month < 0 ? tenor : `${MONTH_NAMES[month]} ${tenor.slice(1)}`
}

export interface TenorPickerProps {
  id?: string
  /** Every listed tenor for the product, front to back. */
  tenors: string[]
  /** The tenors that can be picked right now; listed ones outside this set are greyed out. */
  enabled: ReadonlySet<string>
  value: string | null
  onChange: (tenor: string) => void
  disabled?: boolean
  placeholder?: string
}

/** A year-by-year month grid: one page per contract year, twelve month cells, unpriceable months greyed out. */
export function TenorPicker({ id, tenors, enabled, value, onChange, disabled, placeholder = "Select a tenor" }: TenorPickerProps) {
  const [open, setOpen] = useState(false)
  const years = useMemo(() => [...new Set(tenors.map((t) => t.slice(1)))], [tenors])
  const listed = useMemo(() => new Set(tenors), [tenors])
  const [yearIndex, setYearIndex] = useState(0)

  function openAt() {
    // Land on the picked tenor's year, else the first year with anything pickable.
    const target = value ? value.slice(1) : tenors.find((t) => enabled.has(t))?.slice(1)
    setYearIndex(Math.max(0, target ? years.indexOf(target) : 0))
  }

  const year = years[yearIndex]

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) openAt()
        setOpen(next)
      }}
    >
      <PopoverTrigger
        id={id}
        disabled={disabled}
        render={
          <Button
            type="button"
            variant="outline"
            className={cn("h-8 w-full justify-between px-2.5 font-normal", !value && "text-muted-foreground")}
          />
        }
      >
        <span className="truncate tabular-nums">{value ? `${value} · ${tenorName(value)}` : placeholder}</span>
        <ChevronDownIcon className="size-4 text-muted-foreground" />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 gap-2">
        <div className="flex items-center justify-between">
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Previous year" disabled={yearIndex <= 0} onClick={() => setYearIndex((i) => i - 1)}>
            <ChevronLeftIcon />
          </Button>
          <span className="text-sm font-medium tabular-nums">{year ? `20${year}` : "No tenors"}</span>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Next year"
            disabled={yearIndex >= years.length - 1}
            onClick={() => setYearIndex((i) => i + 1)}
          >
            <ChevronRightIcon />
          </Button>
        </div>
        {year && (
          <div className="grid grid-cols-4 gap-1">
            {MONTH_NAMES.map((name, m) => {
              const tenor = `${MONTH_CODES[m]}${year}`
              const pickable = listed.has(tenor) && enabled.has(tenor)
              const selected = tenor === value
              return (
                <button
                  key={tenor}
                  type="button"
                  disabled={!pickable}
                  title={pickable ? tenor : listed.has(tenor) ? `${tenor}: not priceable for this strategy` : `${tenor}: not listed`}
                  onClick={() => {
                    onChange(tenor)
                    setOpen(false)
                  }}
                  className={cn(
                    "flex flex-col items-center rounded-md border border-transparent py-1 text-xs transition-colors",
                    pickable && "hover:bg-accent hover:text-accent-foreground",
                    !pickable && "cursor-not-allowed opacity-30",
                    selected && "border-primary bg-primary/15 text-primary",
                  )}
                >
                  <span className="font-semibold">{MONTH_CODES[m]}</span>
                  <span className="text-[10px] text-muted-foreground">{name}</span>
                </button>
              )
            })}
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
