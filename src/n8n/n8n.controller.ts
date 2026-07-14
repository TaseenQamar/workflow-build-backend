import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { N8nService } from './n8n.service';
import { PrismaService } from '../prisma/prisma.service';
import { WorkflowService } from '../workflow/workflow.service';

@ApiTags('n8n')
@Controller('api/n8n')
export class N8nController {
  constructor(
    private readonly n8n: N8nService,
    private readonly prisma: PrismaService,
    private readonly workflowService: WorkflowService,
  ) {}

  @Get('health')
  @ApiOperation({ summary: 'Check n8n connection' })
  async health() {
    const status = await this.n8n.checkHealth();
    return {
      ...status,
      apiUrl: process.env.N8N_API_URL ?? 'http://localhost:5678/api/v1',
      webhookUrl: process.env.N8N_WEBHOOK_URL ?? 'http://localhost:5678/webhook',
    };
  }

  @Get('workflows')
  @ApiOperation({ summary: 'List n8n workflows' })
  workflows() {
    return this.n8n.getWorkflows();
  }

  @Get('workflows/:id')
  @ApiOperation({ summary: 'Get n8n workflow by ID' })
  getWorkflow(@Param('id') id: string) {
    return this.n8n.getWorkflow(id);
  }

  @Get('executions')
  @ApiOperation({ summary: 'List n8n executions' })
  executions(@Query('limit') limit?: string) {
    return this.n8n.getExecutions(limit ? parseInt(limit, 10) : 20);
  }

  @Get('executions/:id')
  @ApiOperation({ summary: 'Get n8n execution by ID' })
  getExecution(@Param('id') id: string) {
    return this.n8n.getExecution(id);
  }

  @Post('webhook/:path')
  @ApiOperation({ summary: 'Trigger n8n webhook directly' })
  triggerWebhook(
    @Param('path') path: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.n8n.triggerWebhook(path, body);
  }

  @Post('workflows/import')
  @ApiOperation({ summary: 'Import raw n8n workflow JSON' })
  importRaw(@Body() body: Record<string, unknown>) {
    return this.n8n.importWorkflow(body);
  }

  @Post('workflows/:workflowId/sync')
  @ApiOperation({ summary: 'Sync local workflow to n8n' })
  async syncLocal(@Param('workflowId') workflowId: string) {
    const workflow = await this.workflowService.findOne(workflowId);
    const definition = this.workflowService.getDefinition(workflow);

    const result = await this.n8n.syncLocalWorkflow(
      workflowId,
      workflow.name,
      definition,
      workflow.n8nWorkflowId,
    );

    await this.prisma.workflow.update({
      where: { id: workflowId },
      data: {
        n8nWorkflowId: result.n8nWorkflowId,
        n8nWebhookPath: result.n8nWebhookPath,
      },
    });

    return { workflowId, ...result };
  }

  @Post('workflows/:id/activate')
  activate(@Param('id') id: string) {
    return this.n8n.activateWorkflow(id);
  }

  @Post('workflows/:id/deactivate')
  deactivate(@Param('id') id: string) {
    return this.n8n.deactivateWorkflow(id);
  }

  @Delete('workflows/:id')
  remove(@Param('id') id: string) {
    return this.n8n.deleteWorkflow(id);
  }
}
