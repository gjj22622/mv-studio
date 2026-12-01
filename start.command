#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "[MV Studio] 請先安裝 Node.js 24+ (macOS: brew install node)"
  exit 1
fi

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "[MV Studio] 請先安裝 FFmpeg (macOS: brew install ffmpeg / Ubuntu: sudo apt install ffmpeg)"
  exit 1
fi

URL="http://127.0.0.1:${PORT:-47920}"
echo "[MV Studio] 啟動本機 AI MV 剪輯工作台 ($URL)..."

if command -v open >/dev/null 2>&1; then
  (sleep 1 && open "$URL") &
elif command -v xdg-open >/dev/null 2>&1; then
  (sleep 1 && xdg-open "$URL") &
fi

exec node src/server.ts
