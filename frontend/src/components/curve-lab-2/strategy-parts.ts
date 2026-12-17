import type { DistributionLeg } from "@/lib/curve-lab-2-api"

// A composite strategy as typed: quoted strategies, each times an optional coefficient (blank = 1), summed. Edited
// with parts-editor.tsx, used by the Distribution and Seasonality views.

/** The most the backend takes (MAX_PARTS in curve_lab_2_distribution.py). */
export const MAX_PARTS = 6

/** One quoted strategy in a composite, as typed. */
export interface Part {
  coef: string
  code: string
}

export const part = (code = ""): Part => ({ coef: "", code })

/** A coefficient as typed: blank is 1; otherwise a non-zero number. */
export function parseCoef(s: string): number | undefined {
  const t = s.trim().replace("−", "-")
  if (!t) return 1
  const v = Number(t)
  return Number.isFinite(v) && v !== 0 ? v : undefined
}

/** The typed parts with a code, as legs; a string is the error. */
export function toLegs(parts: Part[], what: string): DistributionLeg[] | string {
  const legs: DistributionLeg[] = []
  for (const p of parts) {
    if (!p.code.trim()) continue
    const coef = parseCoef(p.coef)
    if (coef === undefined) return `${what}: the coefficient on ${p.code.trim()} must be a non-zero number (blank is 1)`
    legs.push({ code: p.code.trim(), coef })
  }
  return legs
}
