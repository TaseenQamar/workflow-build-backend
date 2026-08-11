import { Injectable, Logger } from '@nestjs/common';
import { SlackCredentialsStore } from '../slack-credentials.store';

export type SlackSendResult = {
  sent: boolean;
  channel: string;
  message: string;
  demoMode?: boolean;
  provider?: 'slack' | 'demo';
  error?: string;
  hint?: string;
  ts?: string;
  fileId?: string;
  imagePosted?: boolean;
};

/**
 * Platform Slack bot.
 * Workflow Slack nodes supply channel + message text (+ optional image).
 */
@Injectable()
export class SlackProvider {
  private readonly logger = new Logger(SlackProvider.name);

  constructor(private readonly creds: SlackCredentialsStore) {}

  isConfigured(): boolean {
    return this.creds.isConfigured();
  }

  async sendMessage(
    message: string,
    channel?: string,
  ): Promise<SlackSendResult> {
    const cfg = this.creds.get();
    const token = cfg?.botToken?.trim() || '';
    const target = this.normalizeChannel(
      (channel || '').trim() ||
        cfg?.defaultChannel?.trim() ||
        '#general',
    );

    if (!token) {
      this.logger.warn(
        'Slack DEMO — configure Settings → Slack (Bot Token xoxb-…)',
      );
      return {
        sent: false,
        demoMode: true,
        provider: 'demo',
        channel: target,
        message,
        hint:
          'Slack not delivered (demo). Settings → Slack → paste Bot User OAuth Token (xoxb-…), invite the bot to the channel, then Send test.',
      };
    }

    const data = await this.slackApi<{
      ok?: boolean;
      error?: string;
      ts?: string;
      channel?: string;
    }>(token, 'chat.postMessage', { channel: target, text: message });

    if (!data.ok) {
      throw new Error(
        this.formatSlackError(data.error || 'chat.postMessage failed', target),
      );
    }

    this.logger.log(`Slack message sent to ${target}`);
    return {
      sent: true,
      channel: data.channel || target,
      message,
      provider: 'slack',
      demoMode: false,
      ts: data.ts,
    };
  }

  /**
   * Post an image that is already on a public HTTPS URL (Block Kit).
   * Only needs chat:write — useful for Pollinations free images.
   */
  async sendImageUrl(opts: {
    imageUrl: string;
    channel?: string;
    caption?: string;
    altText?: string;
  }): Promise<SlackSendResult> {
    const cfg = this.creds.get();
    const token = cfg?.botToken?.trim() || '';
    const target = this.normalizeChannel(
      (opts.channel || '').trim() ||
        cfg?.defaultChannel?.trim() ||
        '#general',
    );
    const caption = (opts.caption || 'Image from Cluster Valley').trim();

    if (!token) {
      return {
        sent: false,
        demoMode: true,
        provider: 'demo',
        channel: target,
        message: caption,
        imagePosted: false,
        hint: 'Slack not configured — paste Bot Token in Settings → Slack.',
      };
    }

    const data = await this.slackApi<{
      ok?: boolean;
      error?: string;
      ts?: string;
      channel?: string;
    }>(token, 'chat.postMessage', {
      channel: target,
      text: caption,
      blocks: [
        {
          type: 'section',
          text: { type: 'mrkdwn', text: caption.slice(0, 2900) },
        },
        {
          type: 'image',
          image_url: opts.imageUrl,
          alt_text: (opts.altText || caption || 'generated image').slice(0, 200),
        },
      ],
    });

    if (!data.ok) {
      throw new Error(
        this.formatSlackError(data.error || 'image block post failed', target),
      );
    }

    this.logger.log(`Slack image URL posted to ${target}`);
    return {
      sent: true,
      channel: data.channel || target,
      message: caption,
      provider: 'slack',
      demoMode: false,
      ts: data.ts,
      imagePosted: true,
    };
  }

  /**
   * Upload an image buffer to Slack (files.upload v2).
   * Requires bot scopes: files:write + chat:write.
   * getUploadURLExternal MUST use form-urlencoded (JSON → invalid_arguments).
   */
  async uploadFile(opts: {
    buffer: Buffer;
    filename: string;
    channel?: string;
    title?: string;
    initialComment?: string;
  }): Promise<SlackSendResult> {
    const cfg = this.creds.get();
    const token = cfg?.botToken?.trim() || '';
    const target = this.normalizeChannel(
      (opts.channel || '').trim() ||
        cfg?.defaultChannel?.trim() ||
        '#general',
    );
    const caption = (opts.initialComment || opts.title || 'Image').trim();

    if (!token) {
      return {
        sent: false,
        demoMode: true,
        provider: 'demo',
        channel: target,
        message: caption,
        imagePosted: false,
        hint:
          'Slack image not delivered (demo). Configure Settings → Slack Bot Token with files:write scope.',
      };
    }

    if (!opts.buffer?.length) {
      throw new Error('Slack upload: empty image buffer');
    }

    // Resolve real channel ID (C…/G…/D…) — required by completeUploadExternal
    const probe = await this.sendMessage(
      caption || '📷 Image from Cluster Valley',
      target,
    );
    if (probe.demoMode) return { ...probe, imagePosted: false };
    const channelId = String(probe.channel || '').trim();
    if (!/^[CGDZ][A-Z0-9]{8,}$/i.test(channelId)) {
      throw new Error(
        `Slack upload needs a channel ID (C…), got "${channelId}". Invite the bot to ${target} and try again.`,
      );
    }

    const filename = opts.filename || 'image.png';
    const length = opts.buffer.length;

    // Slack requires application/x-www-form-urlencoded here (not JSON)
    const urlData = await this.slackApiForm<{
      ok?: boolean;
      error?: string;
      upload_url?: string;
      file_id?: string;
      response_metadata?: { messages?: string[] };
    }>(token, 'files.getUploadURLExternal', {
      filename,
      length: String(length),
    });

    if (!urlData.ok || !urlData.upload_url || !urlData.file_id) {
      const detail = urlData.response_metadata?.messages?.join(' ') || '';
      throw new Error(
        this.formatSlackError(
          urlData.error || 'getUploadURLExternal failed',
          target,
        ) + (detail ? ` (${detail})` : '') +
          (urlData.error === 'missing_scope'
            ? ' Add Bot Token Scope files:write, reinstall the app, paste a fresh xoxb- token.'
            : ''),
      );
    }

    // Upload bytes as multipart file field (Slack-recommended)
    const form = new FormData();
    form.append(
      'file',
      new Blob([new Uint8Array(opts.buffer)]),
      filename,
    );
    const put = await fetch(urlData.upload_url, {
      method: 'POST',
      body: form,
    });
    if (!put.ok) {
      // Fallback: raw body
      const raw = await fetch(urlData.upload_url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(opts.buffer),
      });
      if (!raw.ok) {
        const t = await raw.text().catch(() => '');
        throw new Error(`Slack file upload failed: HTTP ${raw.status} ${t}`);
      }
    }

