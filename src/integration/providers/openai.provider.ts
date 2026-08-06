import { Injectable } from '@nestjs/common';
import { IntegrationService } from '../integration.service';
import {
  AiProviderName,
  getProviderPreset,
  normalizeOpenAiBaseUrl,
} from '../llm-provider.catalog';

export interface OpenAiChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: OpenAiToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface OpenAiToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface OpenAiToolDef {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface OpenAiCompatibleOptions {
  model?: string;
  system?: string;
  messages?: OpenAiChatMessage[];
  provider?: Exclude<AiProviderName, 'gemini'>;
  baseUrl?: string;
  apiKey?: string | null;
  tools?: OpenAiToolDef[];
  tool_choice?: 'auto' | 'none' | 'required';
}

export type OpenAiCompleteResult = {
  content: string;
  tool_calls?: OpenAiToolCall[];
  demoMode: boolean;
};

@Injectable()
export class OpenAiProvider {
  constructor(private readonly integrations: IntegrationService) {}

  async complete(
    prompt: string,
    options?: OpenAiCompatibleOptions,
  ): Promise<string> {
    const result = await this.completeWithTools(prompt, options);
    return result.content;
  }

  async completeWithTools(
    prompt: string,
    options?: OpenAiCompatibleOptions,
  ): Promise<OpenAiCompleteResult> {
    const provider = options?.provider ?? 'openai';
    const resolved = await this.integrations.resolveOpenAiCompatible(provider);
    const apiKey =
      options?.apiKey !== undefined ? options.apiKey : resolved.apiKey;
    const baseUrl = normalizeOpenAiBaseUrl(
      options?.baseUrl?.trim() || resolved.baseUrl,
    );
    const model =
      options?.model?.trim() ||
      resolved.defaultModel ||
      getProviderPreset(provider).defaultModel ||
      'gpt-4o-mini';

    const allowEmptyKey = provider === 'ollama' || provider === 'custom';
    if (!apiKey && !allowEmptyKey) {
      return {
        content: this.mockResponse(prompt, provider),
        demoMode: true,
      };
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    if (provider === 'openrouter') {
      headers['HTTP-Referer'] = 'https://visual-automation-eight.vercel.app';
      headers['X-Title'] = 'Cluster Valley';
    }

    const messages: OpenAiChatMessage[] =
      options?.messages && options.messages.length > 0
        ? options.messages
        : [
            ...(options?.system
              ? [{ role: 'system' as const, content: options.system }]
              : []),
            { role: 'user', content: prompt },
          ];

    const body: Record<string, unknown> = {
      model,
      messages,
      temperature: 0.2,
    };
    if (options?.tools?.length) {
      body['tools'] = options.tools;
      body['tool_choice'] = options.tool_choice ?? 'auto';
    }

    const url = `${baseUrl}/chat/completions`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const cause =
        err instanceof Error && err.cause
          ? ` (${err.cause instanceof Error ? err.cause.message : String(err.cause)})`
          : '';
      throw new Error(
        `${getProviderPreset(provider).label} network error: ${detail}${cause}. Check internet / API key / base URL, then restart backend.`,
      );
    }

    if (!res.ok) {
      const err = await res.text();
      const label = getProviderPreset(provider).label;
      if (res.status === 429 && err.includes('insufficient_quota')) {
        throw new Error(
          `${label} quota exceeded. Add credits, or switch to a free provider (Groq / OpenRouter / Ollama) in Settings.`,
        );
      }
      if (res.status === 429) {
        throw new Error(
          `${label} rate limit (429). Wait a moment and try again.`,
        );
      }
      throw new Error(`${label} API error: ${res.status} ${err}`);
    }

    const data = (await res.json()) as {
      choices?: {
        message?: {
          content?: string | null;
          tool_calls?: OpenAiToolCall[];
        };
      }[];
    };
    const message = data.choices?.[0]?.message;
    return {
      content: String(message?.content ?? ''),
      tool_calls: message?.tool_calls,
      demoMode: false,
    };
  }

  async isConfigured(
    provider: Exclude<AiProviderName, 'gemini'> = 'openai',
  ): Promise<boolean> {
    const resolved = await this.integrations.resolveOpenAiCompatible(provider);
    return resolved.configured;
  }

