import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, IntegrationType } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { LocalKeysStore } from './local-keys.store';
import { AiPreferencesStore, AiProviderName } from './ai-preferences.store';
import { LlmEndpointsStore } from './llm-endpoints.store';
import {
  getProviderPreset,
  LLM_PROVIDER_PRESETS,
  normalizeOpenAiBaseUrl,
} from './llm-provider.catalog';

export interface ProviderStatus {
  configured: boolean;
  source: 'env' | 'database' | 'local-file' | 'none';
  maskedKey?: string;
  baseUrl?: string;
  defaultModel?: string;
  free?: boolean;
  label?: string;
}

@Injectable()
export class IntegrationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly localKeys: LocalKeysStore,
    private readonly aiPreferences: AiPreferencesStore,
    private readonly llmEndpoints: LlmEndpointsStore,
  ) {}

  findAll() {
    return this.prisma.integration.findMany({
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        name: true,
        type: true,
        active: true,
        createdAt: true,
        updatedAt: true,
      },
    });
  }

  async findOne(id: string) {
    const integration = await this.prisma.integration.findUnique({
      where: { id },
    });
    if (!integration) throw new NotFoundException(`Integration ${id} not found`);
    return integration;
  }

  create(data: {
    name: string;
    type: IntegrationType;
    config: Record<string, unknown>;
  }) {
    return this.prisma.integration.create({
      data: {
        ...data,
        config: data.config as Prisma.InputJsonValue,
      },
    });
  }

  async update(
    id: string,
    data: Partial<{ name: string; config: Record<string, unknown>; active: boolean }>,
  ) {
    await this.findOne(id);
    return this.prisma.integration.update({
      where: { id },
      data: {
        ...data,
        config: data.config as Prisma.InputJsonValue | undefined,
      },
    });
  }

  async remove(id: string) {
    await this.findOne(id);
    return this.prisma.integration.delete({ where: { id } });
  }

  async getApiKey(type: IntegrationType): Promise<string | null> {
    const envMap: Record<IntegrationType, string> = {
      OPENAI: 'OPENAI_API_KEY',
      GEMINI: 'GEMINI_API_KEY',
      SLACK: 'SLACK_BOT_TOKEN',
      SENDGRID: 'SENDGRID_API_KEY',
      SMTP: 'SMTP_PASSWORD',
      N8N: 'N8N_API_KEY',
      WEBHOOK: 'WEBHOOK_SECRET',
    };

    const envVal =
      this.config.get<string>(envMap[type]) ||
      process.env[envMap[type]];
    if (envVal?.trim()) return envVal.trim();

    const local = this.localKeys.get(type);
    if (local) return local;

    if (!this.prisma.isConnected) return null;

    const integration = await this.prisma.integration.findFirst({
      where: { type, active: true },
      orderBy: { updatedAt: 'desc' },
    });
    if (!integration) return null;

    const config = integration.config as { apiKey?: string };
    return config.apiKey?.trim() || null;
  }

  async getAiStatus() {
    const [openai, gemini] = await Promise.all([
      this.getProviderStatus('OPENAI'),
      this.getProviderStatus('GEMINI'),
    ]);

    const groq = this.getCompatProviderStatus('groq');
    const openrouter = this.getCompatProviderStatus('openrouter');
    const ollama = this.getCompatProviderStatus('ollama');
    const custom = this.getCompatProviderStatus('custom');

    // Optional baseUrl override for OpenAI from llm-endpoints
    const openaiEndpoint = this.llmEndpoints.get('openai');
    if (openaiEndpoint.baseUrl) {
      openai.baseUrl = normalizeOpenAiBaseUrl(openaiEndpoint.baseUrl);
    } else {
      openai.baseUrl = getProviderPreset('openai').defaultBaseUrl;
    }
    openai.defaultModel =
      openaiEndpoint.defaultModel || getProviderPreset('openai').defaultModel;
    openai.free = false;
    openai.label = 'OpenAI';

    gemini.defaultModel = getProviderPreset('gemini').defaultModel;
    gemini.free = true;
    gemini.label = 'Google Gemini';

    const providers = {
      openai,
      gemini,
      groq,
      openrouter,
      ollama,
      custom,
    };

    const defaultProvider = this.aiPreferences.getDefaultProvider();
    const active = providers[defaultProvider];
    const anyConfigured = Object.values(providers).some((p) => p.configured);
    const label = getProviderPreset(defaultProvider).label;

    return {
      openai,
      gemini,
      groq,
      openrouter,
      ollama,
      custom,
      providers,
      presets: LLM_PROVIDER_PRESETS,
      defaultProvider,
      demoMode: !anyConfigured,
      message: !anyConfigured
        ? 'No AI provider configured — demo mode. Add a free key (Groq / OpenRouter / Gemini) or Custom API URL'
        : active?.configured
          ? `Active: ${label} — chat will use this provider`
          : `${label} is selected but not configured — add key/URL or switch provider`,
    };
  }

  getDefaultAiProvider(): AiProviderName {
    return this.aiPreferences.getDefaultProvider();
  }

  setDefaultAiProvider(provider: AiProviderName) {
    this.aiPreferences.setDefaultProvider(provider);
    return { defaultProvider: provider, saved: true };
  }

  /**
   * Resolve OpenAI-compatible endpoint (Groq / OpenRouter / Ollama / Custom / OpenAI).
   * OpenAI also falls back to env/DB keys via getApiKey('OPENAI').
   */
  async resolveOpenAiCompatible(
    provider: Exclude<AiProviderName, 'gemini'>,
  ): Promise<{
    apiKey: string | null;
    baseUrl: string;
    defaultModel: string;
    configured: boolean;
  }> {
    const preset = getProviderPreset(provider);
    const stored = this.llmEndpoints.resolve(provider);

    let apiKey = stored.apiKey;
    if (provider === 'openai' && !apiKey) {
      apiKey = await this.getApiKey('OPENAI');
    }
    // Ollama often needs no key; custom may use empty or "ollama"
    if (provider === 'ollama' && !apiKey) {
      apiKey = 'ollama';
    }

    const baseUrl = normalizeOpenAiBaseUrl(
      stored.baseUrl || preset.defaultBaseUrl,
    );
    const defaultModel = stored.defaultModel || preset.defaultModel;

    const configured =
      provider === 'ollama' || provider === 'custom'
        ? !!baseUrl && baseUrl.length > 8
        : !!apiKey;

    return { apiKey, baseUrl, defaultModel, configured };
  }

  async upsertLlmEndpoint(body: {
    provider: AiProviderName;
    apiKey?: string;
    baseUrl?: string;
    defaultModel?: string;
  }) {
    const provider = body.provider;

    const saved = this.llmEndpoints.upsert(provider, {
      apiKey: body.apiKey,
      baseUrl: body.baseUrl,
      defaultModel: body.defaultModel,
    });

    // Keep legacy OPENAI / GEMINI keys in sync for Settings compatibility
    if (provider === 'openai' && body.apiKey?.trim()) {
      await this.upsertApiKey('OPENAI', body.apiKey.trim());
    }
    if (provider === 'gemini' && body.apiKey?.trim()) {
      await this.upsertApiKey('GEMINI', body.apiKey.trim());
    }

    return {
      provider,
      saved: true,
      storage: 'local-file',
      baseUrl: saved.baseUrl ?? getProviderPreset(provider).defaultBaseUrl,
      defaultModel:
        saved.defaultModel ?? getProviderPreset(provider).defaultModel,
      maskedKey: saved.apiKey ? this.maskKey(saved.apiKey) : undefined,
    };
  }

  private getCompatProviderStatus(
    provider: Exclude<AiProviderName, 'openai' | 'gemini'>,
  ): ProviderStatus {
    const preset = getProviderPreset(provider);
    const resolved = this.llmEndpoints.resolve(provider);
    const hasKey = !!resolved.apiKey;
    const configured =
      provider === 'ollama' || provider === 'custom'
        ? !!resolved.baseUrl
        : hasKey;

    return {
      configured,
      source: hasKey || resolved.baseUrl ? 'local-file' : 'none',
      maskedKey: hasKey ? this.maskKey(resolved.apiKey!) : undefined,
      baseUrl: resolved.baseUrl || preset.defaultBaseUrl,
      defaultModel: resolved.defaultModel || preset.defaultModel,
      free: preset.free,
      label: preset.label,
    };
  }

  async getProviderStatus(type: IntegrationType): Promise<ProviderStatus> {
    const envMap: Record<string, string> = {
      OPENAI: 'OPENAI_API_KEY',
      GEMINI: 'GEMINI_API_KEY',
    };

    const envKey = envMap[type];
    const envVal =
      (envKey && (this.config.get<string>(envKey) || process.env[envKey])) ||
      null;
    if (envVal?.trim()) {
      return {
        configured: true,
        source: 'env',
        maskedKey: this.maskKey(envVal),
      };
    }

    const local = this.localKeys.get(type);
    if (local) {
      return {
        configured: true,
        source: 'local-file',
        maskedKey: this.maskKey(local),
      };
    }

    if (!this.prisma.isConnected) {
      return { configured: false, source: 'none' };
    }

    const integration = await this.prisma.integration.findFirst({
      where: { type, active: true },
      orderBy: { updatedAt: 'desc' },
    });
    const apiKey = (integration?.config as { apiKey?: string })?.apiKey;
    if (apiKey?.trim()) {
      return {
        configured: true,
        source: 'database',
        maskedKey: this.maskKey(apiKey),
      };
    }

    return { configured: false, source: 'none' };
  }

  async upsertApiKey(type: IntegrationType, apiKey: string) {
    const trimmed = apiKey.trim();
    if (!trimmed) {
      throw new NotFoundException('API key cannot be empty');
    }

    this.localKeys.set(type, trimmed);

    if (!this.prisma.isConnected) {
      return {
        type,
        saved: true,
        storage: 'local-file',
        path: this.localKeys.getFilePath(),
      };
    }

    try {
      const existing = await this.prisma.integration.findFirst({
        where: { type },
        orderBy: { updatedAt: 'desc' },
      });

      if (existing) {
        await this.prisma.integration.update({
          where: { id: existing.id },
          data: {
            config: { apiKey: trimmed } as Prisma.InputJsonValue,
            active: true,
          },
        });
        return { type, saved: true, storage: 'database' };
      }

      const names: Record<IntegrationType, string> = {
        OPENAI: 'OpenAI API',
        GEMINI: 'Gemini API',
        SLACK: 'Slack Bot',
        SENDGRID: 'SendGrid',
        SMTP: 'SMTP',
        N8N: 'n8n API',
        WEBHOOK: 'Webhook Secret',
      };

      await this.prisma.integration.create({
        data: {
          name: names[type],
          type,
          config: { apiKey: trimmed } as Prisma.InputJsonValue,
          active: true,
        },
      });

      return { type, saved: true, storage: 'database' };
    } catch {
      return {
        type,
        saved: true,
        storage: 'local-file',
        path: this.localKeys.getFilePath(),
        warning: 'Database unavailable — key saved to local file',
      };
    }
  }

  private maskKey(key: string): string {
    if (key.length <= 8) return '••••••••';
    return `${key.slice(0, 3)}••••${key.slice(-4)}`;
  }
}