    const filesJson = JSON.stringify([
      { id: urlData.file_id, title: opts.title || filename },
    ]);
    const completeData = await this.slackApiForm<{
      ok?: boolean;
      error?: string;
      response_metadata?: { messages?: string[] };
    }>(token, 'files.completeUploadExternal', {
      files: filesJson,
      channel_id: channelId,
    });

    if (!completeData.ok) {
      const detail = completeData.response_metadata?.messages?.join(' ') || '';
      throw new Error(
        this.formatSlackError(
          completeData.error || 'completeUploadExternal failed',
          target,
        ) + (detail ? ` (${detail})` : ''),
      );
    }

    this.logger.log(`Slack image uploaded to ${channelId}`);
      return {
        sent: true,
      channel: channelId,
      message: caption,
      provider: 'slack',
      demoMode: false,
      ts: probe.ts,
      fileId: urlData.file_id,
      imagePosted: true,
    };
  }

  /**
   * List channels the bot can see (needs channels:read / groups:read scopes).
   */
  async listChannels(): Promise<{
    ok: boolean;
    channels: { id: string; name: string; isPrivate: boolean }[];
    message?: string;
  }> {
    const cfg = this.creds.get();
    const token = cfg?.botToken?.trim() || '';
    if (!token) {
      return {
        ok: false,
        channels: [],
        message: 'Slack not configured — Settings → Slack first',
      };
    }

    const channels: { id: string; name: string; isPrivate: boolean }[] = [];
    let cursor = '';
    try {
      for (let page = 0; page < 5; page++) {
        const qs = new URLSearchParams({
          types: 'public_channel,private_channel',
          exclude_archived: 'true',
          limit: '200',
        });
        if (cursor) qs.set('cursor', cursor);
        const res = await fetch(
          `https://slack.com/api/conversations.list?${qs}`,
          {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}` },
          },
        );
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          channels?: Array<{
            id?: string;
            name?: string;
            is_private?: boolean;
            is_member?: boolean;
          }>;
          response_metadata?: { next_cursor?: string };
        };
        if (!data.ok) {
          return {
            ok: false,
            channels: [],
            message: this.formatSlackError(
              data.error || 'conversations.list failed',
              '#',
            ),
          };
        }
        for (const ch of data.channels ?? []) {
          if (!ch.id || !ch.name) continue;
          channels.push({
            id: ch.id,
            name: ch.name,
            isPrivate: !!ch.is_private,
          });
        }
        cursor = data.response_metadata?.next_cursor?.trim() || '';
        if (!cursor) break;
      }
      channels.sort((a, b) => a.name.localeCompare(b.name));
      return { ok: true, channels };
    } catch (err) {
      return {
        ok: false,
        channels: [],
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /** JSON body Slack Web API call */
  private async slackApi<T extends { ok?: boolean; error?: string }>(
    token: string,
    method: string,
    body: Record<string, unknown>,
  ): Promise<T> {
    const res = await fetch(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify(body),
    });
    return (await res.json().catch(() => ({}))) as T;
  }

  /** Form-urlencoded Slack Web API call (required by files.getUploadURLExternal) */
  private async slackApiForm<T extends { ok?: boolean; error?: string }>(
    token: string,
    method: string,
    fields: Record<string, string>,
  ): Promise<T> {
    const body = new URLSearchParams(fields);
    const res = await fetch(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
    });
    return (await res.json().catch(() => ({}))) as T;
  }

  private normalizeChannel(raw: string): string {
    let target = (raw || '').trim() || '#general';
    if (
      target &&
      !target.startsWith('#') &&
      !target.startsWith('C') &&
      !target.startsWith('G') &&
      !target.startsWith('D')
    ) {
      target = `#${target}`;
    }
    return target;
  }

  private formatSlackError(err: string, target: string): string {
    const hint =
      err === 'not_in_channel'
        ? `Invite the bot to ${target} in Slack (/invite @YourBot).`
        : err === 'channel_not_found'
          ? `Channel ${target} not found — use #name or channel ID.`
          : err === 'invalid_auth'
            ? 'Bot token invalid — paste a fresh xoxb- token from Slack OAuth.'
            : err === 'missing_scope'
              ? 'Missing bot scope — add chat:write, channels:read, and files:write; reinstall; paste new token.'
              : err === 'invalid_arguments'
                ? 'Slack rejected upload args — backend will retry with form encoding / image URL. Re-Save Slack token if this persists.'
                : undefined;
    return hint
      ? `Slack API error: ${err}. ${hint}`
      : `Slack API error: ${err}`;
  }
}
