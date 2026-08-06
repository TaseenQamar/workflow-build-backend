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

  /** Caption from daily sheet row / context. Prefer nextPost (Agent sheet tool). */
  resolveCaption(context: ExecutionContext): string {
    const next = context.data['nextPost'] as
      | { message?: string; title?: string }
      | undefined;
    const fromRow = String(next?.message ?? '').trim();
    if (fromRow) return fromRow;
    const fromTitle = String(next?.title ?? '').trim();
    if (fromTitle) return fromTitle;
    const msg = String(context.data['message'] ?? '').trim();
    if (
      msg &&
      !/^scheduled\s+run/i.test(msg) &&
      !/call google_sheets/i.test(msg) &&
      !/do not wait for/i.test(msg)
    ) {
      return msg;
    }
    return (
      String(context.data['body'] ?? '').trim() ||
      String(context.data['sheetSummary'] ?? '').trim() ||
      ''
    );
  }

  /**
   * Read a cell from the current daily sheet row by header name
   * (uses sheetData + _sheetMark.sheetRow from read_next_daily).
   */
  resolveSheetColumn(
    context: ExecutionContext,
    columnName: string,
  ): string {
    const wanted = columnName.trim();
    if (!wanted) return '';
    const sheetData = context.data['sheetData'] as string[][] | undefined;
    const mark = context.data['_sheetMark'] as { sheetRow?: number } | undefined;
    const sheetRow = Number(mark?.sheetRow ?? 0);
    if (!sheetData?.length || sheetRow < 2) return '';

    const norm = (s: string) =>
      s.toLowerCase().replace(/[^a-z0-9]+/g, '');
    const headers = (sheetData[0] ?? []).map((h) => String(h ?? '').trim());
    const colIdx = headers.findIndex((h) => norm(h) === norm(wanted));
    if (colIdx < 0) return '';

    const row = sheetData[sheetRow - 1] ?? [];
    return String(row[colIdx] ?? '').trim();
  }

  resolveLink(context: ExecutionContext): string {
    const next = context.data['nextPost'] as { link?: string } | undefined;
    return (
      String(context.data['link'] ?? '').trim() ||
      String(next?.link ?? '').trim() ||
      ''
    );
  }

  /** Public so social handlers can read ImagePrompt after column override. */
  getImagePrompt(context: ExecutionContext): string {
    return this.resolveImagePrompt(context);
  }

  getExistingImageUrl(context: ExecutionContext): string {
    return this.resolveExistingImageUrl(context);
  }

  private resolveImagePrompt(context: ExecutionContext): string {
    const next = context.data['nextPost'] as
      | { imagePrompt?: string }
      | undefined;
    return (
      String(context.data['imagePrompt'] ?? '').trim() ||
      String(context.data['slackImagePrompt'] ?? '').trim() ||
      String(next?.imagePrompt ?? '').trim()
    ).trim();
  }

  private resolveExistingImageUrl(context: ExecutionContext): string {
    const next = context.data['nextPost'] as
      | { imageUrl?: string }
      | undefined;
    return (
      String(context.data['imageUrl'] ?? '').trim() ||
      String(next?.imageUrl ?? '').trim()
    ).trim();
  }

  /**
   * Prefer existing public imageUrl; else generate from ImagePrompt (Pollinations/OpenAI).
   */
  async resolvePublicImageUrl(
    context: ExecutionContext,
  ): Promise<{ url: string; generated: boolean; error?: string }> {
    const existing = this.resolveExistingImageUrl(context);
    if (/^https:\/\//i.test(existing)) {
      return { url: existing, generated: false };
    }

    const prompt = this.resolveImagePrompt(context);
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
   * Binary image for platforms that need upload (LinkedIn, Slack file upload).
   * Prefer existing HTTPS URL (download); else generate from ImagePrompt.
   */
  async resolveImageBinary(
    context: ExecutionContext,
  ): Promise<{
    buffer: Buffer;
    mimeType: string;
    url: string;
    generated: boolean;
    prompt?: string;
    error?: string;
  }> {
    const existing = this.resolveExistingImageUrl(context);
    if (/^https:\/\//i.test(existing)) {
      try {
        const downloaded = await this.downloadImage(existing);
        return {
          ...downloaded,
          url: existing,
          generated: false,
        };
      } catch (err) {
        return {
          buffer: Buffer.alloc(0),
          mimeType: 'image/png',
          url: existing,
          generated: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const prompt = this.resolveImagePrompt(context);
    if (!prompt) {
      return {
        buffer: Buffer.alloc(0),
        mimeType: 'image/png',
        url: '',
        generated: false,
      };
    }

    try {
      const generated = await this.openai.generateImage(prompt);
      if (generated.error || !generated.buffer?.length) {
        return {
          buffer: Buffer.alloc(0),
          mimeType: 'image/png',
          url: generated.url || '',
          generated: false,
          prompt,
          error: generated.error || 'Image generation returned empty buffer',
        };
      }
      return {
        buffer: generated.buffer,
        mimeType: generated.mimeType || 'image/png',
        url: generated.url || '',
        generated: true,
        prompt,
      };
    } catch (err) {
      return {
        buffer: Buffer.alloc(0),
        mimeType: 'image/png',
        url: '',
        generated: false,
        prompt,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async downloadImage(
    url: string,
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60_000);
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'GET',
        signal: controller.signal,
        headers: { Accept: 'image/*' },
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      throw new Error(`Image download HTTP ${res.status}`);
    }
    const ctype = res.headers.get('content-type') || '';
    const ab = await res.arrayBuffer();
    if (!ab.byteLength) {
      throw new Error('Image download returned empty body');
    }
    return {
      buffer: Buffer.from(ab),
      mimeType: ctype.startsWith('image/')
        ? ctype.split(';')[0]
        : 'image/png',
    };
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
