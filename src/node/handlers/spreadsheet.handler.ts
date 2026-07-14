import { Injectable } from '@nestjs/common';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowNode,
} from '../../common/types/workflow.types';
import { interpolateTemplate } from '../../common/utils/interpolate';

type SheetData = Record<string, unknown[][]>;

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
        col1: '{{name}}',
        col2: '{{value}}',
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
}
