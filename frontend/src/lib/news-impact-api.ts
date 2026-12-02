// REST client for the news-impact study (backend/app/news_impact/api.py): panic bursts in the front CL / CO outright
// traced to the FinancialJuice headlines published after them, and the words those headlines share.
// Same manual-Authorization-header shape as `dd-api.ts`.

import { API_URL } from "@/lib/api"

export type NiProduct = "CL" | "CO"

export interface NiHeadline {
  id: number
  title: string
  category: string
  kind: "narrative" | "calendar" | string
  link: string | null
  /** ISO 8601, UTC. */
  published_at: string
  /** Seconds after the burst onset the headline was published (FinancialJuice trails the market ~38 s). */
  lag_s: number
  /** How typical that lag is, 0-1. */
  weight: number
  is_primary: boolean
}

export interface NiEvent {
  id: number
  product: NiProduct
  contract: string
  onset: string
  peak: string
  burst_end: string
  price_before: number
  direction: -1 | 0 | 1
  /** Ticks from just before onset to 60 s after. */
  move_ticks: number
  /** Furthest excursion in the 60 s from onset, signed. */
  peak_ticks: number
  range_ticks: number
  volume: number
  sweeps: number
  net_aggr: number
  range_ratio: number
  vol_ratio: number
  score: number
  scheduled: boolean
  primary: NiHeadline | null
  n_headlines: number
}

export interface NiNearby {
  id: number
  title: string
  category: string
  kind: string
  published_at: string
  offset_s: number
}

export interface NiEventDetail extends Omit<NiEvent, "primary" | "n_headlines"> {
  headlines: NiHeadline[]
  nearby: NiNearby[]
  /** Per second, t relative to onset; null when the day's trades are not cached. */
  trace: { t: number[]; px: number[]; vol: number[]; net: number[] } | null
}

export interface NiStatus {
  job: { running: boolean; phase: string; detail: string | null; error: string | null; finished_at: string | null }
  cached_days: Record<NiProduct, number>
  build: { id: number; built_at: string; first_day: string | null; last_day: string | null; days: Record<string, number> } | null
  events: Partial<Record<NiProduct, { total: number; scheduled: number }>>
  lag_window: [number, number]
}

export interface NiTerm {
  term: string
  n: number
  hits: number
  hit_rate: number
  lift: number | null
  z: number | null
  stories: number
  up_share: number | null
  mean_move: number | null
  median_range_ratio: number
  examples: { id: number; title: string; event_id: number }[]
}

export interface NiKeywords {
  n_headlines: number
  base_rate: number | null
  terms: NiTerm[]
}

export interface NiTermHeadline {
  id: number
  title: string
  category: string
  published_at: string
  event_id: number | null
  lag_s: number | null
  event_move: number | null
  range_ratio: number | null
}

async function call<T>(token: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...(init?.headers ?? {}) },
  })
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}: ${await res.text().catch(() => "")}`)
  return res.json() as Promise<T>
}

const q = (p: Record<string, string | number | undefined | null>) =>
  new URLSearchParams(Object.entries(p).filter(([, v]) => v !== undefined && v !== null && v !== "").map(([k, v]) => [k, String(v)])).toString()

export const getNiStatus = (token: string, signal?: AbortSignal) => call<NiStatus>(token, "/api/news-impact/status", { signal })
export const startNiUpdate = (token: string, fetchMissing = true) =>
  call<NiStatus["job"]>(token, `/api/news-impact/update?${q({ fetch: String(fetchMissing) })}`, { method: "POST" })
export const getNiEvents = (token: string, product: NiProduct | "all", term: string | null, signal?: AbortSignal) =>
  call<NiEvent[]>(token, `/api/news-impact/events?${q({ product, term })}`, { signal })
export const getNiEvent = (token: string, id: number, signal?: AbortSignal) => call<NiEventDetail>(token, `/api/news-impact/events/${id}`, { signal })
export const getNiKeywords = (token: string, product: NiProduct, scope: "relevant" | "all", minN: number, signal?: AbortSignal) =>
  call<NiKeywords>(token, `/api/news-impact/keywords?${q({ product, scope, min_n: minN })}`, { signal })
export const getNiTermHeadlines = (token: string, term: string, product: NiProduct, scope: "relevant" | "all", signal?: AbortSignal) =>
  call<NiTermHeadline[]>(token, `/api/news-impact/headlines?${q({ term, product, scope })}`, { signal })

/** "10-20 15:12:17" in UTC. */
export function fmtUtc(iso: string): string {
  const d = new Date(iso)
  const p = (n: number) => String(n).padStart(2, "0")
  return `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`
}

/** The feed stores a mangled apostrophe ("Ukraine�s"); between two letters that is what it was. */
export function cleanTitle(title: string): string {
  return title.replace(/(\p{L})�(\p{L})/gu, "$1’$2")
}

export const CATEGORY_LABEL: Record<string, string> = { oil_direct: "OIL", geo_risk: "GEO", irrelevant: "OTHER" }
