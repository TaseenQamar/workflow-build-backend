#!/usr/bin/env bash
# Restart local infra after laptop sleep/wake so the API + public tunnel work again.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "==> Starting PostgreSQL + Redis…"
brew services start postgresql@16 >/dev/null 2>&1 || true
brew services start redis >/dev/null 2>&1 || true
sleep 1

if command -v pg_isready >/dev/null 2>&1; then
  pg_isready || true
elif [ -x /usr/local/opt/postgresql@16/bin/pg_isready ]; then
  /usr/local/opt/postgresql@16/bin/pg_isready || true
fi
redis-cli ping >/dev/null 2>&1 && echo "Redis: PONG" || echo "Redis: not responding"

echo "==> Ensuring NestJS on :3000…"
# Kill stale nest watchers fighting for the port (common after sleep / duplicate starts)
PIDS="$(lsof -nP -iTCP:3000 -sTCP:LISTEN -t 2>/dev/null || true)"
if [ -n "${PIDS:-}" ]; then
  echo "Port 3000 in use by: $PIDS — leaving existing server (curl health)…"
  if curl -sf -m 3 http://127.0.0.1:3000/health >/dev/null; then
    echo "Local backend already healthy."
  else
    echo "Stale process on 3000 — restarting…"
    kill $PIDS 2>/dev/null || true
    sleep 2
    npm run start:dev >/tmp/workflow-backend.log 2>&1 &
    for i in $(seq 1 30); do
      if curl -sf -m 2 http://127.0.0.1:3000/health >/dev/null; then
        echo "Backend started."
        break
      fi
      sleep 1
    done
  fi
else
  npm run start:dev >/tmp/workflow-backend.log 2>&1 &
  echo "Backend starting in background (log: /tmp/workflow-backend.log)…"
  for i in $(seq 1 40); do
    if curl -sf -m 2 http://127.0.0.1:3000/health >/dev/null; then
      echo "Backend healthy."
      break
    fi
    sleep 1
  done
fi

HEALTH="$(curl -sf -m 3 http://127.0.0.1:3000/health || echo FAIL)"
echo "Health: $HEALTH"

CLOUDFLARED="$(command -v cloudflared || true)"
if [ -z "$CLOUDFLARED" ] && [ -x /usr/local/opt/cloudflared/bin/cloudflared ]; then
  CLOUDFLARED=/usr/local/opt/cloudflared/bin/cloudflared
fi

if [ -z "$CLOUDFLARED" ]; then
  echo "cloudflared not found — local only: http://127.0.0.1:3000"
  echo "For Vercel production, install cloudflared and re-run this script."
  exit 0
fi

echo "==> Restarting Cloudflare quick tunnel…"
pkill -f "cloudflared tunnel --url" 2>/dev/null || true
sleep 1

LOG=/tmp/workflow-tunnel.log
: > "$LOG"
"$CLOUDFLARED" tunnel --url http://localhost:3000 --no-autoupdate >"$LOG" 2>&1 &
TUNNEL_PID=$!

URL=""
for i in $(seq 1 40); do
  URL="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$LOG" | head -1 || true)"
  if [ -n "$URL" ]; then
    break
  fi
  sleep 1
done

if [ -z "$URL" ]; then
  echo "Tunnel URL not found yet. Check log: $LOG (pid $TUNNEL_PID)"
  exit 1
fi

echo ""
echo "=============================================="
echo " Backend local:  http://127.0.0.1:3000"
echo " Tunnel URL:     $URL"
echo "=============================================="
echo ""
echo "Open production with the NEW api URL (tunnel changes every restart):"
echo "  https://visual-automation-eight.vercel.app/?api=$URL"
echo ""
echo "Or paste in Settings → Backend API URL:"
echo "  $URL"
echo ""
