import { Injectable, Logger } from '@nestjs/common';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';

export interface PlatformSlackConfig {
  botToken?: string;
  defaultChannel?: string;
  updatedAt?: string;
}

interface StoreFile {
  config: PlatformSlackConfig | null;
}

/**
 * Platform Slack bot (one shared token for the whole app).
 * Workflow Slack nodes only set channel + message.
 */
@Injectable()
export class SlackCredentialsStore {
  private readonly logger = new Logger(SlackCredentialsStore.name);
  private readonly filePath = join(
    process.cwd(),
    'data',
    'slack-credentials.json',
  );

  get(): PlatformSlackConfig | null {
    const fromEnv = this.fromEnv();
    if (fromEnv) return fromEnv;
    const file = this.read();
    return file.config ? this.normalize(file.config) : null;
  }

  isConfigured(): boolean {
    const c = this.get();
    return !!c?.botToken?.trim();
  }

  getStatus(): {
    configured: boolean;
    defaultChannel: string | null;
    source: 'env' | 'local-file' | 'none';
    message: string;
    maskedToken?: string;
  } {
    const envCfg = this.fromEnv();
    if (envCfg?.botToken) {
      return {
        configured: true,
        defaultChannel: envCfg.defaultChannel ?? '#general',
        source: 'env',
        message:
          'Slack bot ready — workflow Slack nodes only need channel + message',
        maskedToken: this.mask(envCfg.botToken),
      };
    }
    const file = this.read().config;
    if (file?.botToken?.trim()) {
      return {
        configured: true,
        defaultChannel: file.defaultChannel ?? '#general',
        source: 'local-file',
        message:
          'Slack bot ready — workflow Slack nodes only need channel + message',
        maskedToken: this.mask(file.botToken),
      };
    }
    return {
      configured: false,
      defaultChannel: null,
      source: 'none',
      message:
        'Not configured — Settings → Slack. Create a Slack app, add chat:write, install, paste Bot Token (xoxb-…).',
    };
  }

  save(input: Partial<PlatformSlackConfig>): {
    saved: boolean;
    defaultChannel: string | null;
  } {
    const existing = this.read().config;
    const rawToken = String(input.botToken ?? '')
      .trim()
      .replace(/^Bearer\s+/i, '')
      .replace(/^["']|["']$/g, '');
    const merged: PlatformSlackConfig = {
      botToken: rawToken || existing?.botToken,
      defaultChannel:
        input.defaultChannel?.trim() ||
        existing?.defaultChannel ||
        '#general',
      updatedAt: new Date().toISOString(),
    };
    const normalized = this.normalize(merged);
    if (!normalized.botToken) {
      throw new Error('Slack Bot Token (xoxb-…) is required');
    }
    // Bot tokens are xoxb-… ; also accept legacy/test longer tokens starting with xoxb
    if (!normalized.botToken.startsWith('xoxb-')) {
      throw new Error(
        'Wrong token type. Use Bot User OAuth Token starting with xoxb- (not xoxp- user token). Copy from Slack App → OAuth & Permissions.',
      );
    }
    if (normalized.botToken.length < 20) {
      throw new Error(
        'Token looks too short — paste the full Bot User OAuth Token from Slack.',
      );
    }
    this.write({ config: normalized });
    this.logger.log(
      `Saved Slack bot (channel=${normalized.defaultChannel}) → ${this.filePath}`,
    );
    return {
      saved: true,
      defaultChannel: normalized.defaultChannel ?? null,
    };
  }

  getFilePath(): string {
    return this.filePath;
  }

  private mask(token: string): string {
    const t = token.trim();
    if (t.length < 12) return 'xoxb-…';
    return `${t.slice(0, 8)}…${t.slice(-4)}`;
  }

  private fromEnv(): PlatformSlackConfig | null {
    const botToken = (process.env.SLACK_BOT_TOKEN || '').trim();
    if (!botToken) return null;
    return this.normalize({
      botToken,
      defaultChannel: (process.env.SLACK_DEFAULT_CHANNEL || '#general').trim(),
    });
  }

  private normalize(c: PlatformSlackConfig): PlatformSlackConfig {
    let ch = (c.defaultChannel || '#general').trim();
    if (ch && !ch.startsWith('#') && !ch.startsWith('C') && !ch.startsWith('G')) {
      ch = `#${ch}`;
    }
    return {
      botToken: c.botToken?.trim() || undefined,
      defaultChannel: ch || '#general',
      updatedAt: c.updatedAt,
    };
  }

  private read(): StoreFile {
    try {
      if (!existsSync(this.filePath)) return { config: null };
      return JSON.parse(readFileSync(this.filePath, 'utf-8')) as StoreFile;
    } catch (err) {
      this.logger.warn(`Could not read Slack credentials: ${String(err)}`);
      return { config: null };
    }
  }

  private write(data: StoreFile): void {
    const dir = join(this.filePath, '..');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(this.filePath, JSON.stringify(data, null, 2), 'utf-8');
  }
}
