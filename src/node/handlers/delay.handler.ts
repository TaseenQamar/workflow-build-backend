import { Injectable } from '@nestjs/common';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowNode,
} from '../../common/types/workflow.types';

@Injectable()
export class DelayHandler implements NodeHandler {
  readonly type = 'delay' as const;

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const ms = Number(node.data['ms'] ?? node.data['seconds'] ?? 1) * (
      node.data['seconds'] ? 1000 : 1
    );
    const capped = Math.min(ms, 30000);

    await new Promise((resolve) => setTimeout(resolve, capped));

    return {
      output: {
        ...context.data,
        _delay: { ms: capped },
      },
    };
  }
}
