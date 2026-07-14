import { Injectable } from '@nestjs/common';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowNode,
} from '../../common/types/workflow.types';

/** Config sub-node — attached to AI Agent, not run in main flow */
@Injectable()
export class ChatModelHandler implements NodeHandler {
  readonly type = 'chat_model' as const;

  async execute(
    node: WorkflowNode,
    _context: ExecutionContext,
  ): Promise<NodeResult> {
    return {
      output: {
        provider: String(node.data['provider'] ?? 'openai'),
        model: String(node.data['model'] ?? 'gpt-4o-mini'),
      },
    };
  }
}
