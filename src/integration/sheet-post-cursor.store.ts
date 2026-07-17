import { Injectable, Logger } from '@nestjs/common';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';

type CursorMap = Record<
  string,
  {
    nextIndex: number;
    updatedAt: string;
  }
>;

/**
 * Persists which Google Sheet data-row to post next for daily Slack automation.
 * Keyed by workflow + spreadsheet + tab.
 */
@Injectable()
export class SheetPostCursorStore {
  private readonly logger = new Logger(SheetPostCursorStore.name);
  private readonly filePath = join(process.cwd(), 'data', 'sheet-post-cursors.json');

  private key(
    workflowId: string,
    spreadsheetId: string,
    sheetName: string,
  ): string {
    return `${workflowId}::${spreadsheetId}::${sheetName}`.toLowerCase();
  }

  getNextIndex(
    workflowId: string,
    spreadsheetId: string,
    sheetName: string,
  ): number {
    const map = this.read();
    const row = map[this.key(workflowId, spreadsheetId, sheetName)];
    return Math.max(0, Number(row?.nextIndex ?? 0) || 0);
  }

  setNextIndex(
    workflowId: string,
    spreadsheetId: string,
    sheetName: string,
    nextIndex: number,
  ): void {
    const map = this.read();
    map[this.key(workflowId, spreadsheetId, sheetName)] = {
      nextIndex: Math.max(0, Math.floor(nextIndex)),
      updatedAt: new Date().toISOString(),
    };
    this.write(map);
  }

  private read(): CursorMap {
    try {
      if (!existsSync(this.filePath)) return {};
      const raw = readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as CursorMap;
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (err) {
      this.logger.warn(
        `Could not read sheet cursors: ${err instanceof Error ? err.message : String(err)}`,
      );
      return {};
    }
  }

  private write(map: CursorMap): void {
    try {
      const dir = join(process.cwd(), 'data');
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      writeFileSync(this.filePath, JSON.stringify(map, null, 2), 'utf8');
    } catch (err) {
      this.logger.error(
        `Could not write sheet cursors: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
