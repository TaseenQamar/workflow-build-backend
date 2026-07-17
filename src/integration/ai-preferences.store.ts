import { Injectable, Logger } from '@nestjs/common';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { AiProviderName, isAiProviderName } from './llm-provider.catalog';

export type { AiProviderName } from './llm-provider.catalog';

interface AiPreferences {
  defaultProvider: AiProviderName;
}

@Injectable()
export class AiPreferencesStore {
  private readonly logger = new Logger(AiPreferencesStore.name);
  private readonly filePath = join(
    __dirname,
    '..',
    '..',
    '..',
    'data',
    'ai-preferences.json',
  );

  getDefaultProvider(): AiProviderName {
    return this.read().defaultProvider;
  }

  setDefaultProvider(provider: AiProviderName): void {
    const prefs = this.read();
    prefs.defaultProvider = provider;
    this.write(prefs);
    this.logger.log(`Default AI provider set to ${provider}`);
  }

  private read(): AiPreferences {
    try {
      if (!existsSync(this.filePath)) return { defaultProvider: 'openai' };
      const raw = JSON.parse(
        readFileSync(this.filePath, 'utf-8'),
      ) as Partial<AiPreferences>;
      return {
        defaultProvider: isAiProviderName(raw.defaultProvider)
          ? raw.defaultProvider
          : 'openai',
      };
    } catch {
      return { defaultProvider: 'openai' };
    }
  }

  private write(data: AiPreferences): void {
    const dir = join(this.filePath, '..');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(this.filePath, JSON.stringify(data, null, 2), 'utf-8');
  }
}
