import { CONSISTENT_RULE, type MonthCell, type MonthStats, type SeasonalityTable } from "@/lib/curve-seasonality"

// The Seasonality view's year × month grid: one row per year's contract, one column per calendar month, with each
// month's statistics underneath. Cells blend from the muted surface toward --up or --down by size, like the
// correlation matrix, but mixed in oklab: oklch would pass through green on the way to --up.

export type SeasonalityMeasure = "change" | "scaled"

const signed = (v: number | null, dp = 2) => (v === null ? "–" : `${v > 0 ? "+" : ""}${v.toFixed(dp)}`.replace("-", "−"))

function cellStyle(v: number, span: number): React.CSSProperties {
  const pct = Math.round(Math.pow(Math.min(1, Math.abs(v) / span), 0.85) * 100)
  return {
    background: `color-mix(in oklab, ${v >= 0 ? "var(--up)" : "var(--down)"} ${pct}%, var(--muted))`,
    color: pct > 55 ? "var(--background)" : undefined,
  }
}

const STAT_ROWS: { label: string; hint: string; text: (s: MonthStats) => string; color?: (s: MonthStats) => number }[] = [
  { label: "Median", hint: "The middle year", text: (s) => signed(s.median), color: (s) => s.median },
  { label: "Mean", hint: "Average of the years", text: (s) => signed(s.mean), color: (s) => s.mean },
  { label: "Mean ex. extremes", hint: "Average without the best and the worst year", text: (s) => signed(s.trimmed) },
  { label: "% up", hint: "Share of years the strategy rose", text: (s) => `${Math.round(s.up)}%` },
  { label: "t-stat", hint: "Mean over its standard error; within ±2 is hard to tell from chance", text: (s) => signed(s.t, 1) },
  { label: "Std dev", hint: "Spread of the years around the mean", text: (s) => s.sd.toFixed(2) },
  { label: "Years", hint: "Complete months counted", text: (s) => String(s.n) },
]

function cellTitle(code: string, c: MonthCell): string {
  return [
    `${code} · ${c.from} → ${c.to}${c.complete ? "" : " (month still running)"}`,
    `${c.start.toFixed(2)} → ${c.end.toFixed(2)}: ${signed(c.change)}`,
    `${signed(c.scaled)} × a normal month's move`,
    `Furthest up ${signed(c.up)}, down ${signed(c.down)}`,
  ].join("\n")
}

export function SeasonalityGrid({
  table,
  stats,
  measure,
  month,
  focusYear,
  excluded,
  onMonth,
  onYear,
  onToggle,
}: {
  table: SeasonalityTable
  stats: (MonthStats | null)[]
  measure: SeasonalityMeasure
  /** Selected column. */
  month: number
  focusYear: number | null
  /** Delivery years left out of the statistics. */
  excluded: number[]
  onMonth: (c: number) => void
  onYear: (year: number) => void
  onToggle: (year: number) => void
}) {
  // Full color at the 90th percentile of the moves, so one extreme month doesn't wash out the rest.
  const sizes = table.rows.flatMap((r) => r.cells.flatMap((c) => (c && c[measure] !== null ? [Math.abs(c[measure])] : []))).sort((a, b) => a - b)
  const span = sizes[Math.floor((sizes.length - 1) * 0.9)] || 1
  const edge = (c: number) => (c === month ? "border-x-2 border-foreground/60" : "border-x-2 border-transparent")
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[760px] table-fixed border-separate border-spacing-y-0.5 text-[11px] tabular-nums">
        <thead>
          <tr>
            <th className="w-40 text-left font-normal text-muted-foreground">Contract</th>
            {table.columns.map((col, c) => (
              <th key={c} className={`p-0 ${edge(c)}`}>
                <button
                  type="button"
                  aria-pressed={c === month}
                  title={`${col.label}: ${col.hint}${stats[c]?.consistent ? `\nConsistent: ${CONSISTENT_RULE}` : ""}`}
                  onClick={() => onMonth(c)}
                  className={`w-full py-0.5 font-medium hover:text-foreground ${c === month ? "text-foreground" : "text-muted-foreground"}`}
                >
                  {col.label}
                  {stats[c]?.consistent && <span aria-label="consistent"> ●</span>}
                </button>
              </th>
            ))}
          </tr>
          {table.generic.map((g, i) => (
            <tr key={i} className="text-muted-foreground">
              <th className="truncate text-left font-normal" title={`${g.code}: where it sat on the curve in each month. c1 is the first contract yet to expire; when the front expires mid-month, the position held for most of the month is shown`}>
                {table.generic.length > 1 ? `Generic ${g.code}` : "Generic"}
              </th>
              {g.cells.map((cell, c) => (
                <td key={c} className={`p-0 text-center ${edge(c)}`} title={`${g.code}: ${cell.hint}`}>
                  {cell.text}
                </td>
              ))}
            </tr>
          ))}
        </thead>
        <tbody>
          {table.rows.map((r) => {
            const typed = r.shift === 0
            const out = !typed && excluded.includes(r.year)
            return (
              <tr key={r.year} className={out ? "opacity-40" : ""}>
                <th className="text-left font-normal whitespace-nowrap">
                  <span className="flex items-center gap-1.5">
                    <input type="checkbox" className={typed ? "invisible" : ""} disabled={typed} checked={!out} onChange={() => onToggle(r.year)} aria-label={`Count ${r.code}`} />
                    <button type="button" title={r.code} aria-pressed={focusYear === r.year} onClick={() => onYear(r.year)} className={`min-w-0 truncate font-mono hover:underline ${typed || focusYear === r.year ? "font-semibold" : "text-muted-foreground"}`}>
                      {r.code}
                    </button>
                  </span>
                </th>
                {r.cells.map((cell, c) => {
                  const v = cell?.[measure] ?? null
                  return (
                    <td key={c} className={`p-0 ${edge(c)}`}>
                      <div
                        className={`py-0.5 text-center ${cell && !cell.complete ? "italic" : ""}`}
                        style={v === null ? undefined : cellStyle(v, span)}
                        title={cell ? cellTitle(r.code, cell) : "No price across this month"}
                      >
                        {v === null ? <span className="text-muted-foreground/50">·</span> : signed(v)}
                      </div>
                    </td>
                  )
                })}
              </tr>
            )
          })}
        </tbody>
        <tfoot>
          {STAT_ROWS.map((s, i) => (
            <tr key={s.label}>
              <th className={`text-left font-medium ${i === 0 ? "pt-1.5" : ""}`} title={s.hint}>
                {s.label}
              </th>
              {stats.map((m, c) => (
                <td key={c} className={`p-0 ${i === 0 ? "pt-1.5" : ""} ${edge(c)}`}>
                  <div className={`py-0.5 text-center ${s.color ? "font-semibold" : "text-muted-foreground"}`} style={m && s.color ? cellStyle(s.color(m), span) : undefined}>
                    {m ? s.text(m) : "–"}
                  </div>
                </td>
              ))}
            </tr>
          ))}
        </tfoot>
      </table>
    </div>
  )
}
