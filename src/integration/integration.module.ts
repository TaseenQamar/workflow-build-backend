import { Module } from '@nestjs/common';
import { IntegrationController } from './integration.controller';
import { IntegrationService } from './integration.service';
import { LocalKeysStore } from './local-keys.store';
import { AiPreferencesStore } from './ai-preferences.store';
import { OpenAiProvider } from './providers/openai.provider';
import { GeminiProvider } from './providers/gemini.provider';
import { SlackProvider } from './providers/slack.provider';
import { EmailProvider } from './providers/email.provider';

@Module({
  controllers: [IntegrationController],
  providers: [
    IntegrationService,
    LocalKeysStore,
    AiPreferencesStore,
    OpenAiProvider,
    GeminiProvider,
    SlackProvider,
    EmailProvider,
  ],
  exports: [
    IntegrationService,
    OpenAiProvider,
    GeminiProvider,
    SlackProvider,
    EmailProvider,
  ],
})
export class IntegrationModule {}
