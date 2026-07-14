import { Injectable } from '@nestjs/common';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowNode,
} from '../../common/types/workflow.types';

@Injectable()
export class CodeHandler implements NodeHandler {
  readonly type = 'code' as const;

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const code = String(
      node.data['code'] ??
        'return { ...input, processed: true };',
    );

    try {
      const fn = new Function('input', 'context', code);
      const result = fn(context.data, context) as Record<string, unknown>;

      return {
        output: {
          ...context.data,
          ...(typeof result === 'object' && result !== null ? result : { result }),
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { output: context.data, error: `Code node error: ${message}` };
    }
  }
}
