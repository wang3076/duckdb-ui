#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
PORT="${PORT:-8765}"

echo "正在启动 DuckDB 本地工作台…"
echo "访问地址：http://127.0.0.1:${PORT}"
echo "按 Ctrl+C 停止服务。"

cd "$DIR"
python3 -m http.server "$PORT" --bind 127.0.0.1 &
SERVER_PID=$!
trap 'kill "$SERVER_PID" 2>/dev/null || true' EXIT

sleep 0.6
if command -v open >/dev/null 2>&1; then
  open "http://127.0.0.1:${PORT}" >/dev/null 2>&1 || true
elif command -v xdg-open >/dev/null 2>&1; then
  xdg-open "http://127.0.0.1:${PORT}" >/dev/null 2>&1 || true
fi

wait "$SERVER_PID"
