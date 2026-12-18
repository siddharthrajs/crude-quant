# backend

FastAPI service for the crude quant dashboard (`prod` branch). Every piece of
market data it serves is read from Postgres: contracts, settlements and daily
bars (`qh_contracts`, `qh_settlements`, `qh_daily_bars`), the news-impact
tables and the CNS headlines. This API does not load market data itself;
a separate job keeps those tables current. There is no live price feed.

## Layout

```
app/
  main.py                    FastAPI app: lifespan (news / fundamentals listeners), routes
  config.py                  Settings (env-overridable via .env)
  schemas.py                 Pydantic request/response models for the REST API
  db/
    base.py                  SQLAlchemy async engine/session, Base, get_db dependency
    models.py                ORM models (User)
    seed_admin.py            CLI to create a user directly in Postgres (see Login auth below)
    load_hourly_bars.py      CLI to load the Reuters hourly CSVs (see Historical market data below)
  auth/
    security.py              Password hashing (bcrypt) + JWT create/decode
    dependencies.py          get_current_user dependency
  routers/
    auth.py                  POST /api/auth/login, GET /api/auth/me
  market/
    products.py              Products, contract codes and expiry rules
    curve.py                 Daily curves from qh_daily_bars
    dd.py                    DD (data distribution) engine
alembic/                      DB migrations (see Login auth below)
sql/                          Plain-SQL reference copies of the schema/migrations
```

## Setup

```
py -m venv .venv
.venv\Scripts\pip install -r requirements.txt
```

## Login auth (username/password)

Simple username/password auth backed by Postgres, via SQLAlchemy (async, asyncpg
driver) + Alembic migrations. There is **no public registration endpoint** --
accounts are created with a CLI script.

Set `DATABASE_URL` and `JWT_SECRET_KEY` in `backend/.env` (see `.env.example`).
`DATABASE_URL` must use the `postgresql+asyncpg://` scheme.

Create the schema, then create a user:

```
.venv\Scripts\python -m alembic upgrade head
.venv\Scripts\python -m app.db.seed_admin --username admin --superuser
```

Omit `--password` to have one generated and printed once. The migration's DDL
is also kept as plain SQL for reference in `sql/schema.sql` (current state)
and `sql/migrations/0001_create_users_table.sql` (per-migration) -- Alembic,
not these files, is what actually runs against the database. Regenerate a
migration's `.sql` copy with `alembic upgrade head --sql` (offline mode, no
DB connection needed) whenever a new migration is added.

Endpoints:

| Endpoint          | Description                                                        |
|--------------------|----------------------------------------------------------------------|
| `POST /api/auth/login` | Form body (`username`, `password`); returns `{access_token, token_type}` |
| `GET /api/auth/me`     | `Authorization: Bearer <token>`; returns the current user          |
| `PATCH /api/auth/me`   | JSON body `{current_password, new_username?, new_password?}`; updates the caller's own username/password, returns `{user, access_token}` (a fresh token, since the JWT subject is the username) |
| `POST /api/auth/users` | Superuser-only. JSON body `{username, password, is_superuser?}`; creates a user |

`app/auth/dependencies.py` exposes a `get_current_user` dependency for
protecting other routes (`user: User = Depends(get_current_user)`).

## Historical market data (Reuters hourly CSVs)

Hourly history lives in two tables (migration 0007):

- `contracts` -- one row per named contract (`symbol` such as `CLZ26`, always a
  two-digit year; `product` is the source folder name, e.g. `CL`).
- `hourly_bars` -- one row per contract per hour: bar-close `bid`/`ask` and
  their sizes, plus the bar's `volume`. `ts` is the bar's **start** in UTC.
  `source_generic` is the generic file (c1, c2, ...) the row came from, i.e. the
  contract's curve position at that hour.

The CSVs are kept outside the repo, one folder per product with one file per
generic (`CL/CLc1.csv` ... `CL/CLc20.csv`). Load or top up with:

```
.venv\Scripts\python -m app.db.load_hourly_bars --root "C:\path\to\ohlcv"
.venv\Scripts\python -m app.db.load_hourly_bars --root "C:\path\to\ohlcv" --product CL --dry-run
```

