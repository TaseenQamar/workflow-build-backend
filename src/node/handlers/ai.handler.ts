import { Injectable } from '@nestjs/common';
import { OpenAiProvider } from '../../integration/providers/openai.provider';
import { GeminiProvider } from '../../integration/providers/gemini.provider';
import { IntegrationService } from '../../integration/integration.service';
import { interpolateTemplate } from '../../common/utils/interpolate';
import { getProviderPreset } from '../../integration/llm-provider.catalog';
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
    const provider = this.integrations.getDefaultAiProvider();
    const preset = getProviderPreset(provider);
    const model =
      String(node.data['model'] ?? '').trim() || preset.defaultModel;
    const promptTemplate = String(
      node.data['prompt'] ?? 'Process this data: {{body}}',
    );
    const system = node.data['system'] as string | undefined;
    const prompt = interpolateTemplate(promptTemplate, context.data);

    let response: string;
    try {
      if (provider === 'gemini') {
        response = await this.gemini.complete(prompt, { model });
      } else {
        response = await this.openai.complete(prompt, {
          system,
          model,
          provider,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const prefix = preset.label;
      throw new Error(msg.startsWith(prefix) ? msg : `${prefix}: ${msg}`);
    }

    const outputKey = String(node.data['outputKey'] ?? 'aiResponse');

    return {
      output: {
        ...context.data,
        [outputKey]: response,
        ai: { provider, model, prompt, response },
      },
    };
  }
}
