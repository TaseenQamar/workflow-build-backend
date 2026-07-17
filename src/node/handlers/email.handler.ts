import { Injectable } from '@nestjs/common';
import { EmailProvider } from '../../integration/providers/email.provider';
import { interpolateTemplate } from '../../common/utils/interpolate';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowNode,
} from '../../common/types/workflow.types';

@Injectable()
export class EmailHandler implements NodeHandler {
  readonly type = 'email' as const;

  constructor(private readonly email: EmailProvider) {}

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const userMessage = String(
      context.data['message'] ?? context.data['body'] ?? '',
    );
    const aiResponse = String(context.data['aiResponse'] ?? '');
    const sheetSummary = String(
      context.data['sheetSummary'] ??
        context.data['sheetUpdateMessage'] ??
        '',
    );

    let to = interpolateTemplate(
      String(
        node.data['to'] ??
          context.data['email'] ??
          context.data['customerEmail'] ??
          '',
      ),
      context.data,
    ).trim();

    // Chat me email likha ho to use karo (jab To khali / {{email}} empty ho)
    if (!to || !to.includes('@')) {
      const fromChat = this.extractEmail(userMessage) || this.extractEmail(aiResponse);
      if (fromChat) to = fromChat;
    }

    const defaultSubject = String(
      context.data['emailSubject'] ?? 'Workflow notification',
    );
    const subject = interpolateTemplate(
      String(node.data['subject'] ?? defaultSubject),
      {
        ...context.data,
        sheetSummary,
      },
    ).trim();

    const defaultBody =
      String(context.data['emailNotifyBody'] ?? '') ||
      [
        'Cluster Valley automation',
        '',
        `User: ${userMessage || '-'}`,
        '',
        `AI Agent: ${aiResponse || '-'}`,
        '',
        `Sheet: ${sheetSummary || 'no sheet action'}`,
      ].join('\n');

    const body = interpolateTemplate(
      String(node.data['body'] ?? defaultBody),
      {
        ...context.data,
        sheetSummary,
        emailNotifyBody: defaultBody,
      },
    );

    // Empty Hello! / placeholder → automation summary use karo
    const finalBody =
      !body.trim() ||
      body.trim() === 'Hello!' ||
      body.trim() === 'Your workflow has been processed.'
        ? defaultBody
        : body;

    if (!to || !to.includes('@')) {
      return {
        output: {
          ...context.data,
          email: {
            sent: false,
            skipped: true,
            reason:
              'Email To missing — set an address on the Email node, or mention an email in chat (e.g. user@gmail.com)',
          },
          sheetSummary,
        },
      };
    }

    try {
      const result = await this.email.send(
        to,
        subject || defaultSubject,
        finalBody,
      );

      return {
        output: {
          ...context.data,
          email: { ...result, bodyPreview: finalBody.slice(0, 200) },
          sheetSummary,
        },
        // Demo / config missing — workflow fail mat karo, chat me batado
        error: undefined,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        output: {
          ...context.data,
          email: {
            sent: false,
            to,
            subject,
            error: msg,
            hint: 'Check Settings → Outbound Email (platform SendGrid/SMTP). Email node only needs a To address — no Gmail password.',
          },
          sheetSummary,
        },
      };
    }
  }

  private extractEmail(text: string): string | null {
    const m = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
    return m?.[0] ?? null;
  }
}
