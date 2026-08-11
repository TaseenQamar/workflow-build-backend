import { Module } from '@nestjs/common';
import { IntegrationController } from './integration.controller';
import { IntegrationService } from './integration.service';
import { LocalKeysStore } from './local-keys.store';
import { AiPreferencesStore } from './ai-preferences.store';
import { LlmEndpointsStore } from './llm-endpoints.store';
import { GoogleSheetsCredentialsStore } from './google-sheets-credentials.store';
import { EmailCredentialsStore } from './email-credentials.store';
import { SlackCredentialsStore } from './slack-credentials.store';
import { PollinationsCredentialsStore } from './pollinations-credentials.store';
import { VideoToolsStore } from './video-tools.store';
import { SheetPostCursorStore } from './sheet-post-cursor.store';
import { SheetPostMarkService } from './sheet-post-mark.service';
import { OpenAiProvider } from './providers/openai.provider';
import { GeminiProvider } from './providers/gemini.provider';
import { SlackProvider } from './providers/slack.provider';
import { EmailProvider } from './providers/email.provider';
import { GoogleSheetsService } from './providers/google-sheets.service';
import { VideoGenerationService } from './providers/video-generation.service';

@Module({
  controllers: [IntegrationController],
  providers: [
    IntegrationService,
    LocalKeysStore,
    AiPreferencesStore,
    LlmEndpointsStore,
    GoogleSheetsCredentialsStore,
    EmailCredentialsStore,
    SlackCredentialsStore,
    PollinationsCredentialsStore,
    VideoToolsStore,
    SheetPostCursorStore,
    SheetPostMarkService,
    OpenAiProvider,
    GeminiProvider,
    SlackProvider,
    EmailProvider,
    GoogleSheetsService,
    VideoGenerationService,
  ],
  exports: [
    IntegrationService,
    OpenAiProvider,
    GeminiProvider,
    SlackProvider,
    EmailProvider,
    GoogleSheetsService,
    GoogleSheetsCredentialsStore,
    EmailCredentialsStore,
    SlackCredentialsStore,
    PollinationsCredentialsStore,
    VideoToolsStore,
    VideoGenerationService,
    SheetPostCursorStore,
    SheetPostMarkService,
  ],
})
export class IntegrationModule {}
