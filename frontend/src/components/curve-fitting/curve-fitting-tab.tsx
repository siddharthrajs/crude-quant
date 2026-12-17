import { useState } from "react"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { KinksView } from "./kinks-view"
import { PcaView } from "./pca-view"

// Curve Fitting: one sub-tab per model of the settlement curve. PCA is built; Schwartz–Smith (two-factor, Kalman
// filtered) and Nelson–Siegel / Svensson are placeholders until their backends exist. Kinks scores every structure
// against both the PCA fair value and a smooth fit, and flags where the two agree.

type SubTab = "pca" | "kinks" | "schwartz-smith" | "nelson-siegel"
const SUB_TABS: { id: SubTab; label: string }[] = [
  { id: "pca", label: "PCA" },
  { id: "kinks", label: "Kinks" },
  { id: "schwartz-smith", label: "Schwartz–Smith" },
  { id: "nelson-siegel", label: "Nelson–Siegel" },
]
const STORAGE_KEY = "crude-quant-curve-fitting-subtab"

function loadSubTab(): SubTab {
  try {
    const v = localStorage.getItem(STORAGE_KEY) as SubTab | null
    return v && SUB_TABS.some((t) => t.id === v) ? v : "pca"
  } catch {
    return "pca"
  }
}

const PLANNED: Record<Exclude<SubTab, "pca" | "kinks">, { title: string; body: string }> = {
  "schwartz-smith": {
    title: "Schwartz–Smith two-factor model",
    body: "Log price = a short-term deviation that mean-reverts + a long-term equilibrium that random-walks with drift, estimated by Kalman filter on a panel of tenors (c1, c2, c3, c6, c12, c24, c36). Read-outs: the long-run equilibrium, the short-term deviation, the mean-reversion speed and half-life, and each tenor's model residual.",
  },
  "nelson-siegel": {
    title: "Nelson–Siegel / Svensson",
    body: "A level, slope and curvature (plus a second hump for Svensson) fitted to each day's settlements against time to expiry, weighted by open interest. Read-outs: the fitted parameters through time and each contract's rich/cheap against the smooth curve — most useful from about c12 to c36.",
  },
}

export function CurveFittingTab() {
  const [subTab, setSubTab] = useState<SubTab>(loadSubTab)
  const [visited, setVisited] = useState<Set<SubTab>>(() => new Set([subTab]))
  const choose = (v: SubTab) => {
    setSubTab(v)
    setVisited((s) => (s.has(v) ? s : new Set(s).add(v)))
    try {
      localStorage.setItem(STORAGE_KEY, v)
    } catch {
      /* storage unavailable */
    }
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex justify-center pt-2">
        <Tabs value={subTab} onValueChange={(v) => choose(v as SubTab)}>
          <TabsList>
            {SUB_TABS.map((t) => (
              <TabsTrigger key={t.id} value={t.id}>
                {t.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>
      <div className={subTab === "pca" ? "min-h-0 flex-1" : "hidden"}>{visited.has("pca") && <PcaView />}</div>
      <div className={subTab === "kinks" ? "min-h-0 flex-1" : "hidden"}>{visited.has("kinks") && <KinksView />}</div>
      {(["schwartz-smith", "nelson-siegel"] as const).map((id) => (
        <div key={id} className={subTab === id ? "min-h-0 flex-1 p-6" : "hidden"}>
          <div className="mx-auto max-w-2xl rounded-md border border-dashed border-border p-5 text-sm">
            <div className="mb-1 font-medium">{PLANNED[id].title}</div>
            <p className="text-xs leading-relaxed text-muted-foreground">{PLANNED[id].body}</p>
            <p className="mt-3 text-xs text-muted-foreground">Not built yet — PCA comes first.</p>
          </div>
        </div>
      ))}
    </div>
  )
}
