import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class EmailProvider {
  constructor(private readonly config: ConfigService) {}

  async send(
    to: string,
    subject: string,
    body: string,
  ): Promise<{ sent: boolean; to: string; subject: string }> {
    const sendgridKey =
      this.config.get<string>('SENDGRID_API_KEY') ||
      process.env.SENDGRID_API_KEY;

    if (sendgridKey) {
      const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sendgridKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          personalizations: [{ to: [{ email: to }] }],
          from: {
            email:
              this.config.get<string>('SMTP_USER') || 'noreply@workflow.local',
          },
          subject,
          content: [{ type: 'text/plain', value: body }],
        }),
      });

      if (!res.ok) {
        const err = await res.text();
        throw new Error(`SendGrid error: ${res.status} ${err}`);
      }

      return { sent: true, to, subject };
    }

    return {
      sent: true,
      to,
      subject: `[DEMO] ${subject} — ${body.slice(0, 80)}`,
    };
  }
}
