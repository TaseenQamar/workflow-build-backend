import { Injectable } from '@nestjs/common';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowNode,
} from '../../common/types/workflow.types';

/**
 * Config node for AI Agent (n8n-style Window Buffer Memory).
 * Not executed on the main path — AiAgentHandler reads this node's data.
 */
@Injectable()
export class MemoryHandler implements NodeHandler {
  readonly type = 'memory' as const;

  async execute(
    node: WorkflowNode,
    _context: ExecutionContext,
  ): Promise<NodeResult> {
    return {
      output: {
        memoryType: String(node.data['memoryType'] ?? 'window_buffer'),
        windowSize: Number(node.data['windowSize'] ?? 10),
        sessionKey: String(node.data['sessionKey'] ?? '{{sessionId}}'),
      },
    };
  }
}
