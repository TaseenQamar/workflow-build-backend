import { Injectable } from '@nestjs/common';
import { SlackProvider } from '../../integration/providers/slack.provider';
import { interpolateTemplate } from '../../common/utils/interpolate';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowNode,
} from '../../common/types/workflow.types';

@Injectable()
export class SlackHandler implements NodeHandler {
  readonly type = 'slack' as const;

  constructor(private readonly slack: SlackProvider) {}

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const messageTemplate = String(
      node.data['message'] ?? 'Workflow notification: {{name}}',
    );
    const channel = node.data['channel'] as string | undefined;
    const message = interpolateTemplate(messageTemplate, context.data);

    const result = await this.slack.sendMessage(message, channel);

    return {
      output: {
        ...context.data,
        slack: result,
      },
    };
  }
}
