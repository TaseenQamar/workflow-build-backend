import { Injectable, Logger } from '@nestjs/common';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';

export type EmailMailerMode = 'sendgrid' | 'smtp';

export interface PlatformEmailConfig {
  mode: EmailMailerMode;
  /** SendGrid API key (mode=sendgrid) */
  sendgridApiKey?: string;
  /** SMTP settings (mode=smtp) */
  smtpHost?: string;
  smtpPort?: number;
  smtpUser?: string;
  smtpPass?: string;
  /** From address shown to recipients (required for real delivery) */
  fromEmail?: string;
  fromName?: string;
  updatedAt?: string;
}

interface StoreFile {
  config: PlatformEmailConfig | null;
}

/**
 * Platform outbound mailer (one shared sender for the whole app).
 * Workflow users only set "To" on the Email node — no Gmail password per user.
 */
@Injectable()
export class EmailCredentialsStore {
  private readonly logger = new Logger(EmailCredentialsStore.name);
  private readonly filePath = join(
    process.cwd(),
    'data',
    'email-credentials.json',
  );

  get(): PlatformEmailConfig | null {
    const fromEnv = this.fromEnv();
    if (fromEnv) return fromEnv;

    const file = this.read();
    return file.config ? this.normalize(file.config) : null;
  }

  isConfigured(): boolean {
    const c = this.get();
    if (!c) return false;
    if (c.mode === 'sendgrid') return !!(c.sendgridApiKey && c.fromEmail);
    return !!(c.smtpHost && c.smtpUser && c.smtpPass && c.fromEmail);
  }

  getStatus(): {
    configured: boolean;
    mode: EmailMailerMode | null;
    fromEmail: string | null;
    source: 'env' | 'local-file' | 'none';
    message: string;
  } {
    const envCfg = this.fromEnv();
    if (envCfg && this.configLooksReady(envCfg)) {
      return {
        configured: true,
        mode: envCfg.mode,
        fromEmail: envCfg.fromEmail ?? null,
        source: 'env',
        message: `Platform mailer ready (${envCfg.mode}) — workflows only need a To address`,
      };
    }

    const file = this.read().config;
    if (file && this.configLooksReady(file)) {
      return {
        configured: true,
        mode: file.mode,
        fromEmail: file.fromEmail ?? null,
        source: 'local-file',
        message: `Platform mailer ready (${file.mode}) — workflows only need a To address`,
      };
    }

    return {
      configured: false,
      mode: null,
      fromEmail: null,
      source: 'none',
      message:
        'Not configured — Settings → Outbound Email. One platform mailer; any user can put any To address (no Gmail password on the Email node).',
    };
  }

  save(input: Partial<PlatformEmailConfig> & { mode: EmailMailerMode }): {
    saved: boolean;
    mode: EmailMailerMode;
    fromEmail: string | null;
  } {
    const existing = this.read().config;
    const merged: PlatformEmailConfig = {
      mode: input.mode,
      sendgridApiKey:
        input.sendgridApiKey?.trim() ||
        existing?.sendgridApiKey ||
        undefined,
      smtpHost: input.smtpHost?.trim() || existing?.smtpHost || undefined,
      smtpPort:
        input.smtpPort != null
          ? Number(input.smtpPort)
          : existing?.smtpPort || 587,
      smtpUser: input.smtpUser?.trim() || existing?.smtpUser || undefined,
      smtpPass:
        input.smtpPass?.trim() || existing?.smtpPass || undefined,
      fromEmail: input.fromEmail?.trim() || existing?.fromEmail || undefined,
      fromName: input.fromName?.trim() || existing?.fromName || 'Cluster Valley',
      updatedAt: new Date().toISOString(),
    };

    const normalized = this.normalize(merged);
    if (!this.configLooksReady(normalized)) {
      throw new Error(
        normalized.mode === 'sendgrid'
          ? 'SendGrid needs API key + From email'
          : 'SMTP needs host, user, password, and From email',
      );
    }

    this.write({ config: normalized });
    this.logger.log(
      `Saved platform email (${normalized.mode}) from=${normalized.fromEmail} → ${this.filePath}`,
    );
    return {
      saved: true,
      mode: normalized.mode,
      fromEmail: normalized.fromEmail ?? null,
    };
  }

  clear(): void {
    this.write({ config: null });
    this.logger.log('Cleared platform email credentials');
  }

  getFilePath(): string {
    return this.filePath;
  }

  private configLooksReady(c: PlatformEmailConfig): boolean {
    if (!c.fromEmail?.includes('@')) return false;
    if (c.mode === 'sendgrid') return !!c.sendgridApiKey?.trim();
    return !!(c.smtpHost?.trim() && c.smtpUser?.trim() && c.smtpPass?.trim());
  }

  private fromEnv(): PlatformEmailConfig | null {
    const sendgrid = (
      process.env.SENDGRID_API_KEY ||
      ''
    ).trim();
    const from =
      (
        process.env.EMAIL_FROM ||
        process.env.SENDGRID_FROM ||
        process.env.SMTP_USER ||
        ''
      ).trim() || undefined;
    const fromName = (process.env.EMAIL_FROM_NAME || 'Cluster Valley').trim();

    if (sendgrid) {
      return this.normalize({
        mode: 'sendgrid',
        sendgridApiKey: sendgrid,
        fromEmail: from,
        fromName,
      });
    }

    const host = (process.env.SMTP_HOST || '').trim();
    const user = (process.env.SMTP_USER || '').trim();
    const pass = (process.env.SMTP_PASS || '').trim();
    const port = Number(process.env.SMTP_PORT || '587');
    if (host && user && pass) {
      return this.normalize({
        mode: 'smtp',
        smtpHost: host,
        smtpPort: port,
        smtpUser: user,
        smtpPass: pass,
        fromEmail: from || user,
        fromName,
      });
    }

    return null;
  }

  private normalize(c: PlatformEmailConfig): PlatformEmailConfig {
    return {
      mode: c.mode === 'smtp' ? 'smtp' : 'sendgrid',
      sendgridApiKey: c.sendgridApiKey?.trim() || undefined,
      smtpHost: c.smtpHost?.trim() || undefined,
      smtpPort: Number(c.smtpPort || 587) || 587,
      smtpUser: c.smtpUser?.trim() || undefined,
      smtpPass: c.smtpPass?.trim() || undefined,
      fromEmail: c.fromEmail?.trim() || undefined,
      fromName: (c.fromName || 'Cluster Valley').trim(),
      updatedAt: c.updatedAt,
    };
  }

  private read(): StoreFile {
    try {
      if (!existsSync(this.filePath)) return { config: null };
      return JSON.parse(readFileSync(this.filePath, 'utf-8')) as StoreFile;
    } catch (err) {
      this.logger.warn(`Could not read email credentials: ${String(err)}`);
      return { config: null };
    }
  }

  private write(data: StoreFile): void {
    const dir = join(this.filePath, '..');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(this.filePath, JSON.stringify(data, null, 2), 'utf-8');
  }
}
