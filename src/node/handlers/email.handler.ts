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
    const to = interpolateTemplate(
      String(node.data['to'] ?? context.data['email'] ?? context.data['customerEmail'] ?? ''),
      context.data,
    );
    const subject = interpolateTemplate(
      String(node.data['subject'] ?? 'Workflow Notification'),
      context.data,
    );
    const body = interpolateTemplate(
      String(node.data['body'] ?? 'Your workflow has been processed.'),
      context.data,
    );

    if (!to) {
      return { output: context.data, error: 'Email node missing recipient' };
    }

    const result = await this.email.send(to, subject, body);

    return {
      output: {
        ...context.data,
        email: result,
      },
    };
  }
}
