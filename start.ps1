# Start Cadenzal (Backend + Frontend)
$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$pythonExe = Join-Path $root "backend\.venv\Scripts\python.exe"

if (-not (Test-Path $pythonExe)) {
    Write-Host "Setting up Python virtual environment..." -ForegroundColor Cyan
    Push-Location (Join-Path $root "backend")
    if (Get-Command uv -ErrorAction SilentlyContinue) {
        uv venv .venv --python 3.11
        uv pip install --python .venv\Scripts\python.exe -e ".[dev]"
    } else {
        python -m venv .venv
        .\.venv\Scripts\python.exe -m pip install -e ".[dev]"
    }
    Pop-Location
}

if (-not (Test-Path (Join-Path $root "frontend\node_modules"))) {
    Write-Host "Installing frontend dependencies..." -ForegroundColor Cyan
    Push-Location (Join-Path $root "frontend")
    npm install
    Pop-Location
}

Write-Host "Starting Cadenzal API on http://127.0.0.1:8000 ..." -ForegroundColor Green
$api = Start-Process -FilePath $pythonExe -ArgumentList "-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", "8000" -WorkingDirectory (Join-Path $root "backend") -PassThru

Write-Host "Starting Cadenzal Web UI on http://localhost:5173 ..." -ForegroundColor Cyan
try {
    Push-Location (Join-Path $root "frontend")
    npm run dev
} finally {
    Pop-Location
    if ($api -and -not $api.HasExited) {
        Stop-Process -Id $api.Id -Force -ErrorAction SilentlyContinue
    }
}
