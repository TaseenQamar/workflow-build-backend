import { Body, Controller, Delete, Get, Param, Post, Put } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IntegrationType } from '@prisma/client';
import { IntegrationService } from './integration.service';
import { ChatMemoryService } from '../memory/chat-memory.service';
import { GoogleSheetsCredentialsStore } from './google-sheets-credentials.store';
import { EmailCredentialsStore } from './email-credentials.store';
import { SlackCredentialsStore } from './slack-credentials.store';
import { VideoToolsStore } from './video-tools.store';
import { GoogleSheetsService } from './providers/google-sheets.service';
import { EmailProvider } from './providers/email.provider';
import { SlackProvider } from './providers/slack.provider';
import { SaveApiKeyDto } from './dto/save-api-key.dto';
import { SetAiProviderDto } from './dto/set-ai-provider.dto';
import { SaveLlmEndpointDto } from './dto/save-llm-endpoint.dto';
import { SaveEmailCredentialsDto } from './dto/save-email-credentials.dto';
import { SaveSlackCredentialsDto } from './dto/save-slack-credentials.dto';
import { SavePollinationsCredentialsDto } from './dto/save-pollinations-credentials.dto';
import {
  SaveVideoToolDto,
  SetVideoToolDto,
} from './dto/save-video-tool.dto';
import {
  VIDEO_TOOL_PRESETS,
  getVideoToolPreset,
  isVideoToolName,
} from './video-provider.catalog';

@ApiTags('integrations')
@Controller('api/integrations')
export class IntegrationController {
  constructor(
    private readonly integrationService: IntegrationService,
    private readonly chatMemory: ChatMemoryService,
    private readonly googleCreds: GoogleSheetsCredentialsStore,
    private readonly googleSheets: GoogleSheetsService,
    private readonly emailCreds: EmailCredentialsStore,
    private readonly emailProvider: EmailProvider,
    private readonly slackCreds: SlackCredentialsStore,
    private readonly slackProvider: SlackProvider,
    private readonly videoTools: VideoToolsStore,
  ) {}

  @Get('status/ai')
  @ApiOperation({
    summary:
      'AI provider status (OpenAI, Gemini, Groq, OpenRouter, Ollama, Custom)',
  })
  getAiStatus() {
    return this.integrationService.getAiStatus();
  }

  @Post('keys')
  @ApiOperation({ summary: 'Save API key for a legacy provider (OPENAI/GEMINI)' })
  saveApiKey(@Body() body: SaveApiKeyDto) {
    return this.integrationService.upsertApiKey(body.type, body.apiKey);
  }

  @Post('llm-endpoint')
  @ApiOperation({
    summary:
      'Save LLM endpoint config (apiKey / baseUrl / model) for any provider',
  })
  saveLlmEndpoint(@Body() body: SaveLlmEndpointDto) {
    return this.integrationService.upsertLlmEndpoint(body);
  }

  @Post('ai-provider')
  @ApiOperation({
    summary:
      'Set default AI provider (openai | gemini | groq | openrouter | ollama | custom)',
  })
  setAiProvider(@Body() body: SetAiProviderDto) {
    return this.integrationService.setDefaultAiProvider(body.provider);
  }

  @Post('chat-memory/clear')
  @ApiOperation({ summary: 'Clear Window Buffer Memory for a session key' })
  async clearChatMemory(
    @Body() body: { sessionKey?: string; sessionId?: string },
  ) {
    const key = (body.sessionKey || body.sessionId || '').trim();
    if (!key) return { cleared: false, message: 'sessionKey required' };
    await this.chatMemory.clear(key);
    return { cleared: true, sessionKey: key, storage: 'postgresql' };
  }

  @Get('status/google-sheets')
  @ApiOperation({ summary: 'Google Sheets credential status' })
  getGoogleSheetsStatus() {
    const configured = this.googleSheets.isConfigured();
    const clientEmail = this.googleSheets.getClientEmail();
    const source = this.googleCreds.getSource();
    return {
      configured,
      clientEmail,
      source,
      path: this.googleCreds.getFilePath(),
      message: configured
        ? `Connected as ${clientEmail} — share your sheet with this email (Editor)`
        : 'Not configured — open a Google Sheets node in the workflow editor → paste Service Account JSON → Save',
    };
  }

