import { createHash } from 'crypto';
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { interpolateTemplate } from '../../common/utils/interpolate';
import { SheetPostMarkService } from '../../integration/sheet-post-mark.service';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowNode,
} from '../../common/types/workflow.types';

function fieldValue(
  path: string,
  data: Record<string, unknown>,
): unknown {
  let p = path;
  if (p.startsWith('$json.')) p = p.slice(6);
  return p.split('.').reduce<unknown>((obj, key) => {
    if (obj && typeof obj === 'object' && key in (obj as object)) {
      return (obj as Record<string, unknown>)[key];
    }
    return data[key];
  }, data);
}

function matches(
  actual: unknown,
  operator: string,
  value: string,
): boolean {
  switch (operator) {
    case 'equals':
      return String(actual ?? '').toLowerCase() === value.toLowerCase();
    case 'contains':
      return String(actual ?? '')
        .toLowerCase()
        .includes(value.toLowerCase());
    case 'exists':
      return actual !== undefined && actual !== null && actual !== '';
    case 'notEmpty':
      return String(actual ?? '').trim().length > 0;
    default:
      return Boolean(actual);
  }
}

@Injectable()
export class ManualTriggerHandler implements NodeHandler {
  readonly type = 'manual_trigger' as const;

  async execute(
    _node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    return {
      output: {
        ...context.data,
        triggeredAt: new Date().toISOString(),
        triggerType: 'manual',
      },
    };
  }
}

@Injectable()
export class SchedulePassHandler implements NodeHandler {
  readonly type = 'schedule' as const;

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const hour = Number(node.data['hour'] ?? 9);
    const minute = Number(node.data['minute'] ?? 0);
    const timezone = String(node.data['timezone'] ?? 'Asia/Karachi');
    const interval = String(node.data['interval'] ?? 'daily');
    const cron =
      String(node.data['cron'] ?? '').trim() ||
      `${minute} ${hour} * * *`;
    const scheduledPrompt = String(
      node.data['message'] ??
        node.data['prompt'] ??
        'Scheduled run: execute the next nodes / tools for this timed workflow.',
    ).trim();

    return {
      output: {
        ...context.data,
        cron,
        hour,
        minute,
        timezone,
        interval,
        triggeredAt: new Date().toISOString(),
        triggerType: 'schedule',
        _scheduled: true,
        scheduledAtLocal:
          String(context.data['scheduledAtLocal'] ?? '').trim() ||
          String(context.data['postStamp'] ?? '').trim(),
        postStamp:
          String(context.data['postStamp'] ?? '').trim() ||
          String(context.data['scheduledAtLocal'] ?? '').trim(),
        // So AI Agent / Slack downstream have a user-facing message
        message: String(context.data['message'] ?? scheduledPrompt),
      },
    };
  }
}

@Injectable()
export class SetHandler implements NodeHandler {
  readonly type = 'set' as const;

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const raw = String(node.data['assignments'] ?? '');
    const next = { ...context.data };

    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const valueTpl = trimmed.slice(eq + 1).trim();
      next[key] = interpolateTemplate(valueTpl, context.data);
    }

    return { output: next };
  }
}

@Injectable()
export class FilterHandler implements NodeHandler {
  readonly type = 'filter' as const;

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const field = String(node.data['field'] ?? '');
    const operator = String(node.data['operator'] ?? 'equals');
    const value = String(node.data['value'] ?? '');
    const actual = fieldValue(field, context.data);
    const ok = matches(actual, operator, value);

    return {
      output: {
        ...context.data,
        _filter: { field, actual, matched: ok },
        filtered: ok,
      },
      // Continue on true path conceptually; engines without dual wire still pass
      branch: ok ? 'true' : 'false',
    };
  }
}

@Injectable()
export class MergeHandler implements NodeHandler {
  readonly type = 'merge' as const;

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const outputKey = String(node.data['outputKey'] ?? 'merged');
    return {
      output: {
        ...context.data,
        [outputKey]: { ...context.data },
      },
    };
  }
}

@Injectable()
export class SplitOutHandler implements NodeHandler {
  readonly type = 'split_out' as const;

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const field = String(node.data['field'] ?? 'items');
    const raw = fieldValue(field, context.data);
    const items = Array.isArray(raw)
      ? raw
      : typeof raw === 'string'
        ? raw.split(',').map((s) => s.trim()).filter(Boolean)
        : raw
          ? [raw]
          : [];

    return {
      output: {
        ...context.data,
        items,
        itemCount: items.length,
        firstItem: items[0] ?? null,
      },
    };
  }
}

@Injectable()
export class AggregateHandler implements NodeHandler {
  readonly type = 'aggregate' as const;

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const field = String(node.data['field'] ?? 'items');
    const operation = String(node.data['operation'] ?? 'count');
    const raw = fieldValue(field, context.data);
    const items = Array.isArray(raw) ? raw : raw != null ? [raw] : [];

