import { Injectable, Logger } from '@nestjs/common';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import {
  AiProviderName,
  getProviderPreset,
  isAiProviderName,
} from './llm-provider.catalog';

export interface LlmEndpointConfig {
  apiKey?: string;
  baseUrl?: string;
  defaultModel?: string;
}

interface EndpointsFile {
  endpoints: Partial<Record<AiProviderName, LlmEndpointConfig>>;
}

@Injectable()
export class LlmEndpointsStore {
  private readonly logger = new Logger(LlmEndpointsStore.name);
  private readonly filePath = join(
    __dirname,
    '..',
    '..',
    '..',
    'data',
    'llm-endpoints.json',
  );

  get(provider: AiProviderName): LlmEndpointConfig {
    const file = this.read();
    return { ...(file.endpoints[provider] ?? {}) };
  }

  upsert(
    provider: AiProviderName,
    patch: LlmEndpointConfig,
  ): LlmEndpointConfig {
    const file = this.read();
    const prev = file.endpoints[provider] ?? {};
    const next: LlmEndpointConfig = { ...prev };

    if (patch.apiKey !== undefined) {
      const key = patch.apiKey.trim();
      if (key) next.apiKey = key;
    }
    if (patch.baseUrl !== undefined) {
      next.baseUrl = patch.baseUrl.trim();
    }
    if (patch.defaultModel !== undefined) {
      next.defaultModel = patch.defaultModel.trim();
    }

    file.endpoints[provider] = next;
    this.write(file);
    this.logger.log(`LLM endpoint updated for ${provider}`);
    return { ...next };
  }

  /** Resolved runtime config merged with preset defaults. */
  resolve(provider: AiProviderName): {
    apiKey: string | null;
    baseUrl: string;
    defaultModel: string;
    configured: boolean;
    source: 'local-file' | 'none';
  } {
    const preset = getProviderPreset(provider);
    const stored = this.get(provider);
    const apiKey = stored.apiKey?.trim() || null;
    const baseUrl = (stored.baseUrl?.trim() || preset.defaultBaseUrl).trim();
    const defaultModel =
      stored.defaultModel?.trim() || preset.defaultModel || '';

    const configured =
      provider === 'ollama'
        ? !!baseUrl
        : provider === 'custom'
          ? !!baseUrl
          : !!apiKey;

    return {
      apiKey,
      baseUrl,
      defaultModel,
      configured,
      source: apiKey || stored.baseUrl ? 'local-file' : 'none',
    };
  }

  private read(): EndpointsFile {
    try {
      if (!existsSync(this.filePath)) return { endpoints: {} };
      const raw = JSON.parse(readFileSync(this.filePath, 'utf-8')) as {
        endpoints?: Record<string, LlmEndpointConfig>;
      };
      const endpoints: EndpointsFile['endpoints'] = {};
      for (const [key, value] of Object.entries(raw.endpoints ?? {})) {
        if (isAiProviderName(key) && value && typeof value === 'object') {
          endpoints[key] = {
            apiKey:
              typeof value.apiKey === 'string' ? value.apiKey : undefined,
            baseUrl:
              typeof value.baseUrl === 'string' ? value.baseUrl : undefined,
            defaultModel:
              typeof value.defaultModel === 'string'
                ? value.defaultModel
                : undefined,
          };
        }
      }
      return { endpoints };
    } catch {
      return { endpoints: {} };
    }
  }

  private write(data: EndpointsFile): void {
    const dir = join(this.filePath, '..');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(this.filePath, JSON.stringify(data, null, 2), 'utf-8');
  }
}
