import { useState } from "react"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { CorrelationsView } from "./correlations-view"
import { CurvesView } from "./curves-view"
import { DistributionView } from "./distribution-view"
import { RollTransitionView } from "./roll-transition-view"
import { SeasonalityView } from "./seasonality-view"

// Curve Lab 2: the Curves view (one strategy's forward curve scrubbed day by day) and the Correlations view
// (rolling correlations between two strategies' points) and the Distribution view (a strategy's histogram on the
// days a set of conditions hold) and the Roll transition view (the 2nd-month contract followed across the front's
// expiry, in sections) and the Seasonality view (a contract-month strategy against the same months of earlier years),
// switched by a centered sub-tab nav.

type SubTab = "curves" | "correlations" | "distribution" | "roll" | "seasonality"
const SUB_TABS: SubTab[] = ["curves", "correlations", "distribution", "roll", "seasonality"]
const STORAGE_KEY = "crude-quant-curve-lab-2-subtab"

function loadSubTab(): SubTab {
  try {
    const v = localStorage.getItem(STORAGE_KEY) as SubTab | null
    return v && SUB_TABS.includes(v) ? v : "curves"
  } catch {
    return "curves"
  }
}

export function CurveLab2Tab() {
  const [subTab, setSubTab] = useState<SubTab>(loadSubTab)
  // The Correlations and Distribution views fetch over long ranges, so each mounts only once it is first opened.
  const [visited, setVisited] = useState<Set<SubTab>>(() => new Set([subTab]))

  const choose = (v: SubTab) => {
    setSubTab(v)
    setVisited((s) => (s.has(v) ? s : new Set(s).add(v)))
    try {
      localStorage.setItem(STORAGE_KEY, v)
    } catch {
      /* storage unavailable: it just forgets */
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex justify-center pt-2">
        <Tabs value={subTab} onValueChange={(v) => choose(v as SubTab)}>
          <TabsList>
            <TabsTrigger value="curves">Curves</TabsTrigger>
            <TabsTrigger value="correlations">Correlations</TabsTrigger>
            <TabsTrigger value="distribution">Distribution</TabsTrigger>
            <TabsTrigger value="roll">Roll transition</TabsTrigger>
            <TabsTrigger value="seasonality">Seasonality</TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      {/* Both stay mounted once visited, same as the app's top-level tabs. */}
      <div className={subTab === "curves" ? "min-h-0 flex-1" : "hidden"}>{visited.has("curves") && <CurvesView />}</div>
      <div className={subTab === "correlations" ? "min-h-0 flex-1" : "hidden"}>{visited.has("correlations") && <CorrelationsView />}</div>
      <div className={subTab === "distribution" ? "min-h-0 flex-1" : "hidden"}>{visited.has("distribution") && <DistributionView />}</div>
      <div className={subTab === "roll" ? "min-h-0 flex-1" : "hidden"}>{visited.has("roll") && <RollTransitionView />}</div>
      <div className={subTab === "seasonality" ? "min-h-0 flex-1" : "hidden"}>{visited.has("seasonality") && <SeasonalityView />}</div>
    </div>
  )
}
