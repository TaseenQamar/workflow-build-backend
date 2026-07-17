import { Injectable, Logger } from '@nestjs/common';
import * as nodemailer from 'nodemailer';
import { EmailCredentialsStore } from '../email-credentials.store';

export type EmailSendResult = {
  sent: boolean;
  to: string;
  subject: string;
  demoMode?: boolean;
  provider?: 'sendgrid' | 'smtp' | 'demo';
  from?: string;
  error?: string;
  hint?: string;
};

/**
 * Platform outbound mailer.
 * Workflow Email nodes only supply To / Subject / Body —
 * users never enter Gmail passwords on the node.
 */
@Injectable()
export class EmailProvider {
  private readonly logger = new Logger(EmailProvider.name);

  constructor(private readonly creds: EmailCredentialsStore) {}

  isConfigured(): boolean {
    return this.creds.isConfigured();
  }

  async send(
    to: string,
    subject: string,
    body: string,
  ): Promise<EmailSendResult> {
    const cfg = this.creds.get();

    if (cfg?.mode === 'sendgrid' && cfg.sendgridApiKey && cfg.fromEmail) {
      return this.sendViaSendGrid(
        to,
        subject,
        body,
        cfg.sendgridApiKey,
        cfg.fromEmail,
        cfg.fromName || 'Cluster Valley',
      );
    }

    if (
      cfg?.mode === 'smtp' &&
      cfg.smtpHost &&
      cfg.smtpUser &&
      cfg.smtpPass &&
      cfg.fromEmail
    ) {
      return this.sendViaSmtp(to, subject, body, {
        host: cfg.smtpHost,
        port: cfg.smtpPort || 587,
        user: cfg.smtpUser,
        pass: cfg.smtpPass,
        from: cfg.fromEmail,
        fromName: cfg.fromName || 'Cluster Valley',
      });
    }

    this.logger.warn(
      'Email DEMO — configure platform mailer in Settings → Outbound Email (or .env)',
    );
    return {
      sent: false,
      demoMode: true,
      provider: 'demo',
      to,
      subject,
      hint:
        'Email not delivered. Open Settings → Outbound Email and save SendGrid API key (or SMTP) once for the whole app. Workflow users only put a To address — no Gmail password on the Email node.',
    };
  }

  private async sendViaSendGrid(
    to: string,
    subject: string,
    body: string,
    apiKey: string,
    from: string,
    fromName: string,
  ): Promise<EmailSendResult> {
    const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: to }] }],
        from: { email: from, name: fromName },
        subject,
        content: [{ type: 'text/plain', value: body }],
      }),
    });

    if (!res.ok) {
      const err = await res.text();
      if (res.status === 403 && err.includes('Sender Identity')) {
        throw new Error(
          `SendGrid 403: From address "${from}" is not verified. ` +
            `In SendGrid → Settings → Sender Authentication → Verify Single Sender ` +
            `(use the same address as Settings → Outbound Email → From). ` +
            `Docs: https://sendgrid.com/docs/for-developers/sending-email/sender-identity/`,
        );
      }
      throw new Error(`SendGrid error: ${res.status} ${err}`);
    }

    this.logger.log(`SendGrid email sent to ${to} from ${from}`);
    return {
      sent: true,
      to,
      subject,
      from,
      provider: 'sendgrid',
      demoMode: false,
    };
  }

  private async sendViaSmtp(
    to: string,
    subject: string,
    body: string,
    cfg: {
      host: string;
      port: number;
      user: string;
      pass: string;
      from: string;
      fromName: string;
    },
  ): Promise<EmailSendResult> {
    const transporter = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.port === 465,
      auth: { user: cfg.user, pass: cfg.pass },
    });

    await transporter.sendMail({
      from: `"${cfg.fromName}" <${cfg.from}>`,
      to,
      subject,
      text: body,
    });

    this.logger.log(`SMTP email sent to ${to} from ${cfg.from}`);
    return {
      sent: true,
      to,
      subject,
      from: cfg.from,
      provider: 'smtp',
      demoMode: false,
    };
  }
}
