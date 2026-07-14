import { Injectable } from '@nestjs/common';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowNode,
} from '../../common/types/workflow.types';

@Injectable()
export class ConditionHandler implements NodeHandler {
  readonly type = 'condition' as const;

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const field = String(node.data['field'] ?? 'category');
    const operator = String(node.data['operator'] ?? 'equals');
    const value = String(node.data['value'] ?? '');
    const actual = this.resolveField(field, context.data);

    let matched = false;
    switch (operator) {
      case 'equals':
        matched = String(actual).toLowerCase() === value.toLowerCase();
        break;
      case 'contains':
        matched = String(actual).toLowerCase().includes(value.toLowerCase());
        break;
      case 'exists':
        matched = actual !== undefined && actual !== null && actual !== '';
        break;
      default:
        matched = Boolean(actual);
    }

    const branch = matched ? 'true' : 'false';

    return {
      output: { ...context.data, _condition: { field, actual, matched } },
      branch,
    };
  }

  private resolveField(path: string, data: Record<string, unknown>): unknown {
    if (path.startsWith('$json.')) {
      path = path.slice(6);
    }
    return path.split('.').reduce<unknown>((obj, key) => {
      if (obj && typeof obj === 'object' && key in (obj as object)) {
        return (obj as Record<string, unknown>)[key];
      }
      return data[key];
    }, data);
  }
}