  /**
   * Generate an image for Slack / automation.
   * 1) OpenAI DALL·E if key + quota available
   * 2) Else free Pollinations (no API key) — Groq cannot generate images
   */
  async generateImage(
    prompt: string,
    options?: { model?: string; size?: string },
  ): Promise<{
    buffer: Buffer;
    mimeType: string;
    revisedPrompt?: string;
    demoMode?: boolean;
    error?: string;
    provider?: 'openai' | 'pollinations';
    /** Public HTTPS URL when available (Pollinations) — preferred for Slack Block Kit */
    url?: string;
  }> {
    const text = prompt.trim();
    if (!text) {
      return {
        buffer: Buffer.alloc(0),
        mimeType: 'image/png',
        error: 'Image prompt is empty',
      };
    }

    const resolved = await this.integrations.resolveOpenAiCompatible('openai');
    if (resolved.apiKey) {
      try {
        const fromOpenAi = await this.generateImageOpenAi(
          text,
          resolved.apiKey,
          normalizeOpenAiBaseUrl(resolved.baseUrl),
          options,
        );
        return { ...fromOpenAi, provider: 'openai' };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Quota / billing → fall through to free Pollinations
        if (
          /insufficient_quota|billing|429|quota|rate.?limit/i.test(msg)
        ) {
          // continue to pollinations
        } else {
          // Other OpenAI errors: still try free fallback
        }
      }
    }

    try {
      const free = await this.generateImagePollinations(text);
      return { ...free, provider: 'pollinations' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        buffer: Buffer.alloc(0),
        mimeType: 'image/png',
        error:
          `Image generation failed (${msg}). Note: Groq cannot generate images (text/vision only). ` +
          `Use free Pollinations fallback (needs internet) or an OpenAI key with quota.`,
      };
    }
  }

