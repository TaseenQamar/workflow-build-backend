# Workflow Build Backend

NestJS backend for **workflow-builder** — full automation platform with n8n integration.

## Architecture

```
Angular UI (4200)          NestJS API (3000)           n8n (5678)
     │                           │                          │
     │  POST /api/workflows      │                          │
     │ ─────────────────────────►│  Save JSON → PostgreSQL  │
     │                           │                          │
     │  POST /api/webhooks/...   │                          │
     │ ─────────────────────────►│  Execution Engine        │
     │                           │    ├─ LOCAL (custom)     │
     │                           │    ├─ HYBRID (mixed)     │
     │                           │    └─ N8N (delegate) ───►│
     │                           │                          │
     │  GET /api/executions      │◄── Logs + node steps     │
```

## Execution Modes

| Mode | Description |
|------|-------------|
| `LOCAL` | Custom NestJS engine runs all nodes |
| `N8N` | Entire workflow delegated to n8n webhook |
| `HYBRID` | Custom engine + individual `n8n` nodes |

## Quick Start (Full Stack)

### 1. Install & start infrastructure

```bash
cd workflow-build-backend
nvm use
npm install
npm run docker:up    # PostgreSQL + Redis + n8n
```

Wait ~30 seconds for n8n to start, then open http://localhost:5678 and create an account.

### 2. Create n8n API Key

1. Open http://localhost:5678
2. Settings → API → Create API Key
3. Add to `.env`:
   ```
   N8N_API_KEY=your-api-key-here
   ```

### 3. Setup database

```bash
npm run prisma:generate
npm run prisma:migrate
npm run db:seed
```

### 4. Import n8n workflows

```bash
npm run n8n:import
```

### 5. Start API

```bash
npm run start:dev
```

- API: http://localhost:3000
- Swagger: http://localhost:3000/api/docs
- n8n UI: http://localhost:5678

---

## Test All Features

### Customer Support (LOCAL engine)

```bash
curl -X POST http://localhost:3000/api/webhooks/support-ticket \
  -H "Content-Type: application/json" \
  -d '{"name":"Ali","body":"Payment failed on my subscription"}'
```

### E-commerce (HYBRID engine)

```bash
curl -X POST http://localhost:3000/api/webhooks/new-order \
  -H "Content-Type: application/json" \
  -d '{"orderId":"ORD-1","customerName":"Ali","email":"ali@test.com","total":99}'
```

### AI Content (HYBRID engine)

```bash
curl -X POST http://localhost:3000/api/webhooks/content-topic \
  -H "Content-Type: application/json" \
  -d '{"topic":"Workflow Automation with n8n"}'
```

### n8n Direct Webhook

```bash
curl -X POST http://localhost:3000/api/n8n/webhook/support-ticket \
  -H "Content-Type: application/json" \
  -d '{"name":"Ali","issue":"Payment failed"}'
```

### Check executions

```bash
curl http://localhost:3000/api/executions
curl http://localhost:3000/api/executions/stats
```

### Sync workflow to n8n

```bash
# Get workflow ID from GET /api/workflows
curl -X POST http://localhost:3000/api/workflows/{id}/sync-n8n
```

### n8n health

```bash
curl http://localhost:3000/api/n8n/health
```

---

## API Reference

### Workflows
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/workflows` | List all |
| POST | `/api/workflows` | Create (JSON) |
| GET | `/api/workflows/:id` | Get one |
| PUT | `/api/workflows/:id` | Update |
| DELETE | `/api/workflows/:id` | Delete |
| POST | `/api/workflows/:id/run` | Manual run |
| POST | `/api/workflows/:id/sync-n8n` | Sync to n8n |

### Webhooks & Triggers
| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/api/webhooks/:path` | Trigger workflow |
| GET | `/api/triggers` | List triggers |
| POST | `/api/triggers/:workflowId` | Register trigger |

### Executions
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/executions` | History |
| GET | `/api/executions/stats` | Stats (local + n8n) |
| GET | `/api/executions/:id` | Detail + node logs |

### n8n Integration
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/n8n/health` | Connection status |
| GET | `/api/n8n/workflows` | List n8n workflows |
| POST | `/api/n8n/workflows/import` | Import JSON |
| POST | `/api/n8n/workflows/:workflowId/sync` | Sync local → n8n |
| POST | `/api/n8n/webhook/:path` | Direct n8n trigger |
| POST | `/api/n8n/workflows/:id/activate` | Activate |
| POST | `/api/n8n/workflows/:id/deactivate` | Deactivate |

### Integrations
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET/POST/PUT/DELETE | `/api/integrations` | Manage credentials |

### Scheduler
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/schedules` | List cron jobs |
| POST | `/api/schedules/:workflowId` | Create schedule |

### Nodes
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/nodes/types` | Available node types |

---

## Node Types

| Type | Engine | Description |
|------|--------|-------------|
| `webhook` | LOCAL | Trigger — receives data |
| `http` | LOCAL | REST API call |
| `ai` | LOCAL | OpenAI / Gemini |
| `email` | LOCAL | SendGrid / demo |
| `slack` | LOCAL | Slack message |
| `condition` | LOCAL | if/else branch |
| `delay` | LOCAL | Wait step |
| `code` | LOCAL | Custom JS logic |
| `n8n` | HYBRID | Delegate step to n8n |

---

## Workflow JSON Format

```json
{
  "name": "My Workflow",
  "executionMode": "HYBRID",
  "active": true,
  "definition": {
    "nodes": [
      {
        "id": "n1",
        "type": "webhook",
        "label": "Trigger",
        "position": { "x": 100, "y": 100 },
        "data": { "path": "my-trigger" }
      },
      {
        "id": "n2",
        "type": "ai",
        "label": "AI Step",
        "position": { "x": 100, "y": 250 },
        "data": {
          "provider": "openai",
          "prompt": "Process: {{body}}"
        }
      }
    ],
    "connections": [
      { "from": "n1", "to": "n2" }
    ]
  }
}
```

---

## Environment Variables

```env
PORT=3000
CORS_ORIGIN=http://localhost:4200
DATABASE_URL=postgresql://workflow:workflow_password@localhost:5432/workflow_db
REDIS_HOST=localhost
REDIS_PORT=6379
N8N_BASE_URL=http://localhost:5678
N8N_API_URL=http://localhost:5678/api/v1
N8N_WEBHOOK_URL=http://localhost:5678/webhook
N8N_API_KEY=your-key
OPENAI_API_KEY=optional
GEMINI_API_KEY=optional
SLACK_BOT_TOKEN=optional
SENDGRID_API_KEY=optional
```

---

## Scripts

| Command | Description |
|---------|-------------|
| `npm run start:dev` | Dev server |
| `npm run docker:up` | Start Postgres + Redis + n8n |
| `npm run prisma:migrate` | Run migrations |
| `npm run db:seed` | Seed 4 example workflows |
| `npm run n8n:import` | Import n8n JSON workflows |
| `npm run setup` | Docker + migrate + seed |

---

## Project Structure

```
src/
├── workflow/       # CRUD + n8n sync
├── execution/      # Engine + BullMQ + history
├── node/           # Handlers + execution engine
├── trigger/        # Webhook endpoints
├── integration/    # OpenAI, Gemini, Slack, Email
├── scheduler/      # Cron jobs
├── n8n/            # n8n adapter + JSON converter
└── prisma/         # Database
n8n/workflows/      # Pre-built n8n workflow JSON files
```
