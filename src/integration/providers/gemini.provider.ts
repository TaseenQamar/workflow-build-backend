import { Injectable } from '@nestjs/common';
import { IntegrationService } from '../integration.service';

@Injectable()
export class GeminiProvider {
  constructor(private readonly integrations: IntegrationService) {}

  async complete(
    prompt: string,
    options?: { model?: string },
  ): Promise<string> {
    const apiKey = await this.integrations.getApiKey('GEMINI');

    if (!apiKey) {
      return `[Demo mode — add Gemini API key in Settings]\n\n${prompt.slice(0, 120)}...`;
    }

    const model = options?.model ?? 'gemini-2.0-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
      }),
    });

    if (!res.ok) {
      const err = await res.text();
      throw new Error(`Gemini API error: ${res.status} ${err}`);
    }

    const data = (await res.json()) as {
      candidates?: { content?: { parts?: { text?: string }[] } }[];
    };
    return data.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
  }

  async isConfigured(): Promise<boolean> {
    return !!(await this.integrations.getApiKey('GEMINI'));
  }
}
