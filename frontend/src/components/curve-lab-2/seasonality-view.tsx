import { useCallback, useEffect, useMemo, useState } from "react"
import { Play } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useAuth } from "@/hooks/use-auth"
import { getCurveSeasonality, type CurveLab2Price, type CurveSeasonality, type DistributionLeg } from "@/lib/curve-lab-2-api"
import { CONSISTENT_RULE, monthStats, seasonalityTable, type SeasonalityRow } from "@/lib/curve-seasonality"
import { strategySuggestions } from "@/lib/strategy-codes"
import { FullscreenPanel } from "./fullscreen-panel"
import { MonthChart, PathChart, type PathMode } from "./seasonality-charts"
import { SeasonalityGrid, type SeasonalityMeasure } from "./seasonality-grid"
import { PartsEditor } from "./parts-editor"
import { fieldClass, useMeta } from "./shared"
import { part, toLegs, type Part } from "./strategy-parts"

// The Seasonality view: one running strategy (CLZ27-F28), or several times their coefficients summed into
// one net strategy (CLZ27-F28 − 0.5 × COZ27-F28), against the same contract months of every earlier year.
// A year × month grid of monthly changes with each month's statistics under it, the years' paths on one calendar,
// and the clicked month year by year. The typed contract is compared with the statistics, never counted in them.
// Backend: app/routers/curve_lab_2_seasonality.py; the maths is in lib/curve-seasonality.ts.

const STORAGE_KEY = "crude-quant-curve-lab-2-seasonality"

interface Persisted {
  /** The strategies summed into the net one. */
  parts: Part[]
  price: CurveLab2Price
  measure: SeasonalityMeasure
  path: PathMode
  /** Draw each earlier year as a grey line on the path chart. */
  showYears: boolean
  yearsBack: "0" | "1" | "2"
  skipLast: number
  /** Delivery years left out of the statistics. */
  excluded: number[]
}

const DEFAULTS: Persisted = { parts: [part()], price: "settle", measure: "change", path: "change", showYears: true, yearsBack: "0", skipLast: 5, excluded: [] }

function loadPersisted(): Persisted {
  try {
    // Older saves held a single code.
    const { code, ...p } = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Partial<Persisted> & { code?: string }
    return { ...DEFAULTS, ...p, parts: Array.isArray(p.parts) && p.parts.length ? p.parts : [part(code ?? "")] }
  } catch {
    return DEFAULTS
  }
}

/** The WTI spread delivering three months after the newest settlement: most of its last year has already traded. */
function defaultCode(latest: string): string {
  const key = Number(latest.slice(0, 4)) * 12 + Number(latest.slice(5, 7)) - 1 + 3
  const tenor = (k: number) => `${"FGHJKMNQUVXZ"[k % 12]}${String(Math.floor(k / 12) % 100).padStart(2, "0")}`
  return `CL${tenor(key)}-${tenor(key + 1)}`
}

