import { createContext, useContext } from "react"
import type { NewsStream } from "@/lib/news-api"

export interface DashboardData {
  news: NewsStream
  /** Whether the Dashboard tab is the one showing. */
  active: boolean
}

export const DataContext = createContext<DashboardData | null>(null)

export function useDashboardData(): DashboardData {
  const value = useContext(DataContext)
  if (!value) throw new Error("useDashboardData must be used inside <DashboardDataProvider>")
  return value
}
