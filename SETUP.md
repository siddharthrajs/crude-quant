# Setting up crude-quant on a new Windows PC

## 1. Install the prerequisites

| Tool | Version | Where |
|------|---------|-------|
| Python | **3.15** (tick "py launcher" in the installer) | python.org |
| Node.js | **22.13 or newer** (LTS is fine) | nodejs.org |
| Git | any | git-scm.com |
| pdftotext (poppler) | any, on PATH | only for the fundamentals pipeline |

You also need to be on the corporate network/VPN (Lightstreamer, QH API, Platts) and
have access to a Postgres database: ask for the shared `DATABASE_URL`, or use your own.

## 2. Clone and install

```powershell
git clone https://github.com/siddharthrajs/crude-quant.git
cd crude-quant
powershell -ExecutionPolicy Bypass -File .\setup.ps1
```

`setup.ps1` checks the Python and Node versions first and stops with a clear message if
either is wrong. It then creates `backend\.venv`, installs the pinned Python packages,
runs `npm ci` in `frontend\` (exact versions from `package-lock.json`), and creates
`backend\.env` from `.env.example`. It is safe to re-run.

Use `npm ci`, not `npm install`, if you install the frontend by hand: `npm install` may
pull newer versions than the ones tested.

## 3. Fill in `backend\.env`

| Key | Value |
|-----|-------|
| `DATABASE_URL` | `postgresql+asyncpg://user:password@host:5432/dbname` |
| `JWT_SECRET_KEY` | any long random string |
| `LIGHTSTREAMER_USER` | your corporate sign-in, e.g. `first.last@hertshtengroup.com` |
| `QH_API_TOKEN` | your own token from https://qh-api.corp.hertshtengroup.com/apis/auth/ |

Leave `LIGHTSTREAMER_TOKEN` empty; it is written automatically.

## 4. First run (from `backend\`)

```powershell
cd backend
.venv\Scripts\python -m alembic upgrade head        # only for a new, empty database
.venv\Scripts\python -m app.db.seed_admin --username <you> --superuser   # only for a new database
.venv\Scripts\python -m app.lightstreamer.authenticate   # once per machine: sign in with the code it prints
```

If you use the shared database, skip the first two lines and ask for a login instead.

## 5. Start it

Two terminals, from the repo root:

```powershell
cd backend; .venv\Scripts\python -m uvicorn app.main:app --port 8000
```

```powershell
cd frontend; npm run dev
```

Open http://localhost:5173.

To start the API without the live feed (e.g. off the network), set
`$env:LIGHTSTREAMER_AUTOSTART = "false"` before starting the backend.

## Troubleshooting

- **`setup.ps1` cannot be loaded / execution policy** — run it exactly as shown above
  (`powershell -ExecutionPolicy Bypass -File .\setup.ps1`).
- **`npm ci` fails with `EBADENGINE`** — Node.js is too old; install 22.13 or newer.
- **Backend can't reach Lightstreamer / QH** — check you are on the corporate network/VPN.
- **Feed logs refresh failures** — re-run `python -m app.lightstreamer.authenticate`.

More detail: [backend/README.md](backend/README.md), [frontend/README.md](frontend/README.md).
