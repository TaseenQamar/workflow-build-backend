import { Injectable, Logger } from '@nestjs/common';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';

export interface GoogleServiceAccount {
  type?: string;
  project_id?: string;
  private_key_id?: string;
  private_key: string;
  client_email: string;
  client_id?: string;
  auth_uri?: string;
  token_uri?: string;
}

interface StoreFile {
  serviceAccount: GoogleServiceAccount | null;
  updatedAt?: string;
}

/**
 * n8n-style Google Sheets credentials (Service Account JSON).
 * Share your sheet with the service account email (Editor).
 */
@Injectable()
export class GoogleSheetsCredentialsStore {
  private readonly logger = new Logger(GoogleSheetsCredentialsStore.name);
  /** Always project-root/data — not relative to dist folder. */
  private readonly filePath = join(
    process.cwd(),
    'data',
    'google-sheets-credentials.json',
  );

  /** Where the active credential comes from (env overrides file). */
  getSource(): 'env' | 'file' | 'none' {
    const fromEnv =
      process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim() ||
      process.env.GOOGLE_SHEETS_CREDENTIALS_JSON?.trim();
    if (fromEnv) {
      try {
        JSON.parse(fromEnv);
        return 'env';
      } catch {
        /* fall through */
      }
    }
    return this.read().serviceAccount ? 'file' : 'none';
  }

  get(): GoogleServiceAccount | null {
    // Env wins (Deploy / .env)
    const fromEnv =
      process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim() ||
      process.env.GOOGLE_SHEETS_CREDENTIALS_JSON?.trim();
    if (fromEnv) {
      try {
        return this.normalize(JSON.parse(fromEnv) as GoogleServiceAccount);
      } catch (err) {
        this.logger.warn(
          `Invalid GOOGLE_SERVICE_ACCOUNT_JSON env: ${String(err)}`,
        );
      }
    }

    const file = this.read();
    return file.serviceAccount ? this.normalize(file.serviceAccount) : null;
  }

  getClientEmail(): string | null {
    return this.get()?.client_email ?? null;
  }

  isConfigured(): boolean {
    const sa = this.get();
    return !!(sa?.client_email && sa?.private_key);
  }

  getFilePath(): string {
    return this.filePath;
  }

  saveJson(raw: string): { saved: boolean; clientEmail: string; path: string } {
    let parsed: GoogleServiceAccount;
    try {
      parsed = JSON.parse(raw) as GoogleServiceAccount;
    } catch {
      throw new Error(
        'Invalid JSON — paste the full Google service account key file (starts with { steals type / client_email / private_key })',
      );
    }
    if (!parsed.client_email || !parsed.private_key) {
      throw new Error('JSON must include client_email and private_key');
    }
    parsed = this.normalize(parsed);
    this.write({
      serviceAccount: parsed,
      updatedAt: new Date().toISOString(),
    });
    this.logger.log(
      `Saved Google Sheets SA: ${parsed.client_email} → ${this.filePath}`,
    );
    return {
      saved: true,
      clientEmail: parsed.client_email,
      path: this.filePath,
    };
  }

  clear(): void {
    this.write({ serviceAccount: null, updatedAt: new Date().toISOString() });
    this.logger.log(`Cleared Google Sheets credentials file → ${this.filePath}`);
  }

  private normalize(sa: GoogleServiceAccount): GoogleServiceAccount {
    return {
      ...sa,
      private_key: String(sa.private_key || '').replace(/\\n/g, '\n'),
      client_email: String(sa.client_email || '').trim(),
    };
  }

  private read(): StoreFile {
    try {
      if (!existsSync(this.filePath)) return { serviceAccount: null };
      return JSON.parse(readFileSync(this.filePath, 'utf-8')) as StoreFile;
    } catch {
      return { serviceAccount: null };
    }
  }

  private write(data: StoreFile): void {
    const dir = join(this.filePath, '..');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(this.filePath, JSON.stringify(data, null, 2), 'utf-8');
  }
}
