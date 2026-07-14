import { Injectable } from '@nestjs/common';
import { OpenAiProvider } from '../../integration/providers/openai.provider';
import { GeminiProvider } from '../../integration/providers/gemini.provider';
import { interpolateTemplate } from '../../common/utils/interpolate';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowConnection,
  WorkflowNode,
} from '../../common/types/workflow.types';

@Injectable()
export class AiAgentHandler implements NodeHandler {
  readonly type = 'ai_agent' as const;

  constructor(
    private readonly openai: OpenAiProvider,
    private readonly gemini: GeminiProvider,
  ) {}

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const definition = context.definition;
    if (!definition) {
      return { output: context.data, error: 'AI Agent missing workflow definition' };
    }

    const attached = this.resolveAttachments(definition.connections, definition.nodes, node.id);
    const chatModel = attached.chatModel?.data ?? {};
    const memory = attached.memory?.data ?? {};
    const tools = attached.tools.map((t) => t.data);

    const provider = String(chatModel['provider'] ?? node.data['provider'] ?? 'openai');
    const model = String(chatModel['model'] ?? 'gpt-4o-mini');
    const instructions = interpolateTemplate(
      String(node.data['instructions'] ?? node.data['prompt'] ?? 'You are a helpful assistant.'),
      context.data,
    );
    const userMessage = String(
      context.data['message'] ?? context.data['body'] ?? JSON.stringify(context.data),
    );

    const httpContext =
      context.data['httpData'] != null
        ? `\n\nHTTP response (status ${String(context.data['httpStatus'] ?? '')}):\n${String(context.data['httpData']).slice(0, 4000)}`
        : '';

    const windowSize = Number(memory['windowSize'] ?? 10);
    const history = (context.data['_chatHistory'] as Array<{ role: string; content: string }>) ?? [];
    const trimmedHistory = history.slice(-windowSize);

    const toolHint =
      tools.length > 0
        ? `\nAvailable tools: ${tools.map((t) => String(t['name'] ?? t['toolType'] ?? 'tool')).join(', ')}`
        : '';

    const system = `${instructions}${toolHint}`;
    const prompt = [
      ...trimmedHistory.map((m) => `${m.role}: ${m.content}`),
      `user: ${userMessage}${httpContext}`,
    ].join('\n');

    let response: string;
    let demoMode = false;
    if (provider === 'gemini') {
      demoMode = !(await this.gemini.isConfigured());
      response = await this.gemini.complete(prompt);
    } else {
      demoMode = !(await this.openai.isConfigured());
      response = await this.openai.complete(prompt, { system, model });
    }

    const outputKey = String(node.data['outputKey'] ?? 'aiResponse');
    const updatedHistory = [
      ...trimmedHistory,
      { role: 'user', content: userMessage },
      { role: 'assistant', content: response },
    ];

    return {
      output: {
        ...context.data,
        [outputKey]: response,
        aiResponse: response,
        _chatHistory: updatedHistory,
        agent: {
          provider,
          model,
          instructions,
          message: userMessage,
          response,
          tools: tools.length,
          memoryWindow: windowSize,
          demoMode,
          chatModelAttached: !!attached.chatModel,
          memoryAttached: !!attached.memory,
        },
      },
    };
  }

  private resolveAttachments(
    connections: WorkflowConnection[],
    nodes: WorkflowNode[],
    agentId: string,
  ): {
    chatModel?: WorkflowNode;
    memory?: WorkflowNode;
    tools: WorkflowNode[];
  } {
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    const configConns = connections.filter(
      (c) => c.to === agentId && (c.kind === 'config' || c.targetPort),
    );

    let chatModel: WorkflowNode | undefined;
    let memory: WorkflowNode | undefined;
    const tools: WorkflowNode[] = [];

    for (const conn of configConns) {
      const source = nodeMap.get(conn.from);
      if (!source) continue;

      const port = conn.targetPort ?? source.type;
      if (port === 'chatModel' || source.type === 'chat_model') {
        chatModel = source;
      } else if (port === 'memory' || source.type === 'memory') {
        memory = source;
      } else if (port === 'tool' || source.type === 'tool') {
        tools.push(source);
      }
    }

    return { chatModel, memory, tools };
  }
}
