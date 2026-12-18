import { useMemo, type ReactNode } from "react"
import { DataContext, type DashboardData } from "@/components/dashboard/dashboard-context"
import { useNewsStream } from "@/lib/news-api"

// Everything the home dashboard's panels share, loaded once: the news stream. The panels sit inside dockview,
// which can move them anywhere, so they reach this through context instead of props.

export function DashboardDataProvider({ active, children }: { active: boolean; children: ReactNode }) {
  const news = useNewsStream()
  const data = useMemo<DashboardData>(() => ({ news, active }), [news, active])
  return <DataContext.Provider value={data}>{children}</DataContext.Provider>
}
