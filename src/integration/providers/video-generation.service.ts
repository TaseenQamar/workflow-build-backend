import { Injectable, Logger } from '@nestjs/common';
import {
  VideoToolName,
  getVideoToolPreset,
  isVideoToolName,
} from '../video-provider.catalog';
import { VideoToolsStore } from '../video-tools.store';

export type GenerateVideoResult = {
  buffer: Buffer;
  mimeType: string;
  provider?: string;
  error?: string;
  url?: string;
};

/**
 * Multi-provider text-to-video for Shorts / Reels.
 * Selected tool comes from Settings (or per-call override).
 */
@Injectable()
export class VideoGenerationService {
  private readonly logger = new Logger(VideoGenerationService.name);

  constructor(private readonly tools: VideoToolsStore) {}

  async generate(
    prompt: string,
    options?: {
      duration?: number;
      aspectRatio?: '9:16' | '16:9';
      imageUrl?: string;
      audio?: boolean;
      /** Override Settings default */
      tool?: string;
      model?: string;
    },
  ): Promise<GenerateVideoResult> {
    const text = prompt.trim();
    if (!text) {
      return {
        buffer: Buffer.alloc(0),
        mimeType: 'video/mp4',
        error: 'Video prompt is empty',
      };
    }

    const toolRaw = options?.tool || this.tools.getDefaultProvider();
    const tool: VideoToolName = isVideoToolName(toolRaw)
      ? toolRaw
      : this.tools.getDefaultProvider();
    const duration = Math.max(4, Math.min(options?.duration ?? 10, 30));
    const aspect = options?.aspectRatio ?? '9:16';
    const model = (options?.model || this.tools.getModel(tool)).trim();

    this.logger.log(`Video generate via ${tool} model=${model} dur=${duration}`);

    if (tool === 'local') {
      return {
        buffer: Buffer.alloc(0),
        mimeType: 'video/mp4',
        provider: 'local',
        error:
          'Local FFmpeg reel selected — skipping cloud AI (images + ffmpeg used next).',
      };
    }

    if (!this.tools.isConfigured(tool)) {
      const preset = getVideoToolPreset(tool);
      return {
        buffer: Buffer.alloc(0),
        mimeType: 'video/mp4',
        provider: tool,
        error: `${preset.label} key missing — Settings → Video tool → Login → Save key (or switch to Local FFmpeg).`,
      };
    }

    if (tool === 'pollinations') {
      return this.generatePollinations(text, {
        duration,
        aspect,
        imageUrl: options?.imageUrl,
        audio: options?.audio,
        model,
      });
    }
    if (tool === 'replicate') {
      return this.generateReplicate(text, {
        duration,
        aspect,
        imageUrl: options?.imageUrl,
        model,
      });
    }
    if (tool === 'fal') {
      return this.generateFal(text, {
        duration,
        aspect,
        imageUrl: options?.imageUrl,
        model,
      });
    }

    return {
      buffer: Buffer.alloc(0),
      mimeType: 'video/mp4',
      error: `Unknown video tool: ${tool}`,
    };
  }

