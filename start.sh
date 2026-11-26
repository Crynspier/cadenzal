#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PYTHON_BIN="$ROOT_DIR/backend/.venv/bin/python"

if [ ! -x "$PYTHON_BIN" ]; then
  echo "Setting up Python virtual environment..."
  (
    cd "$ROOT_DIR/backend"
    if command -v uv >/dev/null 2>&1; then
      uv venv .venv --python 3.11
      uv pip install --python .venv/bin/python -e ".[dev]"
    else
      python3 -m venv .venv
      .venv/bin/pip install -e ".[dev]"
    fi
  )
fi

if [ ! -d "$ROOT_DIR/frontend/node_modules" ]; then
  echo "Installing frontend dependencies..."
  (cd "$ROOT_DIR/frontend" && npm install)
fi

echo "Starting Cadenzal API on http://127.0.0.1:8000 ..."
(cd "$ROOT_DIR/backend" && "$PYTHON_BIN" -m uvicorn app.main:app --host 127.0.0.1 --port 8000) &
API_PID=$!

cleanup() {
  if kill -0 "$API_PID" 2>/dev/null; then
    kill "$API_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

echo "Starting Cadenzal Web UI on http://localhost:5173 ..."
cd "$ROOT_DIR/frontend"
npm run dev
