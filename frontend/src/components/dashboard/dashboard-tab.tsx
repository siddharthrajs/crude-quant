import { useCallback, useState } from "react"
import { Button } from "@/components/ui/button"
import { StatusBar } from "@/components/ui/status-bar"
import { Workspace, type WorkspaceApi } from "@/components/ui/workspace"
import { DashboardDataProvider } from "@/components/dashboard/dashboard-data"
import { NewsPanel } from "@/components/dashboard/news-panel"
import { useAuth } from "@/hooks/use-auth"

// The home dashboard: a tradecn Workspace, so every panel can be dragged, tabbed, floated or resized, and the
// arrangement is remembered. Panels read their data from DashboardDataProvider, wherever the dock puts them.

// v2: the layout holds only the news panel; a v1 layout names panels that no longer exist.
const LAYOUT_KEY = "dashboard.workspace.v2"

// Defined once at module level: a new object would re-render every panel.
const PANELS = { news: NewsPanel }
type Kind = keyof typeof PANELS
const TITLES: Record<Kind, string> = { news: "News squawk" }

/** The news squawk, filling the workspace. */
function seedLayout(api: WorkspaceApi) {
  api.addPanel({ kind: "news", id: "news", title: TITLES.news, focus: false })
}

function readSavedLayout(): unknown {
  try {
    const raw = localStorage.getItem(LAYOUT_KEY)
    return raw ? JSON.parse(raw) : undefined
  } catch {
    return undefined
  }
}

function DashboardBody() {
  const { user } = useAuth()
  const [api, setApi] = useState<WorkspaceApi | null>(null)
  const [saved] = useState(readSavedLayout)

  const reset = useCallback(() => {
    if (!api) return
    api.clear()
    seedLayout(api)
  }, [api])

  const save = useCallback((layout: unknown) => {
    try {
      localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout))
    } catch {
      // Storage full or unavailable: the arrangement simply isn't remembered this session.
    }
  }, [])

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-2 py-1.5 text-xs">
        <span className="text-muted-foreground">Drag a tab to dock it, Shift+drag to float.</span>
        <div className="ml-auto flex items-center gap-1">
          {(Object.keys(PANELS) as Kind[]).map((kind) => (
            <Button key={kind} type="button" variant="outline" size="xs" disabled={!api} onClick={() => api?.addPanel({ kind, id: kind, title: TITLES[kind] })} title={`Show ${TITLES[kind]} (focuses it if already open)`}>
              {TITLES[kind]}
            </Button>
          ))}
          <Button type="button" variant="ghost" size="xs" disabled={!api} onClick={reset}>
            Reset layout
          </Button>
        </div>
      </div>

      <Workspace className="min-h-0 flex-1" panels={PANELS} defaultLayout={saved} seed={seedLayout} onReady={setApi} onLayoutChange={save} onLayoutError={(reason) => console.warn("dashboard layout", reason)} watermark="No panels — add one from the bar above." />

      <StatusBar
        environment={{ label: "SANDBOX", tone: "primary" }}
        clocks={[
          { label: "London", zone: "Europe/London" },
          { label: "New York", zone: "America/New_York" },
          { label: "IST", zone: "Asia/Kolkata" },
        ]}
        user={user?.username}
      />
    </div>
  )
}

export interface DashboardTabProps {
  /** Whether the Dashboard tab is the one showing (the tab stays mounted once visited). */
  active: boolean
}

export function DashboardTab({ active }: DashboardTabProps) {
  return (
    <DashboardDataProvider active={active}>
      <DashboardBody />
    </DashboardDataProvider>
  )
}
