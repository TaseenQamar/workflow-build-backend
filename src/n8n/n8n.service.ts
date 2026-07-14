import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { IntegrationType } from '@prisma/client';
import { N8nConverterService } from './n8n-converter.service';
import { WorkflowDefinition } from '../common/types/workflow.types';

@Injectable()
export class N8nService {
  private readonly logger = new Logger(N8nService.name);
  private readonly baseUrl: string;
  private readonly apiUrl: string;
  private readonly webhookUrl: string;

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly converter: N8nConverterService,
  ) {
    this.baseUrl = this.config.get<string>('N8N_BASE_URL', 'http://localhost:5678');
    this.apiUrl = this.config.get<string>('N8N_API_URL', 'http://localhost:5678/api/v1');
    this.webhookUrl = this.config.get<string>('N8N_WEBHOOK_URL', 'http://localhost:5678/webhook');
  }

  private async getApiKey(): Promise<string> {
    const envKey = this.config.get<string>('N8N_API_KEY', '');
    if (envKey) return envKey;

    const integration = await this.prisma.integration.findFirst({
      where: { type: IntegrationType.N8N, active: true },
    });
    if (integration?.config && typeof integration.config === 'object') {
      const cfg = integration.config as Record<string, unknown>;
      return String(cfg['apiKey'] ?? '');
    }
    return '';
  }

  private async headers(): Promise<Record<string, string>> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    const key = await this.getApiKey();
    if (key) h['X-N8N-API-KEY'] = key;
    return h;
  }

  async checkHealth(): Promise<{ connected: boolean; api: boolean; webhook: boolean }> {
    let api = false;
    let webhook = false;

    try {
      const healthRes = await fetch(`${this.baseUrl}/healthz`);
      api = healthRes.ok;
    } catch {
      api = false;
    }

    if (!api) {
      try {
        const res = await fetch(`${this.apiUrl}/workflows`, {
          headers: await this.headers(),
        });
        api = res.status !== 401 && res.status < 500;
      } catch {
        api = false;
      }
    }

    webhook = api;
    return { connected: api, api, webhook };
  }

  async getWorkflows() {
    const res = await fetch(`${this.apiUrl}/workflows`, {
      headers: await this.headers(),
    });
    if (!res.ok) {
      const err = await res.text();
      throw new Error(`n8n getWorkflows failed: ${res.status} ${err}`);
    }
    const data = (await res.json()) as { data?: unknown[] };
    return data.data ?? [];
  }

  async getWorkflow(id: string) {
    const res = await fetch(`${this.apiUrl}/workflows/${id}`, {
      headers: await this.headers(),
    });
    if (!res.ok) throw new Error(`n8n workflow ${id} not found`);
    return res.json();
  }

  async getExecutions(limit = 20) {
    const res = await fetch(`${this.apiUrl}/executions?limit=${limit}`, {
      headers: await this.headers(),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { data?: unknown[] };
    return data.data ?? [];
  }

  async getExecution(id: string) {
    const res = await fetch(`${this.apiUrl}/executions/${id}`, {
      headers: await this.headers(),
    });
    if (!res.ok) throw new Error(`n8n execution ${id} not found`);
    return res.json();
  }

  async triggerWebhook<T = Record<string, unknown>>(
    path: string,
    payload: Record<string, unknown>,
  ): Promise<T> {
    const url = `${this.webhookUrl}/${path}`;
    this.logger.log(`Triggering n8n webhook: ${url}`);

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const err = await res.text();
      throw new Error(`n8n webhook failed: ${res.status} ${err}`);
    }

    const text = await res.text();
    if (!text) return {} as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return { raw: text } as T;
    }
  }

  async importWorkflow(workflowJson: Record<string, unknown>) {
    const res = await fetch(`${this.apiUrl}/workflows`, {
      method: 'POST',
      headers: await this.headers(),
      body: JSON.stringify(workflowJson),
    });

    if (!res.ok) {
      const err = await res.text();
      throw new Error(`n8n import failed: ${res.status} ${err}`);
    }

    const created = (await res.json()) as { id: string };
    await this.activateWorkflow(created.id);
    return created;
  }

  async updateWorkflow(id: string, workflowJson: Record<string, unknown>) {
    const res = await fetch(`${this.apiUrl}/workflows/${id}`, {
      method: 'PUT',
      headers: await this.headers(),
      body: JSON.stringify({ ...workflowJson, id }),
    });
    if (!res.ok) {
      const err = await res.text();
      throw new Error(`n8n update failed: ${res.status} ${err}`);
    }
    return res.json();
  }

  async activateWorkflow(id: string) {
    const res = await fetch(`${this.apiUrl}/workflows/${id}/activate`, {
      method: 'POST',
      headers: await this.headers(),
    });
    if (!res.ok) {
      const err = await res.text();
      throw new Error(`n8n activate failed: ${res.status} ${err}`);
    }
    return res.json();
  }

  async deactivateWorkflow(id: string) {
    const res = await fetch(`${this.apiUrl}/workflows/${id}/deactivate`, {
      method: 'POST',
      headers: await this.headers(),
    });
    if (!res.ok) {
      const err = await res.text();
      throw new Error(`n8n deactivate failed: ${res.status} ${err}`);
    }
    return res.json();
  }

  async deleteWorkflow(id: string) {
    const res = await fetch(`${this.apiUrl}/workflows/${id}`, {
      method: 'DELETE',
      headers: await this.headers(),
    });
    if (!res.ok && res.status !== 404) {
      const err = await res.text();
      throw new Error(`n8n delete failed: ${res.status} ${err}`);
    }
  }

  async syncLocalWorkflow(
    workflowId: string,
    name: string,
    definition: WorkflowDefinition,
    existingN8nId?: string | null,
  ) {
    const webhookPath = this.converter.extractWebhookPath(definition);
    const n8nJson = this.converter.toN8nWorkflow(name, definition, webhookPath ?? undefined);

    let n8nWorkflowId = existingN8nId;

    if (existingN8nId) {
      try {
        await this.updateWorkflow(existingN8nId, n8nJson);
        await this.activateWorkflow(existingN8nId);
      } catch {
        const created = await this.importWorkflow(n8nJson);
        n8nWorkflowId = created.id;
      }
    } else {
      const created = await this.importWorkflow(n8nJson);
      n8nWorkflowId = created.id;
    }

    return { n8nWorkflowId, n8nWebhookPath: webhookPath };
  }

  async importFromFile(filePath: string) {
    const { readFileSync } = await import('fs');
    const raw = readFileSync(filePath, 'utf-8');
    const workflow = JSON.parse(raw) as Record<string, unknown>;
    return this.importWorkflow(workflow);
  }
}
