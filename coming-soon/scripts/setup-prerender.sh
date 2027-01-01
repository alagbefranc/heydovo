#!/usr/bin/env bash
# Create .venv, install Playwright, and download Chromium.
# CI passes PLAYWRIGHT_WITH_DEPS=1 so system libraries are installed too.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
python3 -m venv .venv
.venv/bin/pip install -U pip
.venv/bin/pip install -r requirements-prerender.txt
if [[ "${PLAYWRIGHT_WITH_DEPS:-}" == "1" ]]; then
  .venv/bin/python -m playwright install --with-deps chromium
else
  .venv/bin/python -m playwright install chromium
fi
