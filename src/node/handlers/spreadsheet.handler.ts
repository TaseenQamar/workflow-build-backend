import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowNode,
} from '../../common/types/workflow.types';
import { interpolateTemplate } from '../../common/utils/interpolate';
import { PrismaService } from '../../prisma/prisma.service';

type SheetRows = unknown[][];

export interface SocialPostRow {
  message: string;
  link?: string;
  imageUrl?: string;
  platform?: string;
}

/**
 * Excel-like sheet stored in PostgreSQL (`SpreadsheetStore`).
 * Actions: add_row | update_row | read | load_posts | sum_column | import_csv
 */
@Injectable()
export class SpreadsheetHandler implements NodeHandler {
  readonly type = 'spreadsheet' as const;
  private readonly logger = new Logger(SpreadsheetHandler.name);

  constructor(private readonly prisma: PrismaService) {}

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const action = String(node.data['action'] ?? 'add_row');
    const sheetName = interpolateTemplate(
      String(node.data['sheetName'] ?? 'Posts'),
      context.data,
    ).trim() || 'Posts';

    // Prefer DB sheet; seed from context.sheets or headers / postsCsv
    let rows = await this.loadSheet(sheetName);
    if (!rows.length) {
      const fromCtx = (context.data['sheets'] as Record<string, SheetRows>)?.[
        sheetName
      ];
      if (fromCtx?.length) {
        rows = fromCtx.map((r) => [...r]);
      } else {
        const headers = String(node.data['headers'] ?? 'Name,Value')
          .split(',')
          .map((h) => h.trim())
          .filter(Boolean);
        rows = [headers.length ? headers : ['Name', 'Value']];
      }
    }

    if (action === 'import_csv' || action === 'load_posts_import') {
      const csv = interpolateTemplate(
        String(node.data['postsCsv'] ?? ''),
        context.data,
      );
      const posts = this.parsePostsCsv(csv);
      if (posts.length) {
        rows = [
          ['Message', 'Link', 'ImageUrl', 'Platform'],
          ...posts.map((p) => [
            p.message,
            p.link ?? '',
            p.imageUrl ?? '',
            p.platform ?? '',
          ]),
        ];
        await this.saveSheet(sheetName, rows);
      }
      return {
        output: {
          ...context.data,
          sheets: { ...(context.data['sheets'] as object), [sheetName]: rows },
          sheetName,
          spreadsheet: {
            action: 'import_csv',
            sheetName,
            rows: Math.max(0, rows.length - 1),
            storage: 'postgresql',
          },
        },
      };
    }

    if (action === 'add_row') {
      const col1 = interpolateTemplate(
        String(node.data['rowCol1'] ?? '{{name}}'),
        context.data,
      );
      const col2 = interpolateTemplate(
        String(node.data['rowCol2'] ?? '{{aiResponse}}'),
        context.data,
      );
      const col3 = interpolateTemplate(
        String(node.data['rowCol3'] ?? '{{imageUrl}}'),
        context.data,
      );
      const headerLen = (rows[0] as unknown[])?.length ?? 2;
      const row: unknown[] = [col1, col2];
      if (headerLen >= 3) row.push(col3);
      // Extra template columns if provided as "a|b|c"
      const extra = String(node.data['rowExtra'] ?? '').trim();
      if (extra) {
        for (const part of extra.split('|')) {
          row.push(interpolateTemplate(part.trim(), context.data));
        }
      }
      while (row.length < headerLen) row.push('');
      rows = [...rows, row.slice(0, headerLen)];
      await this.saveSheet(sheetName, rows);

      return {
        output: {
          ...context.data,
          sheets: { ...(context.data['sheets'] as object), [sheetName]: rows },
          sheetName,
          lastRow: row,
          spreadsheet: {
            action: 'add_row',
            sheetName,
            row,
            totalRows: rows.length - 1,
            storage: 'postgresql',
          },
        },
      };
    }

