import { Injectable } from '@nestjs/common';
import { IntegrationService } from '../integration.service';

const GEMINI_FALLBACK_MODELS = [
  'gemini-2.0-flash-lite',
  'gemini-2.0-flash',
  'gemini-1.5-flash',
  'gemini-1.5-flash-8b',
];

export interface GeminiChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

@Injectable()
export class GeminiProvider {
  constructor(private readonly integrations: IntegrationService) {}

  async complete(
    prompt: string,
    options?: { model?: string; system?: string; messages?: GeminiChatMessage[] },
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
        return await this.callModel(apiKey, model, prompt, options);
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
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
    options?: { system?: string; messages?: GeminiChatMessage[] },
  ): Promise<string> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

    const systemParts: string[] = [];
    if (options?.system?.trim()) systemParts.push(options.system.trim());

    const contents: { role: string; parts: { text: string }[] }[] = [];

    if (options?.messages?.length) {
      for (const m of options.messages) {
        if (m.role === 'system') {
          systemParts.push(m.content);
          continue;
        }
        contents.push({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        });
      }
    } else {
      contents.push({ role: 'user', parts: [{ text: prompt }] });
    }

    // Gemini requires alternating user/model; merge consecutive same roles
    const merged: typeof contents = [];
    for (const c of contents) {
      const last = merged[merged.length - 1];
      if (last && last.role === c.role) {
        last.parts[0].text += `\n${c.parts[0].text}`;
      } else {
        merged.push({ role: c.role, parts: [{ text: c.parts[0].text }] });
      }
    }

    const body: Record<string, unknown> = { contents: merged };
    if (systemParts.length) {
      body['system_instruction'] = {
        parts: [{ text: systemParts.join('\n') }],
      };
    }

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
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
