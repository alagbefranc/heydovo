#!/usr/bin/env bash
# Start vite preview, prerender the 16 EN/FR routes, then assert they exist.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
if [[ -x "$ROOT/.venv/bin/python" ]]; then
  PYTHON="$ROOT/.venv/bin/python"
else
  PYTHON="${PYTHON:-python3}"
fi
PORT="${PREVIEW_PORT:-4173}"
if [[ ! -d dist ]]; then
  echo "dist/ is missing; run npm run build first" >&2
  exit 1
fi

npx vite preview --port "$PORT" --host 127.0.0.1 --strictPort &
PID=$!
cleanup() {
  # npx leaves a child node process; kill both, then only this repo's preview.
  local kids
  kids=$(pgrep -P "$PID" 2>/dev/null || true)
  if [[ -n "$kids" ]]; then
    kill $kids 2>/dev/null || true
  fi
  kill "$PID" 2>/dev/null || true
  pgrep -f "$ROOT/node_modules/.bin/vite preview --port ${PORT} --host 127.0.0.1" | xargs -r kill 2>/dev/null || true
  wait "$PID" 2>/dev/null || true
}
trap cleanup EXIT

ok=0
for i in $(seq 1 40); do
  if curl -sf "http://127.0.0.1:${PORT}/" >/dev/null; then
    ok=1
    break
  fi
  sleep 1
done
if [[ "$ok" -ne 1 ]]; then
  echo "vite preview did not become ready on port ${PORT}" >&2
  exit 1
fi

export PREVIEW_ORIGIN="http://127.0.0.1:${PORT}"
"$PYTHON" prerender.py
"$PYTHON" scripts/assert-prerender.py
