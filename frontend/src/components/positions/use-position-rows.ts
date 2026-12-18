import { useEffect } from "react"
import { toGridRow, type PositionGridRow } from "@/components/positions/position-grid-row"
import type { Position } from "@/lib/positions-api"
import type { RowStore } from "@/lib/row-store"

/** Keeps `store` in step with `positions`: upserts every position and drops rows that are gone. */
export function usePositionRows(positions: Position[], store: RowStore<PositionGridRow>): void {
  useEffect(() => {
    const keep = new Set(positions.map((p) => String(p.id)))
    const stale = store.getIds().filter((id) => !keep.has(String(id)))
    store.applyDeltas({ upsert: positions.map(toGridRow), remove: stale.length ? stale : undefined })
  }, [positions, store])
}
