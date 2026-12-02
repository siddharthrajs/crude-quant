# One-shot install for crude-quant on Windows. Run from the repo root:
#   powershell -ExecutionPolicy Bypass -File .\setup.ps1
# Safe to re-run: it reuses an existing venv and never overwrites backend\.env.

# Failures are caught through exit codes below; "Stop" would turn harmless stderr output from py/pip/npm into errors.
$ErrorActionPreference = "Continue"
$root = $PSScriptRoot

function Stop-Setup($msg) {
    Write-Host ""
    Write-Host "SETUP STOPPED: $msg" -ForegroundColor Red
    exit 1
}

# --- Prerequisites ----------------------------------------------------------
Write-Host "Checking prerequisites..." -ForegroundColor Cyan

if (-not (Get-Command py -ErrorAction SilentlyContinue)) {
    Stop-Setup "The Python launcher 'py' was not found. Install Python 3.15 from python.org (tick 'py launcher')."
}
& py -3.15 -c "import sys" 2>$null
if ($LASTEXITCODE -ne 0) {
    Stop-Setup "Python 3.15 is not installed. Install Python 3.15 from python.org; the pinned packages are tested on 3.15."
}
Write-Host "  Python 3.15 OK"

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Stop-Setup "Node.js was not found. Install Node.js 22.13 or newer (LTS) from nodejs.org."
}
$nodeVer = [version]((& node --version).TrimStart("v"))
if ($nodeVer -lt [version]"22.13.0") {
    Stop-Setup "Node.js $nodeVer is too old. Install Node.js 22.13 or newer from nodejs.org."
}
Write-Host "  Node.js $nodeVer OK"

# --- Backend ----------------------------------------------------------------
Write-Host "Installing backend..." -ForegroundColor Cyan
$backend = Join-Path $root "backend"
$venvPy = Join-Path $backend ".venv\Scripts\python.exe"

if (-not (Test-Path $venvPy)) {
    & py -3.15 -m venv (Join-Path $backend ".venv")
    if ($LASTEXITCODE -ne 0) { Stop-Setup "Could not create backend\.venv." }
}
& $venvPy -m pip install --upgrade pip --quiet
& $venvPy -m pip install -r (Join-Path $backend "requirements.txt")
if ($LASTEXITCODE -ne 0) { Stop-Setup "pip install failed (see the output above)." }

$envFile = Join-Path $backend ".env"
if (-not (Test-Path $envFile)) {
    Copy-Item (Join-Path $backend ".env.example") $envFile
    Write-Host "  Created backend\.env from .env.example - fill it in (see SETUP.md)." -ForegroundColor Yellow
} else {
    Write-Host "  backend\.env already exists, left as is."
}

# --- Frontend ---------------------------------------------------------------
Write-Host "Installing frontend..." -ForegroundColor Cyan
Push-Location (Join-Path $root "frontend")
try {
    & npm ci --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { Stop-Setup "npm ci failed (see the output above)." }
} finally {
    Pop-Location
}

Write-Host ""
Write-Host "Install complete. Next: fill in backend\.env, then follow 'First run' in SETUP.md." -ForegroundColor Green
