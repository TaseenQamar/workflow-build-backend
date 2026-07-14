import { Injectable } from '@nestjs/common';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowNode,
} from '../../common/types/workflow.types';
import { interpolateTemplate } from '../../common/utils/interpolate';

@Injectable()
export class HttpHandler implements NodeHandler {
  readonly type = 'http' as const;

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const rawUrl = String(node.data['url'] ?? '');
    const method = String(node.data['method'] ?? 'GET').toUpperCase();
    const headers = (node.data['headers'] as Record<string, string>) ?? {};

    if (!rawUrl) {
      return { output: context.data, error: 'HTTP node missing url' };
    }

    const url = interpolateTemplate(rawUrl, context.data);

    let requestBody: unknown = undefined;
    if (method !== 'GET' && method !== 'HEAD') {
      const bodyTemplate = node.data['body'];
      if (typeof bodyTemplate === 'string' && bodyTemplate.trim()) {
        const rendered = interpolateTemplate(bodyTemplate, context.data);
        try {
          requestBody = JSON.parse(rendered);
        } catch {
          requestBody = { text: rendered, ...context.data };
        }
      } else if (bodyTemplate && typeof bodyTemplate === 'object') {
        requestBody = bodyTemplate;
      } else {
        requestBody = {
          message: context.data['message'],
          body: context.data['body'],
          name: context.data['name'],
        };
      }
    }

    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      ...(requestBody !== undefined
        ? { body: JSON.stringify(requestBody) }
        : {}),
    });

    let responseData: unknown;
    const contentType = res.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      responseData = await res.json();
    } else {
      responseData = await res.text();
    }

    const httpDataText =
      typeof responseData === 'string'
        ? responseData
        : JSON.stringify(responseData);

    return {
      output: {
        ...context.data,
        httpStatus: res.status,
        httpOk: res.ok,
        httpData: httpDataText,
        http: {
          status: res.status,
          ok: res.ok,
          data: responseData,
        },
        // Convenience: next AI node can use {{body}} for HTTP result too if desired
        // Keep original message; expose result separately
        httpResponse: responseData,
      },
      error: res.ok ? undefined : `HTTP ${res.status}: ${httpDataText.slice(0, 200)}`,
    };
  }
}
