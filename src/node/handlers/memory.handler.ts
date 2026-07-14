import { Injectable } from '@nestjs/common';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowNode,
} from '../../common/types/workflow.types';

@Injectable()
export class MemoryHandler implements NodeHandler {
  readonly type = 'memory' as const;

  async execute(
    node: WorkflowNode,
    _context: ExecutionContext,
  ): Promise<NodeResult> {
    return {
      output: {
        windowSize: Number(node.data['windowSize'] ?? 10),
        type: String(node.data['memoryType'] ?? 'window_buffer'),
      },
    };
  }
}
