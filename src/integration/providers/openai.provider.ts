import { Injectable } from '@nestjs/common';
import { IntegrationService } from '../integration.service';

@Injectable()
export class OpenAiProvider {
  constructor(private readonly integrations: IntegrationService) {}

  async complete(
    prompt: string,
    options?: { model?: string; system?: string },
  ): Promise<string> {
    const apiKey = await this.integrations.getApiKey('OPENAI');

    if (!apiKey) {
      return this.mockResponse(prompt);
    }

    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: options?.model ?? 'gpt-4o-mini',
        messages: [
          ...(options?.system
            ? [{ role: 'system', content: options.system }]
            : []),
          { role: 'user', content: prompt },
        ],
        temperature: 0.3,
      }),
    });

    if (!res.ok) {
      const err = await res.text();
      if (res.status === 429 && err.includes('insufficient_quota')) {
        throw new Error(
          'OpenAI quota exceeded. Add billing/credits at platform.openai.com, or switch Default AI Provider to Gemini in Settings.',
        );
      }
      if (res.status === 429) {
        throw new Error(
          'OpenAI rate limit (429). Wait a moment and try again.',
        );
      }
      throw new Error(`OpenAI API error: ${res.status} ${err}`);
    }

    const data = (await res.json()) as {
      choices: { message: { content: string } }[];
    };
    return data.choices[0]?.message?.content ?? '';
  }

  async isConfigured(): Promise<boolean> {
    return !!(await this.integrations.getApiKey('OPENAI'));
  }

  private mockResponse(prompt: string): string {
    const lower = prompt.toLowerCase();
    if (lower.includes('refund') || lower.includes('order')) {
      return 'I understand you need help with your order refund. I have reviewed your request and can assist with the refund process for order #123. Please allow 3-5 business days for processing.';
    }
    if (lower.includes('classify') || lower.includes('categor')) {
      if (/billing|payment|refund|invoice/.test(lower)) return 'Billing';
      if (/bug|error|crash|technical/.test(lower)) return 'Technical';
      return 'General';
    }
    return `[Demo mode — add OpenAI API key in Settings]\n\nProcessed your message: "${prompt.slice(0, 120)}..."`;
  }
}