    if (action === 'update_row') {
      // 1-based data row index (1 = first data row under header)
      const rowIndex = Math.max(
        1,
        Number(
          interpolateTemplate(
            String(node.data['rowIndex'] ?? '1'),
            context.data,
          ),
        ) || 1,
      );
      const absolute = rowIndex; // same as data index with header at 0 → row at rowIndex
      if (absolute >= rows.length) {
        return {
          output: context.data,
          error: `Spreadsheet update_row: row ${rowIndex} does not exist (only ${Math.max(0, rows.length - 1)} data rows)`,
        };
      }

      const existing = [...(rows[absolute] as unknown[])];
      const updates: { col: number; value: string }[] = [];

      // Single-cell update (columnIndex is 0-based)
      const colIndex = Number(node.data['columnIndex'] ?? 0);
      const cellValue = interpolateTemplate(
        String(node.data['cellValue'] ?? '{{aiResponse}}'),
        context.data,
      );
      updates.push({ col: colIndex, value: cellValue });

      // Named updates: Message={{aiResponse}}|ImageUrl=https://...
      const named = String(node.data['columnUpdates'] ?? '').trim();
      if (named) {
        const headers = (rows[0] as unknown[]).map((h) =>
          String(h).toLowerCase().trim(),
        );
        for (const part of named.split('|')) {
          const eq = part.indexOf('=');
          if (eq <= 0) continue;
          const colName = part.slice(0, eq).trim().toLowerCase();
          const tmpl = part.slice(eq + 1).trim();
          const idx = headers.findIndex((h) => h === colName);
          if (idx >= 0) {
            updates.push({
              col: idx,
              value: interpolateTemplate(tmpl, context.data),
            });
          }
        }
      }

      for (const u of updates) {
        while (existing.length <= u.col) existing.push('');
        existing[u.col] = u.value;
      }
      rows = rows.map((r, i) => (i === absolute ? existing : r));
      await this.saveSheet(sheetName, rows);

      return {
        output: {
          ...context.data,
          sheets: { ...(context.data['sheets'] as object), [sheetName]: rows },
          sheetName,
          updatedRow: existing,
          spreadsheet: {
            action: 'update_row',
            sheetName,
            rowIndex,
            row: existing,
            storage: 'postgresql',
          },
        },
      };
    }

    if (action === 'read') {
      return {
        output: {
          ...context.data,
          sheets: { ...(context.data['sheets'] as object), [sheetName]: rows },
          sheetName,
          sheetData: rows,
          spreadsheet: {
            action: 'read',
            sheetName,
            rows: Math.max(0, rows.length - 1),
            storage: 'postgresql',
          },
        },
      };
    }

    /**
     * Pick next post from persisted sheet (or postsCsv if sheet empty).
     */
    if (action === 'load_posts') {
      let posts = this.rowsToPosts(rows);
      if (!posts.length) {
        const csv = interpolateTemplate(
          String(node.data['postsCsv'] ?? ''),
          context.data,
        );
        posts = this.parsePostsCsv(csv);
        if (posts.length) {
          rows = [
            ['Message', 'Link', 'ImageUrl', 'Platform'],
            ...posts.map((p) => [
              p.message,
              p.link ?? '',
              p.imageUrl ?? '',
              p.platform ?? '',
            ]),
          ];
          await this.saveSheet(sheetName, rows);
        }
      }

      const pickMode = String(node.data['pickMode'] ?? 'rotate_daily');
      const nextPost = this.pickNextPost(posts, pickMode);

      return {
        output: {
          ...context.data,
          sheets: { ...(context.data['sheets'] as object), [sheetName]: rows },
          sheetName,
          posts,
          nextPost,
          message: nextPost?.message ?? '',
          link: nextPost?.link ?? '',
          imageUrl: nextPost?.imageUrl ?? '',
          spreadsheet: {
            action: 'load_posts',
            count: posts.length,
            pickMode,
            nextIndex: nextPost
              ? posts.findIndex((p) => p === nextPost)
              : -1,
            storage: 'postgresql',
          },
        },
      };
    }

    if (action === 'sum_column') {
      const colIndex = Number(node.data['columnIndex'] ?? 1);
      const dataRows = rows.slice(1);
      const sum = dataRows.reduce((acc, row) => {
        const val = Number((row as unknown[])[colIndex] ?? 0);
        return acc + (Number.isNaN(val) ? 0 : val);
      }, 0);

      return {
        output: {
          ...context.data,
          sheets: { ...(context.data['sheets'] as object), [sheetName]: rows },
          sheetName,
          columnSum: sum,
          spreadsheet: {
            action: 'sum_column',
            sheetName,
            sum,
            storage: 'postgresql',
          },
        },
      };
    }

