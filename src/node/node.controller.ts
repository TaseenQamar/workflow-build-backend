import { Body, Controller, Get, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { NodeRegistry } from './node.registry';
import { GoogleSheetsHandler } from './handlers/google-sheets.handler';
import { WorkflowNode } from '../common/types/workflow.types';

@ApiTags('nodes')
@Controller('api/nodes')
export class NodeController {
  constructor(
    private readonly registry: NodeRegistry,
    private readonly googleSheets: GoogleSheetsHandler,
  ) {}

  @Get('types')
  @ApiOperation({ summary: 'List available node types' })
  listTypes() {
    return {
      types: this.registry.listTypes().map((type) => ({
        type,
        label: type.charAt(0).toUpperCase() + type.slice(1),
      })),
    };
  }

  @Post('google-sheets/execute')
  @ApiOperation({
    summary:
      'Run Google Sheets from the editor sidebar (append / update / delete) without full workflow chat',
  })
  async executeGoogleSheetsPanel(
    @Body()
    body: {
      data?: Record<string, unknown>;
      dryRun?: boolean | string;
      message?: string;
    },
  ) {
    const data = { ...(body.data ?? {}) };
    data['panelDirect'] = 'true';
    if (body.dryRun !== undefined) {
      data['dryRun'] = String(body.dryRun) === 'true' ? 'true' : 'false';
    }
    // Sidebar Execute always writes by default unless dryRun explicitly true
    if (data['dryRun'] === undefined) {
      data['dryRun'] = 'false';
    }

    const node: WorkflowNode = {
      id: 'panel-gs',
      type: 'google_sheets',
      label: 'Google Sheets',
      position: { x: 0, y: 0 },
      data,
    };

    const result = await this.googleSheets.execute(node, {
      executionId: 'panel-execute',
      workflowId: 'panel',
      variables: {},
      data: {
        message: String(body.message ?? 'panel-execute'),
        body: String(body.message ?? 'panel-execute'),
      },
    });

    const gs = (result.output as Record<string, unknown> | undefined)?.[
      'googleSheets'
    ] as Record<string, unknown> | undefined;

    if (result.error) {
      return {
        ok: false,
        error: result.error,
        googleSheets: gs ?? null,
      };
    }

    return {
      ok: gs?.['ok'] !== false,
      googleSheets: gs ?? null,
      output: result.output,
    };
  }
}
