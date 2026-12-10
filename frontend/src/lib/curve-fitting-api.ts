// REST client for Curve Fitting (backend/app/routers/curve_fitting.py).

import { API_URL } from "@/lib/api"
import type { CurveLab2Product } from "@/lib/curve-lab-2-api"

export type PcaBasis = "changes" | "levels"

export interface PcaQuery {
  product: CurveLab2Product
  /** Last day of the window (yyyy-mm-dd); blank for the latest settlement. */
  asof?: string
  window: number
  factors: number
  first_slot: number
  slots: number
  basis: PcaBasis
}

/** One structure (spread, fly, ...) at one point on the curve, scored against the PCA fair value on the as-of day. */
export interface PcaStructure {
  id: string
  strategy: string
  strategy_label: string
  /** Slot indexes (0 = the first slot of the fit) of the non-zero legs, and their weights. */
  legs: number[]
  weights: number[]
  /** Generic code (CL2-3-4) and the contracts on the as-of day (CLF27-G27-H27). */
  gd: string
  rd: string
  value: number
  fair: number
  /** value − fair. Positive: rich against the curve's factors; negative: cheap. */
  resid: number
  resid_sd: number
  /** resid / sd of the residual over the window. */
  z: number | null
  /** AR(1) half-life of the residual, settlement days; null when it does not mean-revert. */
  half_life: number | null
  /** Share of the structure's variance the factors explain. */
  factor_share: number | null
  /** $ per unit move of each factor. */
  exposures: number[]
  /** Leg weights neutral to PC1 .. PC(legs−1), first leg fixed; null when not solvable with this many factors. */
  hedge: number[] | null
  z_hedged: number | null
}

export interface PcaFit {
  product: CurveLab2Product
  product_label: string
  asof: string
  window: number
  factors: number
  basis: PcaBasis
  first_slot: number
  /** "c1", "c2", ... */
  slots: string[]
  /** Contract in each slot on the as-of day ("Z26"). */
  refs: string[]
  eigenvalues: number[]
  /** Share of total variance per component (all N). */
  explained: number[]
  /** loadings[i][j]: factor i at slot j. */
  loadings: number[][]
  /** |cos| between each factor's loadings now and on the window before; null without enough history. */
  stability: number[] | null
  /** The window's days, and levels[t][j] / fitted[t][j] on them; scores[t][i]. */
  dates: string[]
  levels: number[][]
  fitted: number[][]
  scores: number[][]
  structures: PcaStructure[]
}

export async function getPca(token: string, q: PcaQuery, signal?: AbortSignal): Promise<PcaFit> {
  const params = new URLSearchParams({
    product: q.product,
    window: String(q.window),
    factors: String(q.factors),
    first_slot: String(q.first_slot),
    slots: String(q.slots),
    basis: q.basis,
  })
  if (q.asof) params.set("asof", q.asof)
  const res = await fetch(`${API_URL}/api/curve-fitting/pca?${params}`, { signal, headers: { Authorization: `Bearer ${token}` } })
  if (!res.ok) {
    const err = await res.json().catch(() => null)
    throw new Error((err && typeof err.detail === "string" && err.detail) || `${res.status} ${res.statusText}`)
  }
  return res.json() as Promise<PcaFit>
}
