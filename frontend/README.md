# frontend

React + Vite dashboard, built on [tradecn](https://tradecn.dev/docs/) (shadcn/ui
on Base UI). Every view reads the backend's REST endpoints, which serve data
from Postgres (settlements, daily bars, positions, news); the only push
channels are the news squawk (`/ws/news`) and the FND feed (`/ws/fnd`).

## Setup

```
npm install
npm run dev
```

By default the app talks to the backend at `http://127.0.0.1:8000`. Override
with `VITE_API_URL` if the backend runs elsewhere; the WebSocket URL is
derived from it (`ws://` in place of `http://`).

## Tabs

- **Home** (`src/components/dashboard/`) — a tradecn
  [`Workspace`](https://tradecn.dev/docs/workspace) holding the news squawk;
  its layout persists per browser in `localStorage`.
- **Curve Lab 2** (`src/components/curve-lab-2/`) — a strategy's forward curve
  day by day from settlements, roll transitions (with daily-bar order flow for
  outrights), distributions, correlations and seasonality.
- **Curve Fitting** (`src/components/curve-fitting/`) — PCA and smooth fits of
  the settlement curve, and every spread / fly scored against fair value.
- **Fundamentals**, **News Impact** — read-only views of studies the backend
  builds.
- **Positions** / **Paper Trade** (`src/components/positions/`) — the personal
  and team books and the trade journal. Prices are typed by the trader (entry
  and exit); open positions are not marked to market.

Data layer:

- `src/lib/api.ts` — the backend's base URLs (`API_URL`, `WS_URL`).
- `src/lib/*-api.ts` — one REST client per backend router.
- `src/lib/conventions.ts` — the crude price convention ($/bbl, 0.01 tick).
- `src/lib/strategy-resolver.ts` — a strategy code + tenor as outright legs.
- `src/components/ui/curve-chart.tsx` — the forward-curve chart: a uPlot line
  over tenors (not time), built the same way tradecn's own `price-chart.tsx`
  is.

## Theme (`src/App.css`)

The color scheme is fixed, not a user setting — an old-school trading
terminal look (amber-on-charcoal, phosphor green up / crimson down, a cyan
accent, sharp corners, monospace set throughout, not just in numeric
columns). It lives entirely in the CSS custom properties tradecn's components
already read (`--background`, `--primary`, `--up`/`--down`, `--chart-1..8`,
etc.) in `App.css`'s `.dark` block — nothing is hardcoded in a component.

`dark` is set on `<html>` in `index.html`, not on a wrapper `<div>`: any
portal-rendered overlay (`Dialog`, `Select`, the command palette) attaches to
`document.body`, and a `.dark` class on an inner div wouldn't be an ancestor
of that portal, so it would render in the light palette regardless of the
rest of the page. Keep it on `<html>` if you touch this again.

## Layout

```
src/
  App.tsx                     Tab switcher
  components/
    <tab>/                    One folder per tab (see above)
    ui/                       tradecn components (installed via the shadcn CLI)
    quote-panel.tsx           App-specific composition on top of tradecn primitives
  hooks/                      use-row-store, use-flash, tradecn's own hooks
  lib/                        row-store, format, price-series, api, the REST clients
```

## Adding a tradecn component

```
npx shadcn@latest add @tradecn/<component-name>
```

`components.json` already registers the `@tradecn` registry. See the root
`CLAUDE.md` for the pinned-version form.