    let result: unknown = items.length;
    if (operation === 'join') {
      result = items.map((i) => String(i)).join(', ');
    } else if (operation === 'sum') {
      result = items.reduce<number>(
        (a, b) => a + (Number(b) || 0),
        0,
      );
    }

    return {
      output: {
        ...context.data,
        aggregate: result,
        aggregateOp: operation,
      },
    };
  }
}

@Injectable()
export class NoopHandler implements NodeHandler {
  readonly type = 'noop' as const;

  async execute(
    _node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    return { output: { ...context.data } };
  }
}

@Injectable()
export class StopAndErrorHandler implements NodeHandler {
  readonly type = 'stop_and_error' as const;

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const message = interpolateTemplate(
      String(node.data['message'] ?? 'Stopped by workflow'),
      context.data,
    );
    return { output: context.data, error: message };
  }
}

@Injectable()
export class SwitchHandler implements NodeHandler {
  readonly type = 'switch' as const;

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const field = String(node.data['field'] ?? '');
    const actual = String(fieldValue(field, context.data) ?? '');
    const case0 = String(node.data['case0'] ?? '');
    const case1 = String(node.data['case1'] ?? '');

    let branch = 'default';
    if (case0 && actual.toLowerCase() === case0.toLowerCase()) branch = 'case0';
    else if (case1 && actual.toLowerCase() === case1.toLowerCase())
      branch = 'case1';

    return {
      output: {
        ...context.data,
        _switch: { field, actual, branch },
      },
      branch,
    };
  }
}

@Injectable()
export class RespondWebhookHandler implements NodeHandler {
  readonly type = 'respond_webhook' as const;

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const statusCode = Number(node.data['statusCode'] ?? 200);
    const body = interpolateTemplate(
      String(node.data['body'] ?? '{"ok":true}'),
      context.data,
    );
    let parsed: unknown = body;
    try {
      parsed = JSON.parse(body);
    } catch {
      /* keep string */
    }

    return {
      output: {
        ...context.data,
        webhookResponse: { statusCode, body: parsed },
      },
    };
  }
}

@Injectable()
export class DiscordHandler implements NodeHandler {
  readonly type = 'discord' as const;

  constructor(private readonly sheetMark: SheetPostMarkService) {}

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const webhookUrl = interpolateTemplate(
      String(node.data['webhookUrl'] ?? ''),
      context.data,
    ).trim();
    const content =
      interpolateTemplate(
        String(node.data['content'] ?? '{{message}}'),
        context.data,
      ).trim() || this.sheetMark.resolveCaption(context);

    const image = await this.sheetMark.resolvePublicImageUrl(context);

    if (!webhookUrl) {
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          discord: { sent: false, reason: 'webhookUrl empty' },
        },
        false,
      );
    }

    const payload: Record<string, unknown> = { content: content || undefined };
    if (image.url) {
      payload.embeds = [{ image: { url: image.url } }];
    }

    try {
      const res = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const ok = res.ok;
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          discord: {
            sent: ok,
            status: res.status,
            content,
            imageUrl: image.url || undefined,
          },
        },
        ok,
        ok ? undefined : `Discord webhook HTTP ${res.status}`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return this.sheetMark.finish(
        context,
        { ...context.data, discord: { sent: false, error: msg } },
        false,
        msg,
      );
    }
  }
}

@Injectable()
export class TelegramHandler implements NodeHandler {
  readonly type = 'telegram' as const;

  constructor(private readonly sheetMark: SheetPostMarkService) {}

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const botToken = interpolateTemplate(
      String(node.data['botToken'] ?? ''),
      context.data,
    ).trim();
    const chatId = interpolateTemplate(
      String(node.data['chatId'] ?? ''),
      context.data,
    ).trim();
    const text =
      interpolateTemplate(
        String(node.data['text'] ?? '{{message}}'),
        context.data,
      ).trim() || this.sheetMark.resolveCaption(context);

    const image = await this.sheetMark.resolvePublicImageUrl(context);

    if (!botToken || !chatId) {
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          telegram: { sent: false, reason: 'botToken/chatId required' },
        },
        false,
      );
    }

    try {
      if (image.url) {
        const url = `https://api.telegram.org/bot${botToken}/sendPhoto`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            photo: image.url,
            caption: text.slice(0, 1024),
          }),
        });
        const body = await res.json().catch(() => ({}));
        const ok = res.ok && (body as { ok?: boolean }).ok !== false;
        return this.sheetMark.finish(
          context,
          {
            ...context.data,
            telegram: {
              sent: ok,
              status: res.status,
              response: body,
              imageUrl: image.url,
            },
          },
          ok,
          ok ? undefined : `Telegram sendPhoto failed`,
        );
      }

      const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text }),
      });
      const body = await res.json().catch(() => ({}));
      const ok = res.ok && (body as { ok?: boolean }).ok !== false;
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          telegram: { sent: ok, status: res.status, response: body },
        },
        ok,
        ok ? undefined : `Telegram sendMessage failed`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return this.sheetMark.finish(
        context,
        { ...context.data, telegram: { sent: false, error: msg } },
        false,
        msg,
      );
    }
  }
}

