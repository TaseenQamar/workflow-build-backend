import { Injectable } from '@nestjs/common';
import { N8nService } from '../../n8n/n8n.service';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowNode,
} from '../../common/types/workflow.types';

@Injectable()
export class N8nHandler implements NodeHandler {
  readonly type = 'n8n' as const;

  constructor(private readonly n8n: N8nService) {}

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const webhookPath = String(node.data['webhookPath'] ?? '');
    if (!webhookPath) {
      return { output: context.data, error: 'n8n node missing webhookPath' };
    }

    const result = await this.n8n.triggerWebhook(webhookPath, context.data);

    return {
      output: {
        ...context.data,
        n8n: result,
      },
    };
  }
}
