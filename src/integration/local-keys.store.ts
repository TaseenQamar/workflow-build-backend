import { Injectable, Logger } from '@nestjs/common';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { IntegrationType } from '@prisma/client';

type KeyFile = Partial<Record<IntegrationType, string>>;

@Injectable()
export class LocalKeysStore {
  private readonly logger = new Logger(LocalKeysStore.name);
  /** Stable path regardless of how Nest was started (dev watch / dist). */
  private readonly filePath = join(__dirname, '..', '..', '..', 'data', 'integration-keys.json');

  get(type: IntegrationType): string | null {
    const data = this.read();
    return data[type]?.trim() || null;
  }

  set(type: IntegrationType, apiKey: string): void {
    const data = this.read();
    data[type] = apiKey.trim();
    this.write(data);
    this.logger.log(`Saved ${type} key to ${this.filePath}`);
  }

  getFilePath(): string {
    return this.filePath;
  }

  private read(): KeyFile {
    try {
      if (!existsSync(this.filePath)) return {};
      return JSON.parse(readFileSync(this.filePath, 'utf-8')) as KeyFile;
    } catch (err) {
      this.logger.warn(`Could not read keys file: ${String(err)}`);
      return {};
    }
  }

  private write(data: KeyFile): void {
    const dir = join(this.filePath, '..');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(this.filePath, JSON.stringify(data, null, 2), 'utf-8');
  }
}
