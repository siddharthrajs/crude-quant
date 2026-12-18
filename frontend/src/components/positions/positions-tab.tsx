import { useCallback, useEffect, useMemo, useState } from "react"
import { PersonalPositionsPanel } from "@/components/positions/personal-positions-panel"
import { PositionsFooter } from "@/components/positions/positions-footer"
import { PositionsGrid } from "@/components/positions/positions-grid"
import { TeamPositionsPanel } from "@/components/positions/team-positions-panel"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useAuth } from "@/hooks/use-auth"
import { getInstruments, getStructures, type InstrumentRecord, type StructureRecord } from "@/lib/api"
import { getJournal, getPositions, type BookMode, type JournalEntry, type Position } from "@/lib/positions-api"
import { useTickStream } from "@/lib/ticks"

type SubTab = "grid" | "stats" | "team"

export interface PositionsTabProps {
  /** Whether the top-level Positions tab is the one showing. This tab stays mounted once the app
   * loads (see `App.tsx`), so the Team panel's own "my sub-tab is active" check alone would only
   * catch a Personal-to-Team switch, not "left Positions parked on Team, a teammate shared something,
   * came back to Positions" -- combined with that check, either becoming true refreshes it. */
  active: boolean
  /** "paper" runs the same tab against the simulated book (separate tables). */
  mode?: BookMode
}

/** One shared tick stream, one instruments/structures fetch and one personal-book fetch for every
 * sub-tab, so a trade booked from the grid shows up in Stats straight away (and vice versa). */
export function PositionsTab({ active, mode = "live" }: PositionsTabProps) {
  const { token } = useAuth()
  const { store: tickStore } = useTickStream()
  const [instruments, setInstruments] = useState<InstrumentRecord[]>([])
  const [structures, setStructures] = useState<StructureRecord[]>([])
  const [positions, setPositions] = useState<Position[]>([])
  const [journal, setJournal] = useState<JournalEntry[]>([])
  const [error, setError] = useState<string | null>(null)
  const [subTab, setSubTab] = useState<SubTab>("grid")

  useEffect(() => {
    const controller = new AbortController()
    Promise.all([getInstruments(controller.signal), getStructures(controller.signal)])
      .then(([i, s]) => {
        setInstruments(i)
        setStructures(s)
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return
      })
    return () => controller.abort()
  }, [])

  const refresh = useCallback(() => {
    if (!token) return
    getPositions(token, "personal", "open", mode)
      .then((p) => {
        setPositions(p)
        setError(null)
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "Could not load positions."))
    getJournal(token, "personal", mode)
      .then(setJournal)
      .catch(() => {
        // Insights are a nice-to-have; a journal-load failure shouldn't block the positions views.
      })
  }, [token, mode])

  useEffect(() => refresh(), [refresh])

  const customStructures = useMemo(() => structures.filter((s) => s.kind === "custom"), [structures])

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 p-2">
      <Tabs value={subTab} onValueChange={(v) => setSubTab(v as SubTab)}>
        <TabsList>
          <TabsTrigger value="grid">Grid</TabsTrigger>
          <TabsTrigger value="stats">Stats</TabsTrigger>
          <TabsTrigger value="team">Team</TabsTrigger>
        </TabsList>
      </Tabs>

      {error && subTab === "grid" && <p className="text-xs text-destructive">{error}</p>}

      {/* Every panel stays mounted once visited, same as the app's top-level tabs. */}
      <div className={subTab === "grid" ? "min-h-0 flex-1" : "hidden"}>
        <PositionsGrid active={active && subTab === "grid"} tickStore={tickStore} instruments={instruments} positions={positions} mode={mode} onChanged={refresh} />
      </div>
      <div className={subTab === "stats" ? "min-h-0 flex-1" : "hidden"}>
        <PersonalPositionsPanel
          tickStore={tickStore}
          instruments={instruments}
          customStructures={customStructures}
          mode={mode}
          positions={positions}
          journal={journal}
          error={error}
          refresh={refresh}
        />
      </div>
      <div className={subTab === "team" ? "min-h-0 flex-1" : "hidden"}>
        <TeamPositionsPanel tickStore={tickStore} active={active && subTab === "team"} mode={mode} />
      </div>

      <PositionsFooter active={active} tickStore={tickStore} positions={positions} journal={journal} mode={mode} />
    </div>
  )
}
