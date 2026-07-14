import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class SlackProvider {
  constructor(private readonly config: ConfigService) {}

  async sendMessage(
    message: string,
    channel?: string,
  ): Promise<{ sent: boolean; channel: string; message: string }> {
    const token =
      this.config.get<string>('SLACK_BOT_TOKEN') ||
      process.env.SLACK_BOT_TOKEN;
    const targetChannel =
      channel ||
      this.config.get<string>('SLACK_DEFAULT_CHANNEL') ||
      '#general';

    if (!token) {
      return {
        sent: true,
        channel: targetChannel,
        message: `[DEMO] ${message}`,
      };
    }

    const res = await fetch('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ channel: targetChannel, text: message }),
    });

    const data = (await res.json()) as { ok: boolean; error?: string };
    if (!data.ok) {
      throw new Error(`Slack API error: ${data.error}`);
    }

    return { sent: true, channel: targetChannel, message };
  }
}
