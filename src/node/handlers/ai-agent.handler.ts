import { Injectable } from '@nestjs/common';
import { OpenAiProvider } from '../../integration/providers/openai.provider';
import { GeminiProvider } from '../../integration/providers/gemini.provider';
import { IntegrationService } from '../../integration/integration.service';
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
    private readonly integrations: IntegrationService,
  ) {}

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const definition = context.definition;
    if (!definition) {
      return { output: context.data, error: 'AI Agent missing workflow definition' };
    }

    const attached = this.resolveAttachments(
      definition.connections,
      definition.nodes,
      node.id,
    );
    const chatModel = attached.chatModel?.data ?? {};
    const memory = attached.memory?.data ?? {};
    const tools = attached.tools.map((t) => t.data);

    const defaultProvider = this.integrations.getDefaultAiProvider();
    // Settings → Default AI Provider is the source of truth for which API is called.
    // Attached Chat Model may still supply the model name when it matches that provider.
    const provider = defaultProvider;
    const attachedModel = String(chatModel['model'] ?? '');
    const model =
      provider === 'gemini'
        ? attachedModel.startsWith('gemini')
          ? attachedModel
          : 'gemini-2.0-flash-lite'
        : attachedModel.startsWith('gpt') || attachedModel.startsWith('o')
          ? attachedModel
          : 'gpt-4o-mini';
    const instructions = interpolateTemplate(
      String(
        node.data['instructions'] ??
          node.data['prompt'] ??
          'You are a helpful assistant.',
      ),
      context.data,
    );
    const userMessage = String(
      context.data['message'] ??
        context.data['body'] ??
        JSON.stringify(context.data),
    );

    const httpContext =
      context.data['httpData'] != null
        ? `\n\nHTTP response (status ${String(context.data['httpStatus'] ?? '')}):\n${String(context.data['httpData']).slice(0, 4000)}`
        : '';

    const windowSize = Number(memory['windowSize'] ?? 10);
    const history =
      (context.data['_chatHistory'] as Array<{
        role: string;
        content: string;
      }>) ?? [];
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

    const { response, demoMode, usedProvider, usedModel } =
      await this.completeSelected(provider, model, prompt, system);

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
          provider: usedProvider,
          model: usedModel,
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

  private async completeSelected(
    provider: string,
    model: string,
    prompt: string,
    system: string,
  ): Promise<{
    response: string;
    demoMode: boolean;
    usedProvider: string;
    usedModel: string;
  }> {
    if (provider === 'gemini') {
      const demoMode = !(await this.gemini.isConfigured());
      const geminiModel = model.startsWith('gemini')
        ? model
        : 'gemini-2.0-flash-lite';
      try {
        const response = await this.gemini.complete(prompt, {
          model: geminiModel,
        });
        return {
          response,
          demoMode,
          usedProvider: 'gemini',
          usedModel: geminiModel,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          msg.startsWith('Gemini') ? msg : `Gemini: ${msg}`,
        );
      }
    }

    const demoMode = !(await this.openai.isConfigured());
    const openaiModel =
      model.startsWith('gpt') || model.startsWith('o')
        ? model
        : 'gpt-4o-mini';
    try {
      const response = await this.openai.complete(prompt, {
        system,
        model: openaiModel,
      });
      return {
        response,
        demoMode,
        usedProvider: 'openai',
        usedModel: openaiModel,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(msg.startsWith('OpenAI') ? msg : `OpenAI: ${msg}`);
    }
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

    for (const c of configConns) {
      const source = nodeMap.get(c.from);
      if (!source) continue;
      const port = c.targetPort ?? '';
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
