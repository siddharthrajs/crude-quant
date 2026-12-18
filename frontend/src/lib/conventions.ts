import type { InstrumentConvention } from "@/lib/format"

/** Every crude curve prices in $/bbl, two decimals, on a 0.01 tick -- crude futures' own convention. */
export const CURVE_CONVENTION: InstrumentConvention = { price: { kind: "decimal", decimals: 2 }, tick: 0.01 }
