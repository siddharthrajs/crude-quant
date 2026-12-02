import { useCallback, useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useAuth } from "@/hooks/use-auth"
import { fmtUtc, getNiStatus, startNiUpdate, type NiStatus } from "@/lib/news-impact-api"
import { EventsView } from "./events-view"
import { KeywordsView } from "./keywords-view"

// News Impact: panic bursts in the front WTI / Brent outright (QH time and sales) traced to the FinancialJuice
// headlines that followed them, and the words those headlines share (backend/app/news_impact/). "Update" fetches any
// day not cached yet and rebuilds; it polls the job until it is done, then reloads both views.

type SubTab = "events" | "keywords"

export function NewsImpactTab() {
  const { token } = useAuth()
  const [subTab, setSubTab] = useState<SubTab>("events")
  const [term, setTerm] = useState<string | null>(null)
  const [status, setStatus] = useState<NiStatus | null>(null)
  const [revision, setRevision] = useState(0)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    if (!token) return null
    try {
      const s = await getNiStatus(token)
      setStatus(s)
      setError(null)
      return s
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load status")
      return null
    }
  }, [token])

  useEffect(() => {
    if (!token) return
    const ac = new AbortController()
    getNiStatus(token, ac.signal)
      .then(setStatus)
      .catch((e: unknown) => !(e instanceof DOMException && e.name === "AbortError") && setError(e instanceof Error ? e.message : "Could not load status"))
    return () => ac.abort()
  }, [token])

  // While a job runs, poll it; when it finishes, reload the views.
  const running = status?.job.running ?? false
  useEffect(() => {
    if (!running) return
    const id = setInterval(() => {
      void refresh().then((s) => {
        if (s && !s.job.running) setRevision((r) => r + 1)
      })
    }, 3000)
    return () => clearInterval(id)
  }, [running, refresh])

  const update = async () => {
    if (!token) return
    try {
      await startNiUpdate(token)
      await refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not start the update")
    }
  }

  const b = status?.build
  const job = status?.job
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center justify-between gap-3 px-3 pt-2">
        <div className="min-w-0 text-xs text-muted-foreground">
          {b ? (
            <>
              {b.first_day} → {b.last_day} · WTI {b.days.CL ?? 0} days, {status?.events.CL?.total ?? 0} bursts · Brent {b.days.CO ?? 0} days,{" "}
              {status?.events.CO?.total ?? 0} bursts · built {fmtUtc(b.built_at)} UTC
            </>
          ) : status ? (
            "Not built yet — run an update."
          ) : (
            "…"
          )}
          {error && <span className="ml-2 text-destructive">{error}</span>}
          {job?.error && !job.running && <span className="ml-2 text-destructive">Last update failed: {job.error}</span>}
        </div>
        <Tabs value={subTab} onValueChange={(v) => setSubTab(v as SubTab)}>
          <TabsList>
            <TabsTrigger value="events">Bursts</TabsTrigger>
            <TabsTrigger value="keywords">Keywords</TabsTrigger>
          </TabsList>
        </Tabs>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          {job?.running && (
            <span className="tabular-nums">
              {job.phase}
              {job.detail ? ` · ${job.detail}` : ""}
            </span>
          )}
          <Button size="xs" variant="secondary" disabled={running} onClick={update} title="Fetch any day not cached yet (QH allows ~1 day a minute) and rebuild">
            {running ? "Updating…" : "Update"}
          </Button>
        </div>
      </div>
      <div className={subTab === "events" ? "min-h-0 flex-1" : "hidden"}>
        <EventsView term={term} onClearTerm={() => setTerm(null)} revision={revision} />
      </div>
      <div className={subTab === "keywords" ? "min-h-0 flex-1" : "hidden"}>
        <KeywordsView
          revision={revision}
          onShowBursts={(t) => {
            setTerm(t)
            setSubTab("events")
          }}
        />
      </div>
    </div>
  )
}
