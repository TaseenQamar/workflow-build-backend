import { Injectable } from '@nestjs/common';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowNode,
} from '../../common/types/workflow.types';

@Injectable()
export class WebhookHandler implements NodeHandler {
  readonly type = 'webhook' as const;

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    return {
      output: {
        ...context.data,
        _trigger: node.type,
        _nodeId: node.id,
        receivedAt: new Date().toISOString(),
      },
    };
  }
}
