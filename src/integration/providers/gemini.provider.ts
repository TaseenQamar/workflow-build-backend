import { Injectable } from '@nestjs/common';
import { IntegrationService } from '../integration.service';

const GEMINI_FALLBACK_MODELS = [
  'gemini-2.0-flash-lite',
  'gemini-2.0-flash',
  'gemini-1.5-flash',
  'gemini-1.5-flash-8b',
];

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

    const preferred = options?.model?.trim();
    const models = preferred
      ? [preferred, ...GEMINI_FALLBACK_MODELS.filter((m) => m !== preferred)]
      : [...GEMINI_FALLBACK_MODELS];

    let lastError = '';
    for (const model of models) {
      try {
        return await this.callModel(apiKey, model, prompt);
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        // Try next model on rate/quota/not-found; stop on auth errors
        if (/API_KEY_INVALID|PERMISSION_DENIED|401|403/.test(lastError)) {
          break;
        }
      }
    }

    if (/429|RESOURCE_EXHAUSTED|quota|rate/i.test(lastError)) {
      throw new Error(
        'Gemini quota/rate limit reached. Wait 1–2 minutes, create a new key at aistudio.google.com/apikey, or try again tomorrow (free tier daily limit).',
      );
    }

    throw new Error(lastError || 'Gemini API request failed');
  }

  private async callModel(
    apiKey: string,
    model: string,
    prompt: string,
  ): Promise<string> {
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
