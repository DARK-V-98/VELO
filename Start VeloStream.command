#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

echo ""
echo "=================================================="
echo "  VeloStream - Local High-Speed Torrent & HTTP Runner"
echo "=================================================="
echo ""

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "[ERROR] Node.js (v20+) and npm are required."
  echo "Install from https://nodejs.org/ and run this launcher again."
  echo ""
  read -r -p "Press Enter to close..."
  exit 1
fi

if [ ! -d "node_modules" ]; then
  echo "[1/3] Installing dependencies (first-time setup)..."
  npm install
fi

if [ ! -f "dist/index.html" ]; then
  echo "[2/3] Building frontend bundle (first-time setup)..."
  npm run build
fi

export PORT="${PORT:-3000}"
APP_URL="http://localhost:${PORT}"

echo "[3/3] Starting VeloStream server on ${APP_URL}"
echo "Close this window or press Ctrl+C to stop the server."
echo ""

(
  for _ in $(seq 1 40); do
    sleep 0.3
    if node -e "fetch('${APP_URL}/api/snapshot').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
      if command -v open >/dev/null 2>&1; then
        open "${APP_URL}" >/dev/null 2>&1 || true
      elif command -v xdg-open >/dev/null 2>&1; then
        xdg-open "${APP_URL}" >/dev/null 2>&1 || true
      fi
      break
    fi
  done
) &

NODE_ENV=production npm start
