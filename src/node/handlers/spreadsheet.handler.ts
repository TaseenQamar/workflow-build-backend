import { Injectable } from '@nestjs/common';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowNode,
} from '../../common/types/workflow.types';
import { interpolateTemplate } from '../../common/utils/interpolate';

type SheetData = Record<string, unknown[][]>;

export interface SocialPostRow {
  message: string;
  link?: string;
  imageUrl?: string;
  platform?: string;
}

@Injectable()
export class SpreadsheetHandler implements NodeHandler {
  readonly type = 'spreadsheet' as const;

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const action = String(node.data['action'] ?? 'add_row');
    const sheetName = String(node.data['sheetName'] ?? 'Sheet1');
    const sheets: SheetData = {
      ...((context.data['sheets'] as SheetData) ?? {}),
    };

    if (!sheets[sheetName]) {
      const headers = String(node.data['headers'] ?? 'Name,Value')
        .split(',')
        .map((h) => h.trim());
      sheets[sheetName] = [headers];
    }

    if (action === 'add_row') {
      const rowTemplate = (node.data['row'] as Record<string, string>) ?? {
        col1: String(node.data['rowCol1'] ?? '{{name}}'),
        col2: String(node.data['rowCol2'] ?? '{{aiResponse}}'),
      };
      const row = Object.values(rowTemplate).map((cell) =>
        interpolateTemplate(String(cell), context.data),
      );
      sheets[sheetName] = [...sheets[sheetName], row];

      return {
        output: {
          ...context.data,
          sheets,
          sheetName,
          lastRow: row,
          spreadsheet: {
            action: 'add_row',
            sheetName,
            row,
            totalRows: sheets[sheetName].length - 1,
          },
        },
      };
    }

    if (action === 'read') {
      return {
        output: {
          ...context.data,
          sheets,
          sheetName,
          sheetData: sheets[sheetName],
          spreadsheet: {
            action: 'read',
            sheetName,
            rows: sheets[sheetName].length - 1,
          },
        },
      };
    }

    /**
     * Load posts from pasted Excel/CSV text for scheduled social posting.
     * Expected header columns (case-insensitive):
     *   Message | Link | ImageUrl | Platform
     */
    if (action === 'load_posts') {
      const csv = interpolateTemplate(
        String(node.data['postsCsv'] ?? ''),
        context.data,
      );
      const posts = this.parsePostsCsv(csv);
      const pickMode = String(node.data['pickMode'] ?? 'rotate_daily');
      const nextPost = this.pickNextPost(posts, pickMode);

      // Keep sheet mirrored for debugging
      if (posts.length) {
        sheets[sheetName] = [
          ['Message', 'Link', 'ImageUrl', 'Platform'],
          ...posts.map((p) => [
            p.message,
            p.link ?? '',
            p.imageUrl ?? '',
            p.platform ?? '',
          ]),
        ];
      }

      return {
        output: {
          ...context.data,
          sheets,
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
          },
        },
      };
    }

    if (action === 'sum_column') {
      const colIndex = Number(node.data['columnIndex'] ?? 1);
      const rows = sheets[sheetName].slice(1);
      const sum = rows.reduce((acc, row) => {
        const val = Number(row[colIndex] ?? 0);
        return acc + (Number.isNaN(val) ? 0 : val);
      }, 0);

      return {
        output: {
          ...context.data,
          sheets,
          sheetName,
          columnSum: sum,
          spreadsheet: { action: 'sum_column', sheetName, sum },
        },
      };
    }

    return { output: { ...context.data, sheets } };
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

    return lines.slice(1).map((line) => {
      const cols = this.splitCsvLine(line);
      return {
        message: cols[messageCol] ?? '',
        link: linkIdx >= 0 ? cols[linkIdx] : '',
        imageUrl: imgIdx >= 0 ? cols[imgIdx] : '',
        platform: platIdx >= 0 ? cols[platIdx] : '',
      };
    }).filter((p) => p.message.trim().length > 0);
  }

  private splitCsvLine(line: string): string[] {
    // Simple CSV: supports quotes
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
    // rotate by day-of-year so each morning can get a different row
    const now = new Date();
    const start = new Date(now.getFullYear(), 0, 0);
    const day = Math.floor((now.getTime() - start.getTime()) / 86_400_000);
    return posts[day % posts.length];
  }
}
