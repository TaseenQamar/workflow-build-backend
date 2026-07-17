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
"$CLOUDFLARED" tunnel --url http://127.0.0.1:3000 --protocol http2 --no-autoupdate >"$LOG" 2>&1 &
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

echo "==> Waiting until tunnel is publicly reachable…"
READY=0
HOST="${URL#https://}"
for i in $(seq 1 45); do
  # Prefer public DNS — many home routers return NXDOMAIN for *.trycloudflare.com
  IP="$(dig +short @"${DNS_RESOLVER:-1.1.1.1}" "$HOST" A 2>/dev/null | head -1 || true)"
  if [ -n "$IP" ]; then
    CODE="$(curl -sS -m 8 --resolve "$HOST:443:$IP" -o /tmp/wake-tunnel-health.json -w '%{http_code}' "$URL/health" 2>/dev/null || echo 000)"
  else
    CODE="$(curl -sS -m 8 -o /tmp/wake-tunnel-health.json -w '%{http_code}' "$URL/health" 2>/dev/null || echo 000)"
  fi
  if [ "$CODE" = "200" ]; then
    READY=1
    break
  fi
  sleep 2
done

if [ "$READY" != "1" ]; then
  echo "WARNING: Tunnel URL printed but /health is not reachable yet (DNS may still be propagating)."
  echo "Wait 30–60s, then open: $URL/health"
  echo "If that fails, re-run: npm run wake"
else
  echo "Tunnel health OK: $(cat /tmp/wake-tunnel-health.json 2>/dev/null || true)"
fi

# Detect broken local DNS (common cause of Vercel “Backend offline”)
SYS_CODE="$(curl -sS -m 5 -o /dev/null -w '%{http_code}' "$URL/health" 2>/dev/null || echo 000)"
if [ "$READY" = "1" ] && [ "$SYS_CODE" != "200" ]; then
  echo ""
  echo "!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!"
  echo " LOCAL DNS PROBLEM: this Mac cannot resolve $HOST"
  echo " Tunnel works via public DNS (1.1.1.1), but your Wi‑Fi router DNS fails."
  echo " Browsers (and Vercel) will show Backend Offline until you fix DNS."
  echo ""
  echo " Fix (macOS): System Settings → Network → Wi‑Fi → Details → DNS"
  echo "   Add: 1.1.1.1 and 8.8.8.8  (remove only-router DNS if needed)"
  echo " Then:  sudo dscacheutil -flushcache; sudo killall -HUP mDNSResponder"
  echo " Test:  curl -sS $URL/health"
  echo "!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!"
fi

echo ""
echo "=============================================="
echo " Backend local:  http://127.0.0.1:3000"
echo " Tunnel URL:     $URL"
echo "=============================================="
echo ""
echo "BEST: open this exact link once (saves API URL automatically):"
echo "  https://visual-automation-eight.vercel.app/?api=$URL"
echo ""
echo "Or Settings → Backend API URL → paste ONLY:"
echo "  $URL"
echo "Then click Save & Connect (not just paste)."
echo ""
echo "Do NOT paste old URLs. Each wake creates a NEW tunnel."
echo ""
echo "Quick check in browser first:  $URL/health"
echo "  Must show: {\"status\":\"ok\",...}"
echo ""