  private async generatePollinations(
    text: string,
    opts: {
      duration: number;
      aspect: string;
      imageUrl?: string;
      audio?: boolean;
      model: string;
    },
  ): Promise<GenerateVideoResult> {
    const apiKey = this.tools.getApiKey('pollinations');
    // Prefer cheapest motion first (wan-fast ~0.05 pollen), then better quality
    const models = [
      opts.model,
      'wan-fast',
      'p-video',
      'wan',
      'veo',
      'nova-reel',
      'seedance-2.0',
    ].filter((m, i, a) => m && a.indexOf(m) === i);

    let lastError = 'Pollinations video failed';
    for (const model of models) {
      const encoded = encodeURIComponent(text.slice(0, 900));
      const params = new URLSearchParams({
        model,
        duration: String(Math.min(opts.duration, 15)),
        aspectRatio: opts.aspect,
        nologo: 'true',
        audio: opts.audio === false ? 'false' : 'true',
      });
      if (opts.imageUrl) params.set('image', opts.imageUrl);
      const url = `https://gen.pollinations.ai/video/${encoded}?${params.toString()}`;
      const headers: Record<string, string> = {
        Accept: 'video/mp4,video/*,*/*',
        Authorization: `Bearer ${apiKey}`,
      };
      try {
        const res = await fetch(url, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(180_000),
        });
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          lastError = `Pollinations ${model} HTTP ${res.status} ${body.slice(0, 180)}`;
          // No credits / payment — don't burn time retrying every model
          if (
            res.status === 402 ||
            /insufficient balance|payment_required|PAYMENT_REQUIRED/i.test(body)
          ) {
            return {
              buffer: Buffer.alloc(0),
              mimeType: 'video/mp4',
              provider: 'pollinations',
              error:
                'Pollinations pollen balance is 0. Earn free pollen via Quests (or buy ~$1) at https://enter.pollinations.ai — then use model wan-fast (~0.05 pollen / short motion clip). Unlimited free motion video APIs do not exist.',
            };
          }
          continue;
        }
        const ctype = res.headers.get('content-type') || '';
        if (ctype.includes('application/json') || ctype.includes('text/')) {
          const body = await res.text();
          lastError = `Pollinations ${model}: ${body.slice(0, 160)}`;
          if (/insufficient balance|payment_required|PAYMENT_REQUIRED/i.test(body)) {
            return {
              buffer: Buffer.alloc(0),
              mimeType: 'video/mp4',
              provider: 'pollinations',
              error:
                'Pollinations pollen balance is 0. Earn Quests or buy ~$1 at https://enter.pollinations.ai — use wan-fast for cheapest real motion.',
            };
          }
          continue;
        }
        const ab = await res.arrayBuffer();
        if (!ab.byteLength) {
          lastError = `Pollinations ${model} empty`;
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
      }
    }
    return {
      buffer: Buffer.alloc(0),
      mimeType: 'video/mp4',
      error: lastError,
    };
  }

  private async generateReplicate(
    text: string,
    opts: {
      duration: number;
      aspect: string;
      imageUrl?: string;
      model: string;
    },
  ): Promise<GenerateVideoResult> {
    const token = this.tools.getApiKey('replicate');
    // Prefer models.create style: owner/name
    const modelPath = opts.model.includes('/')
      ? opts.model
      : 'wan-video/wan-2.1-1.3b';
    const url = `https://api.replicate.com/v1/models/${modelPath}/predictions`;
    const input: Record<string, unknown> = {
      prompt: text.slice(0, 800),
    };
    // Common optional fields across T2V models
    if (opts.aspect === '9:16') {
      input['aspect_ratio'] = '9:16';
      input['aspectRatio'] = '9:16';
    }
    if (opts.imageUrl) input['image'] = opts.imageUrl;
    input['duration'] = Math.min(opts.duration, 10);

    try {
      const create = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Prefer: 'wait=60',
        },
        body: JSON.stringify({ input }),
        signal: AbortSignal.timeout(120_000),
      });
      const created = (await create.json()) as {
        id?: string;
        status?: string;
        output?: unknown;
        error?: string;
        urls?: { get?: string };
      };
      if (!create.ok) {
        return {
          buffer: Buffer.alloc(0),
          mimeType: 'video/mp4',
          error: `Replicate HTTP ${create.status}: ${JSON.stringify(created).slice(0, 200)}`,
        };
      }

      let prediction = created;
      const getUrl =
        created.urls?.get ||
        (created.id
          ? `https://api.replicate.com/v1/predictions/${created.id}`
          : '');

      for (let i = 0; i < 60; i++) {
        const status = String(prediction.status || '');
        if (status === 'succeeded') break;
        if (status === 'failed' || status === 'canceled') {
          return {
            buffer: Buffer.alloc(0),
            mimeType: 'video/mp4',
            error: `Replicate ${status}: ${prediction.error || 'unknown'}`,
          };
        }
        if (!getUrl) break;
        await new Promise((r) => setTimeout(r, 2500));
        const poll = await fetch(getUrl, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(30_000),
        });
        prediction = (await poll.json()) as typeof created;
      }

      const out = prediction.output;
      const videoUrl = Array.isArray(out)
        ? String(out[0] ?? '')
        : typeof out === 'string'
          ? out
          : '';
      if (!/^https?:\/\//i.test(videoUrl)) {
        return {
          buffer: Buffer.alloc(0),
          mimeType: 'video/mp4',
          error: `Replicate returned no video URL (${prediction.status})`,
        };
      }
      const vid = await fetch(videoUrl, { signal: AbortSignal.timeout(120_000) });
      if (!vid.ok) {
        return {
          buffer: Buffer.alloc(0),
          mimeType: 'video/mp4',
          error: `Replicate download HTTP ${vid.status}`,
        };
      }
      const ab = await vid.arrayBuffer();
      return {
        buffer: Buffer.from(ab),
        mimeType: 'video/mp4',
        provider: `replicate:${modelPath}`,
        url: videoUrl,
      };
    } catch (err) {
      return {
        buffer: Buffer.alloc(0),
        mimeType: 'video/mp4',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async generateFal(
    text: string,
    opts: {
      duration: number;
      aspect: string;
      imageUrl?: string;
      model: string;
    },
  ): Promise<GenerateVideoResult> {
    const key = this.tools.getApiKey('fal');
    const model = opts.model || 'fal-ai/minimax/video-01-live';
    const url = `https://fal.run/${model}`;
    const body: Record<string, unknown> = {
      prompt: text.slice(0, 800),
      aspect_ratio: opts.aspect === '9:16' ? '9:16' : '16:9',
    };
    if (opts.imageUrl) body['image_url'] = opts.imageUrl;

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Key ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(180_000),
      });
      const data = (await res.json()) as {
        video?: { url?: string };
        video_url?: string;
        detail?: string;
        error?: string;
      };
      if (!res.ok) {
        return {
          buffer: Buffer.alloc(0),
          mimeType: 'video/mp4',
          error: `fal HTTP ${res.status}: ${JSON.stringify(data).slice(0, 200)}`,
        };
      }
      const videoUrl =
        data.video?.url || data.video_url || '';
      if (!/^https?:\/\//i.test(videoUrl)) {
        return {
          buffer: Buffer.alloc(0),
          mimeType: 'video/mp4',
          error: `fal returned no video URL: ${JSON.stringify(data).slice(0, 160)}`,
        };
      }
      const vid = await fetch(videoUrl, { signal: AbortSignal.timeout(120_000) });
      if (!vid.ok) {
        return {
          buffer: Buffer.alloc(0),
          mimeType: 'video/mp4',
          error: `fal download HTTP ${vid.status}`,
        };
      }
      const ab = await vid.arrayBuffer();
      return {
        buffer: Buffer.from(ab),
        mimeType: 'video/mp4',
        provider: `fal:${model}`,
        url: videoUrl,
      };
    } catch (err) {
      return {
        buffer: Buffer.alloc(0),
        mimeType: 'video/mp4',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