    return {
      output: {
        ...context.data,
        sheets: { ...(context.data['sheets'] as object), [sheetName]: rows },
      },
    };
  }

  private async loadSheet(name: string): Promise<SheetRows> {
    if (!(await this.dbReady())) return [];
    try {
      const row = await this.prisma.spreadsheetStore.findUnique({
        where: { name },
      });
      return this.parseRows(row?.rows);
    } catch (err) {
      this.logger.warn(`Sheet load failed: ${String(err)}`);
      return [];
    }
  }

  private async saveSheet(name: string, rows: SheetRows): Promise<void> {
    if (!(await this.dbReady())) {
      this.logger.warn('Postgres offline — sheet not persisted');
      return;
    }
    try {
      await this.prisma.spreadsheetStore.upsert({
        where: { name },
        create: {
          name,
          rows: rows as unknown as Prisma.InputJsonValue,
        },
        update: {
          rows: rows as unknown as Prisma.InputJsonValue,
        },
      });
      this.logger.debug(`Saved sheet "${name}" (${rows.length - 1} data rows)`);
    } catch (err) {
      this.logger.warn(`Sheet save failed: ${String(err)}`);
    }
  }

  private async dbReady(): Promise<boolean> {
    if (this.prisma.isConnected) return true;
    return this.prisma.tryConnect();
  }

  private parseRows(raw: unknown): SheetRows {
    if (!Array.isArray(raw)) return [];
    return raw.filter((r) => Array.isArray(r)) as SheetRows;
  }

  private rowsToPosts(rows: SheetRows): SocialPostRow[] {
    if (rows.length < 2) return [];
    const headers = (rows[0] as unknown[]).map((h) =>
      String(h).toLowerCase().trim(),
    );
    const msgIdx = headers.findIndex((h) =>
      ['message', 'text', 'caption', 'post', 'content', 'name'].includes(h),
    );
    const linkIdx = headers.findIndex((h) =>
      ['link', 'url', 'href', 'value'].includes(h),
    );
    const imgIdx = headers.findIndex((h) =>
      ['imageurl', 'image', 'photo', 'media'].includes(h),
    );
    const platIdx = headers.findIndex((h) =>
      ['platform', 'channel', 'network'].includes(h),
    );
    const messageCol = msgIdx >= 0 ? msgIdx : 0;

    return rows
      .slice(1)
      .map((row) => {
        const cols = row as unknown[];
        return {
          message: String(cols[messageCol] ?? ''),
          link: linkIdx >= 0 ? String(cols[linkIdx] ?? '') : '',
          imageUrl: imgIdx >= 0 ? String(cols[imgIdx] ?? '') : '',
          platform: platIdx >= 0 ? String(cols[platIdx] ?? '') : '',
        };
      })
      .filter((p) => p.message.trim().length > 0);
  }

  private parsePostsCsv(csv: string): SocialPostRow[] {
    const lines = csv
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length < 2) return [];

    const headers = this.splitCsvLine(lines[0]).map((h) => h.toLowerCase());
    const msgIdx = headers.findIndex((h) =>
      ['message', 'text', 'caption', 'post', 'content'].includes(h),
    );
    const linkIdx = headers.findIndex((h) =>
      ['link', 'url', 'href'].includes(h),
    );
    const imgIdx = headers.findIndex((h) =>
      ['imageurl', 'image', 'photo', 'media'].includes(h),
    );
    const platIdx = headers.findIndex((h) =>
      ['platform', 'channel', 'network'].includes(h),
    );

    const messageCol = msgIdx >= 0 ? msgIdx : 0;

    return lines
      .slice(1)
      .map((line) => {
        const cols = this.splitCsvLine(line);
        return {
          message: cols[messageCol] ?? '',
          link: linkIdx >= 0 ? cols[linkIdx] : '',
          imageUrl: imgIdx >= 0 ? cols[imgIdx] : '',
          platform: platIdx >= 0 ? cols[platIdx] : '',
        };
      })
      .filter((p) => p.message.trim().length > 0);
  }

  private splitCsvLine(line: string): string[] {
    const result: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
        continue;
      }
      if (ch === ',' && !inQuotes) {
        result.push(cur.trim());
        cur = '';
        continue;
      }
      cur += ch;
    }
    result.push(cur.trim());
    return result;
  }

  private pickNextPost(
    posts: SocialPostRow[],
    pickMode: string,
  ): SocialPostRow | null {
    if (!posts.length) return null;
    if (pickMode === 'first') return posts[0];
    const now = new Date();
    const start = new Date(now.getFullYear(), 0, 0);
    const day = Math.floor((now.getTime() - start.getTime()) / 86_400_000);
    return posts[day % posts.length];
  }
}