Re-running is safe (existing contract-hours are skipped), so the same command
loads incremental exports. Bars are stored exactly as delivered; readers must
filter them. Known cases: maintenance-hour bars have no volume and a locked
bid = ask; the last bar on a contract's expiry day has blown-out quotes; CL
contracts beyond the 12th generic had ~$1-wide quotes before 2026, so their
mids are not precise enough for fly/double-fly work.

## Fundamental scenarios (Platts Oilgram reports)

`app/fundamentals/` turns the daily Platts Oilgram News and Oilgram Price
Report into crude scenarios with probabilities and Brent ranges, stored in the
`fnd` schema (migration 0016):

- `fnd.reports`, `fnd.report_facts` -- the PDFs read, and one JSON fact sheet
  per report date.
- `fnd.runs` -- one per forecast date (`mode` backtest or live). Setting
  `status` to `complete` fires `pg_notify('fnd_run', <run id>)`, the same push
  pattern as `cns.headlines`.
- `fnd.themes`, `fnd.scenario_sets`, `fnd.scenarios` -- each theme gets sets of
  three exclusive scenarios (bearish / base / bullish) sharing a horizon, each
  with a test fixed when the set opens: a price test on settlements, or a report
  test on what a later Oilgram report says.
- `fnd.forecasts` -- each scenario's probability and Brent range on each run.
- `fnd.resolutions` -- which scenario came true.

Working files (PDFs, text, fact sheets, run files) go under `data/fundamentals/`,
which is git-ignored because it holds licensed Platts content. `pdftotext`
(poppler) must be on PATH. A day's steps, from `backend/`:

```
.venv\Scripts\python -m app.fundamentals.fetch --from 2026-11-11 --to 2026-11-11
.venv\Scripts\python -m app.fundamentals.bundle
```

Then Claude writes `facts/<date>.json` from `bundles/<date>.txt` following
`app/fundamentals/prompts/fact_sheet.md`, and forecasts the day following
`prompts/forecaster.md`. It reads prices only through
`python -m app.fundamentals.prices <date>` and writes the run with
`python -m app.fundamentals.apply_day <spec.json>`. Then:

```
.venv\Scripts\python -m app.fundamentals.load
.venv\Scripts\python -m app.fundamentals.score data\fundamentals\scores.json
```

Last, the bias table for the dashboard's Fundamentals > Bias tab: direction and conviction (low / medium / high /
very-high) on Brent and CL outright plus front (M1-M4), mid (M4-M12) and back (M12-M36) spreads, CL-BZ, GO and HO
cracks and HOGO. `build` puts a curve snapshot from `qh_settlements` (level, 5- and 20-day change, 1-year
percentile per segment) at the top of the bundle, ahead of the report pages:

```
.venv\Scripts\python -m app.fundamentals.bias build
```

Claude reads `bias_bundles/<date>.txt`, writes `bias/<date>.json` following `prompts/bias_table.md`, and checks it
with `python -m app.fundamentals.bias check data\fundamentals\bias\<date>.json`. The tab shows the newest file
(`GET /api/fnd/bias`) and marks what changed since the previous one; no restart needed.

`load` reloads every run file in one transaction and resolves price tests from
`qh_settlements`, so it is safe to re-run. Brent ranges and `brent_ref` tests
are quoted on `REF_CONTRACT` in `app/fundamentals/common.py` (COF27, expires
30 Nov 2026); move it to a later contract before horizons run past that.

## Running

```
.venv\Scripts\uvicorn app.main:app --reload
```

On startup the app starts the CNS news and fundamentals listeners. All
market data endpoints read Postgres on each request.

## Endpoints

| Endpoint                       | Description                                                              |
|---------------------------------|----------------------------------------------------------------------------|
| `GET /health`                    | Liveness check                                                           |

The rest are the routers under `app/routers/`, `app/news_impact/api.py`,
`app/fundamentals/api.py` and `app/news.py`; see `/docs` on a running server.

## Config

All settings in `app/config.py` can be overridden via `backend/.env` (see
`.env.example`) or environment variables of the same name, uppercased
(`CORS_ORIGINS`, `DATABASE_URL`, etc.).
