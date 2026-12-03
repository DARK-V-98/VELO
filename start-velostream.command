#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

echo "=================================================="
echo "  VeloStream Local Accelerator Server"
echo "=================================================="
echo ""

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js is not installed."
  echo "Download Node.js LTS from: https://nodejs.org/"
  read -r -p "Press Enter to close..."
  exit 1
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -lt 18 ]; then
  echo "[ERROR] Node.js 18 or newer is required (found $(node -v))."
  read -r -p "Press Enter to close..."
  exit 1
fi

if [ ! -d "node_modules" ]; then
  echo "[1/3] Installing dependencies (first run)..."
  npm install
fi

if [ ! -f "dist/index.html" ]; then
  echo "[2/3] Building production UI bundle..."
  npm run build
fi

export PORT="${PORT:-3000}"
export NODE_ENV=production
export DISABLE_HMR=true

echo "[3/3] Starting VeloStream on http://localhost:${PORT}"
echo "Keep this window open while downloading. Press Ctrl+C to stop."
echo ""

(
  for _ in $(seq 1 30); do
    if node -e "fetch('http://127.0.0.1:' + process.env.PORT + '/api/samples').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" >/dev/null 2>&1; then
      open "http://localhost:${PORT}" >/dev/null 2>&1 || true
      break
    fi
    sleep 0.4
  done
) &

npx tsx server.ts
