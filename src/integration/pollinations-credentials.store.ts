import { Injectable, Logger } from '@nestjs/common';
import { VideoToolsStore } from './video-tools.store';

/**
 * Thin legacy wrapper — Settings / OpenAiProvider used PollinationsCredentialsStore.
 * New code should use VideoToolsStore directly.
 */
@Injectable()
export class PollinationsCredentialsStore {
  private readonly logger = new Logger(PollinationsCredentialsStore.name);

  constructor(private readonly videoTools: VideoToolsStore) {}

  getApiKey(): string {
    return this.videoTools.getApiKey('pollinations');
  }

  isConfigured(): boolean {
    return this.videoTools.isConfigured('pollinations');
  }

  getStatus() {
    return this.videoTools.getStatus('pollinations');
  }

  save(input: { apiKey: string }) {
    return this.videoTools.saveKey('pollinations', input.apiKey);
  }

  clear(): void {
    this.logger.warn('clear() ignored — use VideoToolsStore');
  }

  getFilePath(): string {
    return this.videoTools.getFilePath();
  }
}
