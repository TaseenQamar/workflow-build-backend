import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, IntegrationType } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { LocalKeysStore } from './local-keys.store';
import { AiPreferencesStore, AiProviderName } from './ai-preferences.store';

export interface ProviderStatus {
  configured: boolean;
  source: 'env' | 'database' | 'local-file' | 'none';
  maskedKey?: string;
}

@Injectable()
export class IntegrationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly localKeys: LocalKeysStore,
    private readonly aiPreferences: AiPreferencesStore,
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
    const defaultProvider = this.aiPreferences.getDefaultProvider();
    const activeConfigured =
      defaultProvider === 'gemini' ? gemini.configured : openai.configured;

    return {
      openai,
      gemini,
      defaultProvider,
      demoMode: !openai.configured && !gemini.configured,
      message: !openai.configured && !gemini.configured
        ? 'No AI API key — demo mode. Settings se OpenAI ya Gemini key add karein'
        : activeConfigured
          ? `Active: ${defaultProvider === 'gemini' ? 'Google Gemini' : 'OpenAI'} — chat isi se chalega`
          : `${defaultProvider === 'gemini' ? 'Gemini' : 'OpenAI'} selected hai lekin uski key missing — doosri provider ki key set karein ya provider change karein`,
    };
  }

  getDefaultAiProvider(): AiProviderName {
    return this.aiPreferences.getDefaultProvider();
  }

  setDefaultAiProvider(provider: AiProviderName) {
    this.aiPreferences.setDefaultProvider(provider);
    return { defaultProvider: provider, saved: true };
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
