// Contract economics shared by the positions views. Prices are typed by the trader (entry and exit);
// nothing here marks a position to market.

export type Side = "long" | "short"

/** Every product on this desk quotes on a 0.01 tick worth $10 -- so a lot's P&L in dollars is the
 * price move divided into ticks, times $10. Mirrored server-side in `routers/positions.py`'s
 * realized P&L; keep the two in sync if either changes. */
export const TICK_SIZE = 0.01
export const TICK_VALUE_USD = 10
export const PRICE_MULTIPLIER = TICK_VALUE_USD / TICK_SIZE
