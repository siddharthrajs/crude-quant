import { Plus, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { StrategySuggestion } from "@/lib/strategy-codes"
import { fieldClass } from "./shared"
import { StrategyInput } from "./strategy-input"
import { MAX_PARTS, part, type Part } from "./strategy-parts"

/** A composite strategy's parts: [coef] × [QH code], summed; "+ strategy" adds a part, × removes one. */
export function PartsEditor({
  parts,
  onChange,
  onSubmit,
  suggestions,
  placeholder,
  what,
}: {
  parts: Part[]
  onChange: (parts: Part[]) => void
  onSubmit: () => void
  suggestions: StrategySuggestion[]
  placeholder: string
  what: string
}) {
  const set = (i: number, p: Partial<Part>) => onChange(parts.map((x, j) => (j === i ? { ...x, ...p } : x)))
  const many = parts.length > 1
  return (
    <div className={`flex flex-wrap items-center gap-1 ${many ? "rounded-md border border-dashed border-border px-1 py-0.5" : ""}`}>
      {parts.map((p, i) => (
        <div key={i} className="flex items-center gap-0.5">
          {i > 0 && <span className="px-0.5 text-muted-foreground">+</span>}
          <input
            className={`${fieldClass} w-12 tabular-nums`}
            placeholder="1"
            inputMode="decimal"
            value={p.coef}
            onChange={(e) => set(i, { coef: e.target.value })}
            onKeyDown={(e) => e.key === "Enter" && onSubmit()}
            aria-label={`${what} strategy ${i + 1} coefficient`}
            title="Coefficient (blank = 1, negative to subtract)"
          />
          <span className="text-muted-foreground">×</span>
          <StrategyInput className="w-36" placeholder={placeholder} value={p.code} onChange={(code) => set(i, { code })} onSubmit={onSubmit} suggestions={suggestions} aria-label={`${what} strategy ${i + 1} QH code`} />
          {many && (
            <Button size="icon-xs" variant="ghost" onClick={() => onChange(parts.filter((_, j) => j !== i))} aria-label={`Remove ${what} strategy ${i + 1}`} title="Remove this strategy">
              <X />
            </Button>
          )}
        </div>
      ))}
      <Button size="xs" variant="ghost" disabled={parts.length >= MAX_PARTS} onClick={() => onChange([...parts, part()])} title={`Add a strategy to ${what} (up to ${MAX_PARTS})`}>
        <Plus /> strategy
      </Button>
    </div>
  )
}
