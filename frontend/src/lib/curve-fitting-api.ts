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

// ---- Kinks: PCA residual and smooth-fit residual together (GET /api/curve-fitting/kinks) ----

export type SmoothMethod = "whittaker" | "nelson-siegel"

export interface KinkQuery extends PcaQuery {
  method: SmoothMethod
  /** Whittaker penalty: higher is smoother. Ignored by Nelson–Siegel. */
  lam: number
  /** |z| both models must reach, with the same sign, for a confirmed kink. */
  threshold: number
  /** Also score the live Lightstreamer curve (latest window only). */
  live?: boolean
}

/** One structure scored on the live curve against the settlement-fitted models. */
export interface LiveKink {
  value: number
  pca_fair: number
  smooth_fair: number
  pca_z: number | null
  smooth_z: number | null
  dist: number
  score: number
  confirmed: boolean
  /** Move since the last settlement, in the structure's PCA residual sd; null after a roll. */
  move_sd: number | null
}

export interface LiveCurve {
  /** Contracts in the slots today. */
  tenors: string[]
  /** Why there is no live scoring (no ticks, too few prices); null when scored. */
  error: string | null
  /** How each slot's level was built ("spread mid", "outright last"); null when it has no price. */
  source?: (string | null)[]
  /** Whether the feed carries an outright for each slot. */
  subscribed?: boolean[]
  /** Newest exchange time among the quotes used (epoch s), and its age in seconds. */
  quote_time?: number | null
  quote_age?: number | null
  /** Slots with a live price. */
  coverage?: number
  /** The slots hold different contracts from the last settlement (an expiry since). */
  rolled?: boolean
  levels?: (number | null)[]
  spread_curve?: { actual: (number | null)[]; smooth: number[]; pca: number[] }
  /** By structure id; only structures whose legs all have a live price. */
  structures?: Record<string, LiveKink>
}

export interface KinkStructure {
  id: string
  strategy: string
  strategy_label: string
  legs: number[]
  weights: number[]
  gd: string
  rd: string
  value: number
  pca_fair: number
  pca_resid: number
  pca_z: number | null
  pca_half_life: number | null
  factor_share: number | null
  hedge: number[] | null
  z_hedged: number | null
  smooth_fair: number
  /** value − smooth fair today. */
  dist: number
  /** Window mean and sd of the distance from the smooth curve. */
  dist_mean: number
  dist_sd: number
  /** (dist − mean) / sd: today against the structure's usual distance from smooth. */
  smooth_z: number | null
  /** |mean| / sd: ≥ 1 means the kink is usually there (structural). */
  persistence: number | null
  smooth_half_life: number | null
  /** min(|pca_z|, |smooth_z|) signed when they agree, else 0. + rich, − cheap. */
  score: number
  confirmed: boolean
  structural: boolean
}

export interface KinkFit {
  product: CurveLab2Product
  product_label: string
  asof: string
  window: number
  factors: number
  basis: PcaBasis
  method: SmoothMethod
  lam: number
  threshold: number
  first_slot: number
  slots: string[]
  refs: string[]
  /** Share of variance the PCA factors explain. */
  explained: number | null
  dates: string[]
  levels: number[][]
  pca_fitted: number[][]
  smooth_fitted: number[][]
  /** As-of 1-month spread curve (slot j minus slot j+1): actual, smooth fit, PCA fit. */
  spread_curve: { actual: number[]; smooth: number[]; pca: number[] }
  structures: KinkStructure[]
  live: LiveCurve | null
}

export async function getKinks(token: string, q: KinkQuery, signal?: AbortSignal): Promise<KinkFit> {
  const params = new URLSearchParams({
    product: q.product,
    window: String(q.window),
    factors: String(q.factors),
    first_slot: String(q.first_slot),
    slots: String(q.slots),
    basis: q.basis,
    method: q.method,
    lam: String(q.lam),
    threshold: String(q.threshold),
  })
  if (q.asof) params.set("asof", q.asof)
  if (q.live) params.set("live", "true")
  const res = await fetch(`${API_URL}/api/curve-fitting/kinks?${params}`, { signal, headers: { Authorization: `Bearer ${token}` } })
  if (!res.ok) {
    const err = await res.json().catch(() => null)
    throw new Error((err && typeof err.detail === "string" && err.detail) || `${res.status} ${res.statusText}`)
  }
  return res.json() as Promise<KinkFit>
}