  @Post('google-sheets/credentials')
  @ApiOperation({ summary: 'Save Google Service Account JSON for Sheets API' })
  saveGoogleSheetsCredentials(@Body() body: { json?: string }) {
    const raw = (body.json ?? '').trim();
    if (!raw) return { saved: false, message: 'json required' };
    try {
      const result = this.googleCreds.saveJson(raw);
      return {
        ...result,
        message: `Saved. Share your Google Sheet with ${result.clientEmail} as Editor.`,
      };
    } catch (err) {
      return {
        saved: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  @Delete('google-sheets/credentials')
  @ApiOperation({
    summary: 'Remove saved Google Sheets Service Account JSON so a new one can be set',
  })
  clearGoogleSheetsCredentials() {
    const sourceBefore = this.googleCreds.getSource();
    this.googleCreds.clear();
    const stillConfigured = this.googleSheets.isConfigured();
    const source = this.googleCreds.getSource();
    return {
      cleared: !stillConfigured,
      stillConfigured,
      source,
      sourceBefore,
      message: stillConfigured
        ? 'File cleared, but credentials still come from .env (GOOGLE_SERVICE_ACCOUNT_JSON). Remove that env var and restart the backend to fully disconnect.'
        : 'Google Sheets credential removed. Paste a new Service Account JSON to connect.',
    };
  }

  @Post('google-sheets/list-sheets')
  @ApiOperation({ summary: 'List tabs for a document ID/URL' })
  async listSheetsInDocument(@Body() body: { spreadsheetId?: string }) {
    if (!this.googleSheets.isConfigured()) {
      return {
        ok: false,
        sheets: [],
        message:
          'Credentials not configured — paste Service Account JSON and Save first',
      };
    }
    const id = this.googleSheets.extractSpreadsheetId(
      (body.spreadsheetId ?? '').trim(),
    );
    if (!id) {
      return { ok: false, sheets: [], message: 'spreadsheetId required' };
    }
    try {
      const sheets = await this.googleSheets.listSheets(id);
      return {
        ok: true,
        spreadsheetId: id,
        sheets,
        clientEmail: this.googleSheets.getClientEmail(),
      };
    } catch (err) {
      return {
        ok: false,
        sheets: [],
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  @Post('google-sheets/headers')
  @ApiOperation({ summary: 'Get column headers (row 1) for a sheet tab' })
  async getSheetHeaders(
    @Body() body: { spreadsheetId?: string; sheetName?: string },
  ) {
    if (!this.googleSheets.isConfigured()) {
      return {
        ok: false,
        headers: [],
        message: 'Credentials not configured',
      };
    }
    const id = this.googleSheets.extractSpreadsheetId(
      (body.spreadsheetId ?? '').trim(),
    );
    const sheetName = (body.sheetName ?? '').trim();
    if (!id || !sheetName) {
      return {
        ok: false,
        headers: [],
        message: 'spreadsheetId and sheetName required',
      };
    }
    try {
      const headers = await this.googleSheets.getHeaders(id, sheetName);
      return { ok: true, spreadsheetId: id, sheetName, headers };
    } catch (err) {
      return {
        ok: false,
        headers: [],
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  @Get('status/email')
  @ApiOperation({
    summary:
      'Platform outbound email status (shared mailer — workflow users only set To)',
  })
  getEmailStatus() {
    return {
      ...this.emailCreds.getStatus(),
      path: this.emailCreds.getFilePath(),
    };
  }

  @Post('email/credentials')
  @ApiOperation({
    summary:
      'Save platform mailer (SendGrid or SMTP). One config for all workflows.',
  })
  saveEmailCredentials(@Body() body: SaveEmailCredentialsDto) {
    try {
      const result = this.emailCreds.save({
        mode: body.mode === 'smtp' ? 'smtp' : 'sendgrid',
        sendgridApiKey: body.sendgridApiKey,
        smtpHost: body.smtpHost,
        smtpPort: body.smtpPort,
        smtpUser: body.smtpUser,
        smtpPass: body.smtpPass,
        fromEmail: body.fromEmail,
        fromName: body.fromName,
      });
      return {
        ...result,
        message: `Saved. From ${result.fromEmail} — any workflow Email node can send to any To address (no user Gmail password).`,
      };
    } catch (err) {
      return {
        saved: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  @Post('email/test')
  @ApiOperation({ summary: 'Send a test email via the platform mailer' })
  async testEmail(@Body() body: { to?: string }) {
    const to = (body.to ?? '').trim();
    if (!to.includes('@')) {
      return { ok: false, message: 'to (email) required' };
    }
    if (!this.emailProvider.isConfigured()) {
      return {
        ok: false,
        message:
          'Platform mailer not configured — Settings → Outbound Email first',
      };
    }
    try {
      const result = await this.emailProvider.send(
        to,
        'Cluster Valley — test email ✓',
        `Platform outbound email is working.\n\n` +
          `To: ${to}\n` +
          `Time: ${new Date().toISOString()}\n\n` +
          `If you see this in Gmail, check Inbox and Spam/Promotions.\n` +
          `Workflow Email nodes only need a To address.`,
      );
      return {
        ok: result.sent === true,
        ...result,
        message: result.sent
          ? `Test sent to ${to}`
          : result.hint || 'Not sent',
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  @Get('status/slack')
  @ApiOperation({ summary: 'Platform Slack bot status' })
  getSlackStatus() {
    return {
      ...this.slackCreds.getStatus(),
      path: this.slackCreds.getFilePath(),
    };
  }

  @Get('status/pollinations')
  @ApiOperation({ summary: 'Pollinations AI video key status (legacy alias)' })
  getPollinationsStatus() {
    const status = this.videoTools.getStatus('pollinations');
    const preset = getVideoToolPreset('pollinations');
    return {
      ...status,
      path: this.videoTools.getFilePath(),
      loginUrl: preset.loginUrl,
      keysUrl: preset.keysUrl,
      defaultProvider: this.videoTools.getDefaultProvider(),
    };
  }

  @Get('status/video-tools')
  @ApiOperation({ summary: 'Video generation tools status + presets' })
  getVideoToolsStatus() {
    const active = this.videoTools.getDefaultProvider();
    const status = this.videoTools.getStatus(active);
    return {
      ...status,
      defaultProvider: active,
      path: this.videoTools.getFilePath(),
      presets: VIDEO_TOOL_PRESETS.map((p) => ({
        ...p,
        configured: this.videoTools.isConfigured(p.id),
        model: this.videoTools.getModel(p.id),
        maskedKey:
          p.needsKey && this.videoTools.getApiKey(p.id)
            ? this.videoTools.getStatus(p.id).maskedKey
            : undefined,
      })),
    };
  }

  @Post('video-tools/provider')
  @ApiOperation({ summary: 'Set active video generation tool (+ optional model)' })
  setVideoToolProvider(@Body() body: SetVideoToolDto) {
    if (!isVideoToolName(body.provider)) {
      return { saved: false, message: `Unknown tool: ${body.provider}` };
    }
    try {
      this.videoTools.setDefaultProvider(body.provider);
      if (body.model?.trim()) {
        this.videoTools.setModel(body.provider, body.model.trim());
      }
      return {
        ...this.videoTools.getStatus(body.provider),
        saved: true,
        defaultProvider: body.provider,
        model: this.videoTools.getModel(body.provider),
        message: `Active video tool → ${getVideoToolPreset(body.provider).label}`,
      };
    } catch (err) {
      return {
        saved: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  @Post('video-tools/credentials')
  @ApiOperation({ summary: 'Save API key / model for a video tool' })
  saveVideoToolCredentials(@Body() body: SaveVideoToolDto) {
    if (!isVideoToolName(body.provider)) {
      return { saved: false, message: `Unknown tool: ${body.provider}` };
    }
    try {
      if (body.provider !== 'local' && body.apiKey?.trim()) {
        this.videoTools.saveKey(body.provider, body.apiKey.trim());
      }
      if (body.model?.trim()) {
        this.videoTools.setModel(body.provider, body.model.trim());
      }
      const setActive =
        body.setActive === true ||
        body.setActive === 'true' ||
        body.setActive === undefined;
      if (setActive) {
        this.videoTools.setDefaultProvider(body.provider);
      }
      const status = this.videoTools.getStatus(body.provider);
      return {
        ...status,
        saved: true,
        message: `${getVideoToolPreset(body.provider).label} saved${
          setActive ? ' and set active' : ''
        }`,
        defaultProvider: this.videoTools.getDefaultProvider(),
      };
    } catch (err) {
      return {
        saved: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  @Post('video-tools/test')
  @ApiOperation({ summary: 'Test the active (or given) video tool credentials' })
  async testVideoTool(@Body() body: { provider?: string }) {
    const provider = isVideoToolName(body?.provider)
      ? body.provider
      : this.videoTools.getDefaultProvider();
    if (provider === 'local') {
      return { ok: true, message: 'Local FFmpeg reel — no cloud key needed.' };
    }
    const key = this.videoTools.getApiKey(provider);
    if (!key) {
      return {
        ok: false,
        message: `No key for ${provider} — login and Save first.`,
      };
    }
    try {
      if (provider === 'pollinations') {
        const res = await fetch('https://gen.pollinations.ai/image/models', {
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${key}`,
          },
          signal: AbortSignal.timeout(20_000),
        });
        if (res.status === 401 || res.status === 403) {
          return { ok: false, message: 'Pollinations key rejected — paste a new key.' };
        }
        if (!res.ok) {
          return { ok: false, message: `Pollinations HTTP ${res.status}` };
        }
        // Probe cheapest motion model — key can be valid while pollen balance is 0
        const probePrompt = encodeURIComponent('a bird flying over water');
        const probe = await fetch(
          `https://gen.pollinations.ai/video/${probePrompt}?model=wan-fast&duration=4&aspectRatio=9%3A16&nologo=true`,
          {
            headers: {
              Accept: 'video/mp4,*/*',
              Authorization: `Bearer ${key}`,
            },
            signal: AbortSignal.timeout(45_000),
          },
        );
        if (probe.status === 402) {
          const body = await probe.text().catch(() => '');
          return {
            ok: false,
            message:
              'Key OK, but Pollinations pollen balance is 0. Earn free pollen via Quests at https://enter.pollinations.ai or buy ~$1. Then set model wan-fast (cheapest real motion ~0.05 pollen).',
            detail: body.slice(0, 160),
          };
        }
        if (probe.ok) {
          return {
            ok: true,
            message:
              'Pollinations OK — motion video ready (wan-fast). Keep some pollen balance.',
          };
        }
        return {
          ok: true,
          message: `Pollinations key works (video probe HTTP ${probe.status}). If posts fail, check pollen balance / Quests.`,
        };
      }
      if (provider === 'replicate') {
        const res = await fetch('https://api.replicate.com/v1/account', {
          headers: { Authorization: `Bearer ${key}` },
          signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) {
          return { ok: false, message: `Replicate HTTP ${res.status} — check token.` };
        }
        return { ok: true, message: 'Replicate token works.' };
      }
      if (provider === 'fal') {
        const res = await fetch('https://fal.ai/api/models?limit=1', {
          headers: { Authorization: `Key ${key}` },
          signal: AbortSignal.timeout(20_000),
        });
        // Some fal endpoints vary; 401 is definitive fail
        if (res.status === 401 || res.status === 403) {
          return { ok: false, message: 'fal.ai key rejected — paste a new key.' };
        }
        return {
          ok: true,
          message: `fal.ai key accepted (HTTP ${res.status}).`,
        };
      }
      return { ok: false, message: `No test for ${provider}` };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  @Post('pollinations/credentials')
  @ApiOperation({ summary: 'Save Pollinations API key (legacy)' })
  savePollinationsCredentials(@Body() body: SavePollinationsCredentialsDto) {
    try {
      const result = this.videoTools.saveKey('pollinations', body.apiKey);
      this.videoTools.setDefaultProvider('pollinations');
      const status = this.videoTools.getStatus('pollinations');
      return {
        saved: result.saved,
        message:
          'Saved. Active video tool set to Pollinations for TikTok / YouTube.',
        configured: status.configured,
        source: status.source,
        maskedKey: status.maskedKey,
      };
    } catch (err) {
      return {
        saved: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  @Post('pollinations/test')
  @ApiOperation({ summary: 'Verify Pollinations API key (legacy)' })
  async testPollinations() {
    return this.testVideoTool({ provider: 'pollinations' });
  }

  @Post('slack/credentials')
  @ApiOperation({ summary: 'Save platform Slack Bot Token + default channel' })
  saveSlackCredentials(@Body() body: SaveSlackCredentialsDto) {
    try {
      const result = this.slackCreds.save({
        botToken: body.botToken,
        defaultChannel: body.defaultChannel,
      });
      return {
        ...result,
        message: `Saved. Default channel ${result.defaultChannel} — invite the bot to that channel, then Send test.`,
      };
    } catch (err) {
      return {
        saved: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  @Post('slack/test')
  @ApiOperation({ summary: 'Post a test message to Slack' })
  async testSlack(@Body() body: { channel?: string; message?: string }) {
    if (!this.slackProvider.isConfigured()) {
      return {
        ok: false,
        message: 'Slack not configured — Settings → Slack first',
      };
    }
    try {
      const result = await this.slackProvider.sendMessage(
        (body.message ?? '').trim() ||
          `Cluster Valley — Slack test ✓ (${new Date().toISOString()})`,
        (body.channel ?? '').trim() || undefined,
      );
      return {
        ok: result.sent === true && !result.demoMode,
        ...result,
        message: result.sent
          ? `Posted to ${result.channel}`
          : result.hint || 'Not sent',
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  @Get('slack/channels')
  @ApiOperation({ summary: 'List Slack channels for the bot (channel picker)' })
  async listSlackChannels() {
    return this.slackProvider.listChannels();
  }

  @Get()
  @ApiOperation({ summary: 'List integrations' })
  findAll() {
    return this.integrationService.findAll();
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.integrationService.findOne(id);
  }

  @Post()
  create(
    @Body()
    body: { name: string; type: IntegrationType; config: Record<string, unknown> },
  ) {
    return this.integrationService.create(body);
  }

  @Put(':id')
  update(
    @Param('id') id: string,
    @Body() body: { name?: string; config?: Record<string, unknown>; active?: boolean },
  ) {
    return this.integrationService.update(id, body);
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.integrationService.remove(id);
  }
}
