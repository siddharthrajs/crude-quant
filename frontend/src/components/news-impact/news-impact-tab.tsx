import { useEffect, useState } from "react"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useAuth } from "@/hooks/use-auth"
import { fmtUtc, getNiStatus, type NiStatus } from "@/lib/news-impact-api"
import { EventsView } from "./events-view"
import { KeywordsView } from "./keywords-view"

// News Impact: panic bursts in the front WTI / Brent outright traced to the FinancialJuice headlines that followed
// them, and the words those headlines share (backend/app/news_impact/). Read-only: the study is built server-side.

type SubTab = "events" | "keywords"

export function NewsImpactTab() {
  const { token } = useAuth()
  const [subTab, setSubTab] = useState<SubTab>("events")
  const [term, setTerm] = useState<string | null>(null)
  const [status, setStatus] = useState<NiStatus | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!token) return
    const ac = new AbortController()
    getNiStatus(token, ac.signal)
      .then((s) => {
        setStatus(s)
        setError(null)
      })
      .catch((e: unknown) => !(e instanceof DOMException && e.name === "AbortError") && setError(e instanceof Error ? e.message : "Could not load status"))
    return () => ac.abort()
  }, [token])

  const b = status?.build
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
            "Not built yet."
          ) : (
            "…"
          )}
          {error && <span className="ml-2 text-destructive">{error}</span>}
        </div>
        <Tabs value={subTab} onValueChange={(v) => setSubTab(v as SubTab)}>
          <TabsList>
            <TabsTrigger value="events">Bursts</TabsTrigger>
            <TabsTrigger value="keywords">Keywords</TabsTrigger>
          </TabsList>
        </Tabs>
      </div>
      <div className={subTab === "events" ? "min-h-0 flex-1" : "hidden"}>
        <EventsView term={term} onClearTerm={() => setTerm(null)} />
      </div>
      <div className={subTab === "keywords" ? "min-h-0 flex-1" : "hidden"}>
        <KeywordsView
          onShowBursts={(t) => {
            setTerm(t)
            setSubTab("events")
          }}
        />
      </div>
    </div>
  )
}
