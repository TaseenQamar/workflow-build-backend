import { Injectable, Logger } from '@nestjs/common';
import { GoogleSheetsService } from './providers/google-sheets.service';
import { OpenAiProvider } from './providers/openai.provider';
import { ExecutionContext } from '../common/types/workflow.types';

/**
 * Shared helpers for daily Schedule → Sheets → Social flows:
 * - write Post column (success/failed) from context._sheetMark
 * - resolve caption / public image URL (sheet ImageUrl or AI from ImagePrompt)
 */
@Injectable()
export class SheetPostMarkService {
  private readonly logger = new Logger(SheetPostMarkService.name);

  constructor(
    private readonly sheets: GoogleSheetsService,
    private readonly openai: OpenAiProvider,
  ) {}

  /** Caption from daily sheet row / context. */
  resolveCaption(context: ExecutionContext): string {
    const next = context.data['nextPost'] as
      | { message?: string; title?: string }
      | undefined;
    return (
      String(context.data['message'] ?? '').trim() ||
      String(next?.message ?? '').trim() ||
      String(context.data['body'] ?? '').trim() ||
      String(context.data['sheetSummary'] ?? '').trim() ||
      ''
    );
  }

  resolveLink(context: ExecutionContext): string {
    const next = context.data['nextPost'] as { link?: string } | undefined;
    return (
      String(context.data['link'] ?? '').trim() ||
      String(next?.link ?? '').trim() ||
      ''
    );
  }

  /**
   * Prefer existing public imageUrl; else generate from ImagePrompt (Pollinations/OpenAI).
   */
  async resolvePublicImageUrl(
    context: ExecutionContext,
  ): Promise<{ url: string; generated: boolean; error?: string }> {
    const next = context.data['nextPost'] as
      | { imageUrl?: string; imagePrompt?: string }
      | undefined;
    const existing = (
      String(context.data['imageUrl'] ?? '').trim() ||
      String(next?.imageUrl ?? '').trim()
    ).trim();
    if (/^https:\/\//i.test(existing)) {
      return { url: existing, generated: false };
    }

    const prompt = (
      String(context.data['imagePrompt'] ?? '').trim() ||
      String(context.data['slackImagePrompt'] ?? '').trim() ||
      String(next?.imagePrompt ?? '').trim()
    ).trim();
    if (!prompt) {
      return { url: '', generated: false };
    }

    try {
      const generated = await this.openai.generateImage(prompt);
      if (generated.url && /^https:\/\//i.test(generated.url)) {
        return { url: generated.url, generated: true };
      }
      return {
        url: '',
        generated: false,
        error: generated.error || 'Image generation returned no public URL',
      };
    } catch (err) {
      return {
        url: '',
        generated: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * After a social/Slack post: write success|failed into Google Sheet Post column.
   */
  async mark(
    context: ExecutionContext,
    postedOk: boolean,
  ): Promise<Record<string, unknown>> {
    const mark = context.data['_sheetMark'] as
      | {
          spreadsheetId?: string;
          sheetName?: string;
          sheetRow?: number;
          columnLetter?: string;
          columnName?: string;
        }
      | undefined;

    if (
      !mark?.spreadsheetId ||
      !mark.sheetName ||
      !mark.sheetRow ||
      !mark.columnLetter
    ) {
      return {};
    }

    if (!this.sheets.isConfigured()) {
      return {
        sheetPostStatus: {
          ok: false,
          error: 'Google Sheets not configured — Post column not updated',
        },
      };
    }

    const status = postedOk ? 'success' : 'failed';
    const range = `${mark.sheetName}!${mark.columnLetter}${mark.sheetRow}`;
    try {
      await this.sheets.updateRows(mark.spreadsheetId, range, [[status]]);
      this.logger.log(`Post column → ${status} at ${range}`);
      return {
        sheetPostStatus: {
          ok: true,
          status,
          cell: range,
          sheetRow: mark.sheetRow,
          column: mark.columnName || 'Post',
        },
        sheetSummary: [
          String(context.data['sheetSummary'] ?? ''),
          `Post column → ${status} (row ${mark.sheetRow})`,
        ]
          .filter(Boolean)
          .join(' · '),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Post column update failed: ${msg}`);
      return {
        sheetPostStatus: { ok: false, status, cell: range, error: msg },
      };
    }
  }

  /** Merge platform result + sheet mark into a NodeResult-style output. */
  async finish(
    context: ExecutionContext,
    output: Record<string, unknown>,
    postedOk: boolean,
    error?: string,
  ): Promise<{ output: Record<string, unknown>; error?: string }> {
    const mark = await this.mark(context, postedOk);
    return {
      output: { ...output, ...mark },
      ...(error ? { error } : {}),
    };
  }
}