@Injectable()
export class GraphqlHandler implements NodeHandler {
  readonly type = 'graphql' as const;

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const url = interpolateTemplate(
      String(node.data['url'] ?? ''),
      context.data,
    );
    const query = interpolateTemplate(
      String(node.data['query'] ?? ''),
      context.data,
    );
    let variables: Record<string, unknown> = {};
    try {
      variables = JSON.parse(
        interpolateTemplate(
          String(node.data['variables'] ?? '{}'),
          context.data,
        ),
      ) as Record<string, unknown>;
    } catch {
      variables = {};
    }

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    const data = await res.json().catch(() => ({}));

    return {
      output: {
        ...context.data,
        graphqlData: data,
        graphqlStatus: res.status,
      },
    };
  }
}

@Injectable()
export class DateTimeHandler implements NodeHandler {
  readonly type = 'datetime' as const;

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const outputKey = String(node.data['outputKey'] ?? 'now');
    const format = String(node.data['format'] ?? 'iso');
    const d = new Date();
    const value =
      format === 'unix'
        ? Math.floor(d.getTime() / 1000)
        : format === 'locale'
          ? d.toLocaleString()
          : d.toISOString();

    return {
      output: {
        ...context.data,
        [outputKey]: value,
      },
    };
  }
}

@Injectable()
export class CryptoHandler implements NodeHandler {
  readonly type = 'crypto' as const;

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const algorithm = String(node.data['algorithm'] ?? 'sha256');
    const value = interpolateTemplate(
      String(node.data['value'] ?? ''),
      context.data,
    );
    const outputKey = String(node.data['outputKey'] ?? 'hash');
    const algo = algorithm === 'md5' ? 'md5' : 'sha256';
    const hash = createHash(algo).update(value).digest('hex');

    return {
      output: {
        ...context.data,
        [outputKey]: hash,
      },
    };
  }
}

@Injectable()
export class HtmlExtractHandler implements NodeHandler {
  readonly type = 'html' as const;

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const field = String(node.data['field'] ?? 'htmlData');
    const outputKey = String(node.data['outputKey'] ?? 'htmlText');
    const html = String(fieldValue(field, context.data) ?? '');
    const text = html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);

    return {
      output: {
        ...context.data,
        [outputKey]: text.slice(0, 5000),
        htmlTitle: titleMatch?.[1]?.trim() ?? '',
        htmlLength: text.length,
      },
    };
  }
}

@Injectable()
export class RssHandler implements NodeHandler {
  readonly type = 'rss' as const;

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const url = interpolateTemplate(
      String(node.data['url'] ?? ''),
      context.data,
    );
    const limit = Number(node.data['limit'] ?? 5);
    if (!url) {
      return {
        output: { ...context.data, rssItems: [], rssError: 'url required' },
      };
    }

    const res = await fetch(url);
    const xml = await res.text();
    const items: { title: string; link: string }[] = [];
    const itemBlocks = xml.match(/<item[\s\S]*?<\/item>/gi) ?? [];
    for (const block of itemBlocks.slice(0, Math.max(1, limit))) {
      const title =
        block.match(/<title[^>]*><!\[CDATA\[([\s\S]*?)\]\]><\/title>/i)?.[1] ??
        block.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ??
        '';
      const link =
        block.match(/<link[^>]*>([\s\S]*?)<\/link>/i)?.[1]?.trim() ?? '';
      items.push({ title: title.trim(), link });
    }

    return {
      output: {
        ...context.data,
        rssItems: items,
        items,
        itemCount: items.length,
        firstItem: items[0] ?? null,
      },
    };
  }
}

@Injectable()
export class PostgresHandler implements NodeHandler {
  readonly type = 'postgres' as const;

  constructor(private readonly prisma: PrismaService) {}

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    if (!this.prisma.isConnected) {
      return {
        output: {
          ...context.data,
          postgresError: 'Database offline',
          postgresRows: [],
        },
      };
    }

    const query = interpolateTemplate(
      String(node.data['query'] ?? ''),
      context.data,
    ).trim();
    const mode = String(node.data['mode'] ?? 'select');

    if (!query) {
      return {
        output: {
          ...context.data,
          postgresError: 'query required',
          postgresRows: [],
        },
      };
    }

    // Safety: default mode only allows SELECT / WITH
    if (mode === 'select') {
      const normalized = query.replace(/^\s+/, '');
      if (!/^(select|with)\b/i.test(normalized)) {
        return {
          output: {
            ...context.data,
            postgresError:
              'Only SELECT/WITH allowed in select mode. Set mode=raw to run other SQL (careful).',
            postgresRows: [],
          },
        };
      }
    }

    try {
      const rows = await this.prisma.$queryRawUnsafe(query);
      return {
        output: {
          ...context.data,
          postgresRows: rows,
          postgresRowCount: Array.isArray(rows) ? rows.length : 0,
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        output: {
          ...context.data,
          postgresError: message,
          postgresRows: [],
        },
      };
    }
  }
}
