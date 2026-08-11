import { Injectable, Logger } from '@nestjs/common';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import {
  VideoToolName,
  VIDEO_TOOL_PRESETS,
  getVideoToolPreset,
  isVideoToolName,
} from './video-provider.catalog';

export type { VideoToolName } from './video-provider.catalog';

interface VideoToolsFile {
  defaultProvider: VideoToolName;
  keys: Partial<Record<VideoToolName, string>>;
  models: Partial<Record<VideoToolName, string>>;
  updatedAt?: string;
}

/**
 * Selected video tool + per-tool API keys (Settings → Video generation).
 * Also migrates legacy pollinations-credentials.json if present.
 */
@Injectable()
export class VideoToolsStore {
  private readonly logger = new Logger(VideoToolsStore.name);
  private readonly filePath = join(
    process.cwd(),
    'data',
    'video-tools.json',
  );
  private readonly legacyPollinationsPath = join(
    process.cwd(),
    'data',
    'pollinations-credentials.json',
  );

  getDefaultProvider(): VideoToolName {
    return this.read().defaultProvider;
  }

  setDefaultProvider(provider: VideoToolName): void {
    if (!isVideoToolName(provider)) {
      throw new Error(`Unknown video tool: ${String(provider)}`);
    }
    const data = this.read();
    data.defaultProvider = provider;
    data.updatedAt = new Date().toISOString();
    this.write(data);
    this.logger.log(`Default video tool → ${provider}`);
  }

  getModel(provider?: VideoToolName): string {
    const p = provider ?? this.getDefaultProvider();
    const custom = this.read().models[p]?.trim();
    return custom || getVideoToolPreset(p).defaultModel;
  }

  setModel(provider: VideoToolName, model: string): void {
    const data = this.read();
    data.models[provider] = model.trim();
    data.updatedAt = new Date().toISOString();
    this.write(data);
  }

  getApiKey(provider: VideoToolName): string {
    if (provider === 'local') return '';
    if (provider === 'pollinations') {
      const env = (
        process.env['POLLINATIONS_API_KEY'] ||
        process.env['ENTER_POLLINATIONS_API_KEY'] ||
        ''
      ).trim();
      if (env) return env;
    }
    if (provider === 'replicate') {
      const env = (process.env['REPLICATE_API_TOKEN'] || '').trim();
      if (env) return env;
    }
    if (provider === 'fal') {
      const env = (
        process.env['FAL_KEY'] ||
        process.env['FAL_API_KEY'] ||
        ''
      ).trim();
      if (env) return env;
    }
    return String(this.read().keys[provider] ?? '')
      .trim()
      .replace(/^Bearer\s+/i, '')
      .replace(/^Key\s+/i, '');
  }

  /** @deprecated use getApiKey('pollinations') */
  getApiKeyPollinations(): string {
    return this.getApiKey('pollinations');
  }

  saveKey(provider: VideoToolName, apiKey: string): { saved: boolean } {
    if (provider === 'local') {
      return { saved: true };
    }
    const raw = String(apiKey ?? '')
      .trim()
      .replace(/^Bearer\s+/i, '')
      .replace(/^Key\s+/i, '')
      .replace(/^["']|["']$/g, '');
    if (!raw || raw.length < 8) {
      throw new Error(`Paste a valid API key for ${provider}`);
    }
    const data = this.read();
    data.keys[provider] = raw;
    data.updatedAt = new Date().toISOString();
    this.write(data);
    this.logger.log(`Saved ${provider} video API key`);
    return { saved: true };
  }

  /** Back-compat for old Pollinations-only Settings endpoint */
  save(input: { apiKey: string }): { saved: boolean } {
    return this.saveKey('pollinations', input.apiKey);
  }

  isConfigured(provider?: VideoToolName): boolean {
    const p = provider ?? this.getDefaultProvider();
    const preset = getVideoToolPreset(p);
    if (!preset.needsKey) return true;
    return !!this.getApiKey(p);
  }

  getStatus(provider?: VideoToolName): {
    configured: boolean;
    provider: VideoToolName;
    source: 'env' | 'local-file' | 'none' | 'builtin';
    message: string;
    maskedKey?: string;
    model: string;
    presets: typeof VIDEO_TOOL_PRESETS;
  } {
    const p = provider ?? this.getDefaultProvider();
    const preset = getVideoToolPreset(p);
    const model = this.getModel(p);

    if (p === 'local') {
      return {
        configured: true,
        provider: p,
        source: 'builtin',
        message: 'Local FFmpeg reel — no login needed',
        model,
        presets: VIDEO_TOOL_PRESETS,
      };
    }

    const key = this.getApiKey(p);
    if (!key) {
      return {
        configured: false,
        provider: p,
        source: 'none',
        message: `Not configured — login at ${preset.loginUrl || preset.keysUrl}, paste API key, Save.`,
        model,
        presets: VIDEO_TOOL_PRESETS,
      };
    }

    const envHit =
      (p === 'pollinations' &&
        !!(
          process.env['POLLINATIONS_API_KEY'] ||
          process.env['ENTER_POLLINATIONS_API_KEY']
        )) ||
      (p === 'replicate' && !!process.env['REPLICATE_API_TOKEN']) ||
      (p === 'fal' && !!(process.env['FAL_KEY'] || process.env['FAL_API_KEY']));

    return {
      configured: true,
      provider: p,
      source: envHit ? 'env' : 'local-file',
      message: `${preset.label} ready for AI video`,
      maskedKey: this.mask(key),
      model,
      presets: VIDEO_TOOL_PRESETS,
    };
  }

  getFilePath(): string {
    return this.filePath;
  }

  private mask(key: string): string {
    const t = key.trim();
    if (t.length < 10) return '••••';
    return `${t.slice(0, 4)}…${t.slice(-4)}`;
  }

  private read(): VideoToolsFile {
    try {
      if (existsSync(this.filePath)) {
        const raw = JSON.parse(
          readFileSync(this.filePath, 'utf-8'),
        ) as Partial<VideoToolsFile>;
        return {
          defaultProvider: isVideoToolName(raw.defaultProvider)
            ? raw.defaultProvider
            : 'pollinations',
          keys: raw.keys ?? {},
          models: raw.models ?? {},
          updatedAt: raw.updatedAt,
        };
      }
    } catch (err) {
      this.logger.warn(`Could not read video-tools.json: ${String(err)}`);
    }

    // Migrate legacy pollinations file
    const migrated: VideoToolsFile = {
      defaultProvider: 'pollinations',
      keys: {},
      models: {},
    };
    try {
      if (existsSync(this.legacyPollinationsPath)) {
        const legacy = JSON.parse(
          readFileSync(this.legacyPollinationsPath, 'utf-8'),
        ) as { config?: { apiKey?: string } };
        const k = String(legacy?.config?.apiKey ?? '').trim();
        if (k) {
          migrated.keys.pollinations = k;
          this.write(migrated);
          this.logger.log('Migrated pollinations-credentials.json → video-tools.json');
        }
      }
    } catch {
      /* ignore */
    }
    return migrated;
  }

  private write(data: VideoToolsFile): void {
    const dir = join(this.filePath, '..');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(this.filePath, JSON.stringify(data, null, 2), 'utf-8');
  }
}
