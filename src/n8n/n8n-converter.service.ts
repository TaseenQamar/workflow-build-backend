import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import {
  WorkflowConnection,
  WorkflowDefinition,
  WorkflowNode,
} from '../common/types/workflow.types';

interface N8nNode {
  parameters: Record<string, unknown>;
  id: string;
  name: string;
  type: string;
  typeVersion: number;
  position: [number, number];
  webhookId?: string;
}

@Injectable()
export class N8nConverterService {
  toN8nWorkflow(
    name: string,
    definition: WorkflowDefinition,
    webhookPath?: string,
  ): Record<string, unknown> {
    const nodes: N8nNode[] = [];
    const connections: Record<string, { main: { node: string; type: string; index: number }[][] }> = {};

    for (const node of definition.nodes) {
      const n8nNode = this.convertNode(node, webhookPath);
      nodes.push(n8nNode);
    }

    for (const conn of definition.connections) {
      const fromNode = definition.nodes.find((n) => n.id === conn.from);
      const toNode = definition.nodes.find((n) => n.id === conn.to);
      if (!fromNode || !toNode) continue;

      if (!connections[fromNode.label]) {
        connections[fromNode.label] = { main: [[]] };
      }
      connections[fromNode.label].main[0].push({
        node: toNode.label,
        type: 'main',
        index: 0,
      });
    }

    return {
      name,
      nodes,
      connections,
      settings: { executionOrder: 'v1' },
      active: true,
    };
  }

  private convertNode(node: WorkflowNode, defaultWebhookPath?: string): N8nNode {
    const base: N8nNode = {
      id: node.id.length === 36 ? node.id : randomUUID(),
      name: node.label,
      type: 'n8n-nodes-base.code',
      typeVersion: 2,
      position: [node.position.x, node.position.y],
      parameters: {},
    };

    switch (node.type) {
      case 'webhook': {
        const path = String(
          node.data['path'] ?? node.data['webhookPath'] ?? defaultWebhookPath ?? 'webhook',
        );
        return {
          ...base,
          type: 'n8n-nodes-base.webhook',
          typeVersion: 2,
          webhookId: path,
          parameters: {
            httpMethod: 'POST',
            path,
            responseMode: 'lastNode',
            options: {},
          },
        };
      }
      case 'http':
        return {
          ...base,
          type: 'n8n-nodes-base.httpRequest',
          typeVersion: 4.2,
          parameters: {
            method: String(node.data['method'] ?? 'GET'),
            url: String(node.data['url'] ?? ''),
            options: {},
          },
        };
      case 'ai':
        return {
          ...base,
          parameters: {
            jsCode: `const input = $input.first().json;\nconst prompt = ${JSON.stringify(String(node.data['prompt'] ?? 'Process: {{body}}'))};\nreturn [{ json: { ...input, aiResponse: 'AI processed: ' + JSON.stringify(input).slice(0,200), provider: '${String(node.data['provider'] ?? 'openai')}' } }];`,
          },
        };
      case 'email':
        return {
          ...base,
          parameters: {
            jsCode: `const d = $input.first().json;\nreturn [{ json: { ...d, email: { sent: true, to: '${String(node.data['to'] ?? '{{email}}')}', subject: '${String(node.data['subject'] ?? 'Notification')}' } } }];`,
          },
        };
      case 'slack':
        return {
          ...base,
          parameters: {
            jsCode: `const d = $input.first().json;\nreturn [{ json: { ...d, slack: { sent: true, message: '${String(node.data['message'] ?? 'Workflow notification')}' } } }];`,
          },
        };
      case 'condition':
        return {
          ...base,
          type: 'n8n-nodes-base.if',
          typeVersion: 2,
          parameters: {
            conditions: {
              string: [
                {
                  value1: `={{ $json.${String(node.data['field'] ?? 'category').replace('$json.', '')} }}`,
                  operation: 'equals',
                  value2: String(node.data['value'] ?? 'true'),
                },
              ],
            },
          },
        };
      case 'delay':
        return {
          ...base,
          type: 'n8n-nodes-base.wait',
          typeVersion: 1.1,
          parameters: {
            amount: Number(node.data['seconds'] ?? 1),
            unit: 'seconds',
          },
        };
      case 'code':
        return {
          ...base,
          parameters: {
            jsCode: String(node.data['code'] ?? 'return [{ json: $input.first().json }];'),
          },
        };
      default:
        return {
          ...base,
          parameters: {
            jsCode: `return [{ json: { ...$input.first().json, _node: '${node.type}' } }];`,
          },
        };
    }
  }

  extractWebhookPath(definition: WorkflowDefinition): string | null {
    const webhook = definition.nodes.find((n) => n.type === 'webhook');
    if (!webhook) return null;
    return String(
      webhook.data['path'] ?? webhook.data['webhookPath'] ?? '',
    ) || null;
  }
}