  private async generateImageOpenAi(
    text: string,
    apiKey: string,
    baseUrl: string,
    options?: { model?: string; size?: string },
  ): Promise<{
    buffer: Buffer;
    mimeType: string;
    revisedPrompt?: string;
  }> {
    const model = options?.model?.trim() || 'dall-e-3';
    const size = options?.size?.trim() || '1024x1024';

    const res = await fetch(`${baseUrl}/images/generations`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        prompt: text.slice(0, 4000),
        n: 1,
        size,
        response_format: 'b64_json',
      }),
    });

    if (!res.ok) {
      const err = await res.text();
      throw new Error(`OpenAI image API error: ${res.status} ${err}`);
    }

    const data = (await res.json()) as {
      data?: Array<{ b64_json?: string; revised_prompt?: string; url?: string }>;
    };
    const item = data.data?.[0];
    const b64 = item?.b64_json;
    if (!b64) {
      const url = item?.url;
      if (url) {
        const imgRes = await fetch(url);
        if (!imgRes.ok) {
          throw new Error(`Failed to download generated image: ${imgRes.status}`);
        }
        const ab = await imgRes.arrayBuffer();
        return {
          buffer: Buffer.from(ab),
          mimeType: 'image/png',
          revisedPrompt: item?.revised_prompt,
        };
      }
      throw new Error('OpenAI image API returned no image data');
    }

    return {
      buffer: Buffer.from(b64, 'base64'),
      mimeType: 'image/png',
      revisedPrompt: item?.revised_prompt,
    };
  }

  /** Free text-to-image (no API key). Groq alternative for Slack images. */
  private async generateImagePollinations(text: string): Promise<{
    buffer: Buffer;
    mimeType: string;
    revisedPrompt?: string;
    url: string;
  }> {
    const encoded = encodeURIComponent(text.slice(0, 500));
    const url =
      `https://image.pollinations.ai/prompt/${encoded}` +
      `?width=1024&height=1024&nologo=true&enhance=true&seed=${Date.now() % 1_000_000}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 90_000);
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'GET',
        signal: controller.signal,
        headers: { Accept: 'image/*' },
      });
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      throw new Error(`Pollinations HTTP ${res.status}`);
    }

    const ctype = res.headers.get('content-type') || '';
    if (ctype.includes('application/json') || ctype.includes('text/')) {
      const body = await res.text();
      throw new Error(`Pollinations unexpected response: ${body.slice(0, 200)}`);
    }

    const ab = await res.arrayBuffer();
    if (!ab.byteLength) {
      throw new Error('Pollinations returned empty image');
    }

    const mimeType = ctype.startsWith('image/')
      ? ctype.split(';')[0]
      : 'image/jpeg';

    return {
      buffer: Buffer.from(ab),
      mimeType,
      revisedPrompt: text,
      // Same URL Slack can fetch for Block Kit (no files:write needed)
      url,
    };
  }

  /**
   * Text-to-video for TikTok / Reels-style posts.
   * Pollinations video models require POLLINATIONS_API_KEY (paid pollen).
   * Without a key, callers fall back to image→ffmpeg motion reel + voice.
   */
  async generateVideo(
    prompt: string,
    options?: {
      duration?: number;
      aspectRatio?: '9:16' | '16:9';
      imageUrl?: string;
      audio?: boolean;
    },
  ): Promise<{
    buffer: Buffer;
    mimeType: string;
    provider?: string;
    error?: string;
    url?: string;
  }> {
    const text = prompt.trim();
    if (!text) {
      return {
        buffer: Buffer.alloc(0),
        mimeType: 'video/mp4',
        error: 'Video prompt is empty',
      };
    }

    const apiKey =
      process.env['POLLINATIONS_API_KEY'] ||
      process.env['ENTER_POLLINATIONS_API_KEY'] ||
      '';
    if (!apiKey) {
      return {
        buffer: Buffer.alloc(0),
        mimeType: 'video/mp4',
        error:
          'POLLINATIONS_API_KEY missing — real AI video needs a key from enter.pollinations.ai. Using motion+voice image reel fallback.',
      };
    }

    const duration = options?.duration ?? 5;
    const aspect = options?.aspectRatio ?? '9:16';
    const models = [
      process.env['POLLINATIONS_VIDEO_MODEL'] || '',
      'wan-fast',
      'seedance-2.0',
      'veo',
      'wan',
    ].filter(Boolean);

    let lastError = 'Pollinations video failed';
    for (const model of models) {
      const encoded = encodeURIComponent(text.slice(0, 400));
      const params = new URLSearchParams({
        model,
        duration: String(duration),
        aspectRatio: aspect,
        nologo: 'true',
        audio: options?.audio === false ? 'false' : 'true',
      });
      if (options?.imageUrl) params.set('image', options.imageUrl);
      const url = `https://gen.pollinations.ai/video/${encoded}?${params.toString()}`;
      const headers: Record<string, string> = {
        Accept: 'video/mp4,video/*,*/*',
        Authorization: `Bearer ${apiKey}`,
      };
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 180_000);
      try {
        const res = await fetch(url, {
          method: 'GET',
          signal: controller.signal,
          headers,
        });
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          lastError = `Pollinations ${model} HTTP ${res.status} ${body.slice(0, 120)}`;
          continue;
        }
        const ctype = res.headers.get('content-type') || '';
        if (ctype.includes('application/json') || ctype.includes('text/')) {
          const body = await res.text();
          lastError = `Pollinations ${model}: ${body.slice(0, 160)}`;
          continue;
        }
        const ab = await res.arrayBuffer();
        if (!ab.byteLength) {
          lastError = `Pollinations ${model} returned empty body`;
          continue;
        }
        return {
          buffer: Buffer.from(ab),
          mimeType: 'video/mp4',
          provider: `pollinations:${model}`,
          url,
        };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      } finally {
        clearTimeout(timer);
      }
    }

    return {
      buffer: Buffer.alloc(0),
      mimeType: 'video/mp4',
      error: lastError,
    };
  }

  private mockResponse(prompt: string, provider: string): string {
    const lower = prompt.toLowerCase();
    if (lower.includes('refund') || lower.includes('order')) {
      return 'I understand you need help with your order refund. I have reviewed your request and can assist with the refund process for order #123. Please allow 3-5 business days for processing.';
    }
    if (lower.includes('classify') || lower.includes('categor')) {
      if (/billing|payment|refund|invoice/.test(lower)) return 'Billing';
      if (/bug|error|crash|technical/.test(lower)) return 'Technical';
      return 'General';
    }
    return `[Demo mode — add ${provider} API key / URL in Settings]\n\nProcessed your message: "${prompt.slice(0, 120)}..."`;
  }
}
