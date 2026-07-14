import { Injectable } from '@nestjs/common';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowNode,
} from '../../common/types/workflow.types';

@Injectable()
export class ToolHandler implements NodeHandler {
  readonly type = 'tool' as const;

  async execute(
    node: WorkflowNode,
    _context: ExecutionContext,
  ): Promise<NodeResult> {
    return {
      output: {
        name: String(node.data['name'] ?? node.label),
        toolType: String(node.data['toolType'] ?? 'workflow'),
        workflowId: node.data['workflowId'],
      },
    };
  }
}
