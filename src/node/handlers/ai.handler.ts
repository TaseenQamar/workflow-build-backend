import { Injectable } from '@nestjs/common';
import { OpenAiProvider } from '../../integration/providers/openai.provider';
import { GeminiProvider } from '../../integration/providers/gemini.provider';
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
  ) {}

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const provider = String(node.data['provider'] ?? 'openai');
    const promptTemplate = String(
      node.data['prompt'] ?? 'Process this data: {{body}}',
    );
    const system = node.data['system'] as string | undefined;
    const prompt = interpolateTemplate(promptTemplate, context.data);

    let response: string;
    if (provider === 'gemini') {
      response = await this.gemini.complete(prompt);
    } else {
      response = await this.openai.complete(prompt, { system });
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