function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: { id: T; label: string; hint?: string }[]; onChange: (v: T) => void; label: string }) {
  return (
    <div className="flex overflow-hidden rounded-md border border-input" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          role="radio"
          aria-checked={value === o.id}
          title={o.hint}
          onClick={() => onChange(o.id)}
          className={`h-7 px-2.5 text-xs ${value === o.id ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted"}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

export function SeasonalityView() {
  const { token } = useAuth()
  const { meta, error: metaError } = useMeta(token)
  const [state, setState] = useState<Persisted>(loadPersisted)
  const patch = (p: Partial<Persisted>) => setState((s) => ({ ...s, ...p }))
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
    } catch {
      /* storage unavailable: it just forgets */
    }
  }, [state])

  // Codes are typed, so they are fetched on Run or Enter; once on open with the remembered ones.
  const latest = meta?.products.find((p) => p.root === "CL")?.last ?? ""
  const [submitted, setSubmitted] = useState<DistributionLeg[] | null>(null)
  const [inputError, setInputError] = useState<string | null>(null)
  const submit = (parts: Part[]) => {
    const legs = toLegs(parts, "Strategy")
    if (typeof legs === "string") return setInputError(legs)
    if (!legs.length) return setInputError("Enter a strategy")
    setInputError(null)
    setSubmitted(legs)
  }
  const [autoRan, setAutoRan] = useState(false)
  if (!autoRan && latest) {
    setAutoRan(true)
    const parts = state.parts.some((p) => p.code.trim()) ? state.parts : [part(defaultCode(latest))]
    if (parts !== state.parts) patch({ parts })
    submit(parts)
  }
  const run = () => submit(state.parts)

  const key = submitted ? JSON.stringify({ legs: submitted, price: state.price }) : ""
  const [got, setGot] = useState<{ key: string; data: CurveSeasonality | null; error: string | null }>({ key: "", data: null, error: null })
  useEffect(() => {
    if (!token || !key) return
    const ctl = new AbortController()
    getCurveSeasonality(token, JSON.parse(key) as Parameters<typeof getCurveSeasonality>[1], ctl.signal)
      .then((data) => setGot({ key, data, error: null }))
      .catch((e: unknown) => {
        if (!ctl.signal.aborted) setGot({ key, data: null, error: e instanceof Error ? e.message : "Request failed" })
      })
    return () => ctl.abort()
  }, [token, key])
  const loading = Boolean(key) && got.key !== key
  const data = got.data

  const suggestions = useMemo(() => strategySuggestions("RD", latest, latest), [latest])
  const table = useMemo(() => (data ? seasonalityTable(data, { yearsBack: Number(state.yearsBack), skipLast: state.skipLast }) : null), [data, state.yearsBack, state.skipLast])

  // The month in detail: the clicked one, else the month the market is in now, else the expiry month. A pick
  // belongs to one code and window, since the columns are different months in another.
  const view = `${data?.code}|${state.yearsBack}`
  const [picked, setPicked] = useState<{ view: string; month: number } | null>(null)
  const month = picked?.view === view ? picked.month : table && table.current >= 0 ? table.current : 11
  const [focusYear, setFocusYear] = useState<number | null>(null)

  const counted = useCallback((r: SeasonalityRow) => r.shift > 0 && !state.excluded.includes(r.year), [state.excluded])
  const stats = useMemo(
    () =>
      table
        ? table.columns.map((_, c) =>
            monthStats(
              table.rows.filter(counted).flatMap((r) => {
                const cell = r.cells[c]
                const v = cell?.complete ? cell[state.measure] : null
                return v === null ? [] : [v]
              }),
            ),
          )
        : [],
    [table, counted, state.measure],
  )
  const toggleYear = (year: number) => patch({ excluded: state.excluded.includes(year) ? state.excluded.filter((y) => y !== year) : [...state.excluded, year] })

  const composite = got.key !== "" && (JSON.parse(got.key) as { legs: DistributionLeg[] }).legs.some((l, _, all) => all.length > 1 || l.coef !== 1)
  const years = table?.rows.filter(counted).length ?? 0
  const error = metaError ?? inputError ?? (got.key === key ? got.error : null)

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 overflow-y-auto p-2 text-xs">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
        <div className="flex items-center gap-1.5">
          <span className="font-semibold">Strategy</span>
          <PartsEditor parts={state.parts} onChange={(parts) => patch({ parts })} onSubmit={run} suggestions={suggestions} placeholder='CLZ27-F28 or "brent fly"' what="Net" />
          <Button size="xs" onClick={run} disabled={loading}>
            <Play /> {loading ? "Loading…" : "Run"}
          </Button>
        </div>
        <Segmented
          label="Price"
          value={state.price}
          onChange={(price) => patch({ price })}
          options={[
            { id: "settle", label: "Settle", hint: "Official settlements" },
            { id: "close", label: "Close", hint: "The session's last trade" },
          ]}
        />
        <div className="flex items-center gap-1.5">
          <span className="font-semibold">Window</span>
          <Segmented
            label="Window"
            value={state.yearsBack}
            onChange={(yearsBack) => patch({ yearsBack })}
            options={[
              { id: "0", label: "Last 12M", hint: "The twelve months ending with the first leg's expiry month" },
              { id: "1", label: "12–24M", hint: "The twelve months before those" },
              { id: "2", label: "24–36M", hint: "The twelve months before those again" },
            ]}
          />
        </div>
        <div className="flex items-center gap-1.5">
          <span className="font-semibold">Measure</span>
          <Segmented
            label="Measure"
            value={state.measure}
            onChange={(measure) => patch({ measure })}
            options={[
              { id: "change", label: "Change", hint: "Price change over the month, $/bbl" },
              { id: "scaled", label: "Change ÷ vol", hint: "Change over a normal month's move, judged from the 60 trading days before the month, so 2020 and 2022 don't outweigh quiet years" },
            ]}
          />
        </div>
        <label className="flex items-center gap-1.5" title="Weekdays left out before the first leg's expiry, so an expiry squeeze doesn't pass for seasonality">
          <span className="font-semibold">Skip last</span>
          <input className={`${fieldClass} w-14`} type="number" min={0} max={20} value={state.skipLast} onChange={(e) => patch({ skipLast: Math.min(20, Math.max(0, Math.round(Number(e.target.value)) || 0)) })} />
          <span className="text-muted-foreground">days</span>
        </label>
      </div>

      {error && <div className="text-destructive">{error}</div>}
      {table && data && !table.rows.length && <div className="text-muted-foreground">{data.code} has no prices in this window in any year.</div>}

      {table && data && table.rows.length > 0 && (
        <>
          <section className="rounded-md border border-border p-2">
            <div className="mb-1">
              <span className="font-semibold">{data.code}</span>{" "}
              <span className="text-muted-foreground">
                {data.label} · {state.measure === "change" ? "monthly change, $/bbl" : "monthly change ÷ a normal month's move"} · statistics from {years} earlier year{years === 1 ? "" : "s"}, not {data.code} itself · click a month for detail, a contract to highlight it, untick it to leave it out
              </span>
              {composite && (
                <div className="text-muted-foreground" title="What the strategies add up to, contract by contract; contracts that cancel are left out">
                  Net legs: <span className="font-mono tabular-nums text-foreground">{data.net.map((l) => `${l.weight > 0 ? "+" : "−"}${Number(Math.abs(l.weight).toFixed(4))} ${l.contract}`).join("  ")}</span>
                </div>
              )}
            </div>
            <SeasonalityGrid
              table={table}
              stats={stats}
              measure={state.measure}
              month={month}
              focusYear={focusYear}
              excluded={state.excluded}
              onMonth={(m) => setPicked({ view, month: m })}
              onYear={(y) => setFocusYear((f) => (f === y ? null : y))}
              onToggle={toggleYear}
            />
            <p className="mt-1 text-muted-foreground">
              ● consistent: {CONSISTENT_RULE}. With twelve months tested, one can pass on luck alone. Italic: month still running, not counted.
              {state.yearsBack === "0" && state.skipLast > 0 && ` ${table.columns[11].label} stops ${state.skipLast} weekdays before expiry.`}
            </p>
          </section>

          <div className="grid grid-cols-1 gap-2 xl:grid-cols-2">
            <FullscreenPanel className="flex min-w-0 flex-col">
              {(full) => (
                <>
                  <div className="mb-1 flex flex-wrap items-center gap-2 pr-8">
                    <span className="font-semibold">Seasonal path</span>
                    <Segmented
                      label="Path"
                      value={state.path}
                      onChange={(path) => patch({ path })}
                      options={[
                        { id: "change", label: "From window start", hint: "Every year starts at zero" },
                        { id: "level", label: "Price level" },
                      ]}
                    />
                    <label className="flex items-center gap-1.5" title="Draw each earlier year as a thin grey line. The median and the middle half count those years either way">
                      <input type="checkbox" checked={state.showYears} onChange={(e) => patch({ showYears: e.target.checked })} />
                      Other years
                    </label>
                    {state.showYears && <span className="text-muted-foreground">each thin line is one year's contract</span>}
                  </div>
                  <div className={full ? "min-h-0 flex-1" : ""} style={full ? undefined : { height: 320 }}>
                    <PathChart table={table} mode={state.path} counted={counted} focusYear={focusYear} showYears={state.showYears} revision={`${view}|${state.path}`} />
                  </div>
                </>
              )}
            </FullscreenPanel>
            <FullscreenPanel className="flex min-w-0 flex-col">
              {(full) => (
                <>
                  <div className="mb-1 flex min-h-7 flex-wrap items-center gap-x-3 pr-8 text-muted-foreground">
                    <span className="font-semibold text-foreground">{table.columns[month].label} by year</span>
                    <span>{table.columns[month].hint} · thin line: furthest above and below the month's opening value</span>
                  </div>
                  <div className={full ? "min-h-0 flex-1" : ""} style={full ? undefined : { height: 320 }}>
                    <MonthChart table={table} month={month} counted={counted} revision={`${view}|${month}`} />
                  </div>
                </>
              )}
            </FullscreenPanel>
          </div>
        </>
      )}
    </div>
  )
}
