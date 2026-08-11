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
# 8.8.8.8 first — on some PK ISPs, 1.1.1.1 returns NXDOMAIN for *.trycloudflare.com
resolve_ip() {
  local h="$1"
  local ip=""
  ip="$(dig +short @"${DNS_RESOLVER:-8.8.8.8}" "$h" A 2>/dev/null | head -1 || true)"
  if [ -z "$ip" ]; then
    ip="$(dig +short @1.1.1.1 "$h" A 2>/dev/null | head -1 || true)"
  fi
  echo "$ip"
}
for i in $(seq 1 45); do
  IP="$(resolve_ip "$HOST")"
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

echo "$URL" > /tmp/workflow-tunnel-url.txt

if [ "$READY" != "1" ]; then
  echo "WARNING: Tunnel URL printed but /health is not reachable yet (DNS may still be propagating)."
  echo "Wait 30–60s, then open: $URL/health"
  echo "If that fails, re-run: npm run wake"
else
  echo "Tunnel health OK (via public DNS): $(cat /tmp/wake-tunnel-health.json 2>/dev/null || true)"
fi

# Detect broken local DNS (common cause of Vercel / browser “Backend offline”)
SYS_CODE="$(curl -sS -m 5 -o /dev/null -w '%{http_code}' "$URL/health" 2>/dev/null || echo 000)"
DNS_BROKEN=0
if [ "$READY" = "1" ] && [ "$SYS_CODE" != "200" ]; then
  DNS_BROKEN=1
fi

echo ""
echo "=============================================="
echo " Backend local:  http://127.0.0.1:3000"
echo " Tunnel URL:     $URL"
echo "=============================================="

if [ "$DNS_BROKEN" = "1" ]; then
  echo ""
  echo "XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX"
  echo " TUNNEL IS UP — BUT THIS MAC DNS BLOCKS IT"
  echo " Browser cannot open *.trycloudflare.com"
  echo " (macOS resolver → NXDOMAIN). That is why"
  echo " Settings shows Offline /health fails in Chrome."
  echo ""
  echo " FIX DNS NOW (required for tunnel + Vercel):"
  echo "  1) System Settings → Network → Wi‑Fi → Details → DNS"
  echo "  2) Click + and add:  8.8.8.8"
  echo "  3) Click + and add:  1.1.1.1"
  echo "  4) Apply / OK"
  echo "  5) Terminal:"
  echo "       sudo dscacheutil -flushcache"
  echo "       sudo killall -HUP mDNSResponder"
  echo "  6) Test (must print status ok):"
  echo "       curl -sS $URL/health"
  echo "  7) Then open that URL/health in Chrome"
  echo ""
  echo " UNTIL DNS IS FIXED — use local only:"
  echo "  http://localhost:4200"
  echo "  Settings → Use local backend"
  echo "XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX"
  echo ""
else
  echo ""
  echo "BEST: open this exact link once (saves API URL automatically):"
  echo "  https://visual-automation-eight.vercel.app/?api=$URL"
  echo ""
  echo "Or Settings → Backend API URL → paste ONLY:"
  echo "  $URL"
  echo "Then click Save & Connect (not just paste)."
  echo ""
  echo "Quick check in browser:  $URL/health"
  echo "  Must show: {\"status\":\"ok\",...}"
  echo ""
fi

echo "Do NOT paste old URLs. Each wake creates a NEW tunnel."
echo "Saved: /tmp/workflow-tunnel-url.txt"
echo ""
