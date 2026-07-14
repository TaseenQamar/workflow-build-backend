import { Injectable } from '@nestjs/common';
import { OpenAiProvider } from '../../integration/providers/openai.provider';
import { GeminiProvider } from '../../integration/providers/gemini.provider';
import { IntegrationService } from '../../integration/integration.service';
import { interpolateTemplate } from '../../common/utils/interpolate';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowNode,
} from '../../common/types/workflow.types';

@Injectable()
export class AiHandler implements NodeHandler {
  readonly type = 'ai' as const;

  constructor(
    private readonly openai: OpenAiProvider,
    private readonly gemini: GeminiProvider,
    private readonly integrations: IntegrationService,
  ) {}

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const defaultProvider = this.integrations.getDefaultAiProvider();
    // Settings default provider only — no cross-provider failover
    const provider = defaultProvider;
    const promptTemplate = String(
      node.data['prompt'] ?? 'Process this data: {{body}}',
    );
    const system = node.data['system'] as string | undefined;
    const prompt = interpolateTemplate(promptTemplate, context.data);

    let response: string;
    try {
      if (provider === 'gemini') {
        response = await this.gemini.complete(prompt);
      } else {
        response = await this.openai.complete(prompt, { system });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const prefix = provider === 'gemini' ? 'Gemini' : 'OpenAI';
      throw new Error(msg.startsWith(prefix) ? msg : `${prefix}: ${msg}`);
    }

    const outputKey = String(node.data['outputKey'] ?? 'aiResponse');

    return {
      output: {
        ...context.data,
        [outputKey]: response,
        ai: { provider, prompt, response },
      },
    };
  }
}
