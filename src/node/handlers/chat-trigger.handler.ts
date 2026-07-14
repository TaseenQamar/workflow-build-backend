import { Injectable } from '@nestjs/common';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowNode,
} from '../../common/types/workflow.types';

@Injectable()
export class ChatTriggerHandler implements NodeHandler {
  readonly type = 'chat_trigger' as const;

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const message = String(
      context.data['message'] ?? context.data['body'] ?? context.data['text'] ?? '',
    );
    const sessionId = String(context.data['sessionId'] ?? 'default-session');
    const userId = String(context.data['userId'] ?? context.data['name'] ?? 'user');

    return {
      output: {
        ...context.data,
        message,
        body: message,
        sessionId,
        userId,
        chat: {
          channel: String(node.data['channel'] ?? 'web'),
          sessionId,
          userId,
          message,
        },
      },
    };
  }
}
