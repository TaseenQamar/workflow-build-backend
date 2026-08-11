import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
  Res,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { WorkflowService } from './workflow.service';
import { WorkflowChatThreadService } from './workflow-chat-thread.service';
import {
  CreateWorkflowDto,
  ExecuteWorkflowDto,
  RunWorkflowDto,
  UpdateWorkflowDto,
} from './dto/workflow.dto';
import { ExecutionService } from '../execution/execution.service';

@ApiTags('workflows')
@Controller('api/workflows')
export class WorkflowController {
  constructor(
    private readonly workflowService: WorkflowService,
    private readonly executionService: ExecutionService,
    private readonly chatThreads: WorkflowChatThreadService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'List all workflows' })
  findAll() {
    return this.workflowService.findAll();
  }

  @Post()
  @ApiOperation({ summary: 'Create a new workflow' })
  create(@Body() dto: CreateWorkflowDto) {
    return this.workflowService.create(dto);
  }

  @Post('execute')
  @ApiOperation({ summary: 'Run workflow JSON (saves execution logs when DB is up)' })
  executeInline(@Body() dto: ExecuteWorkflowDto) {
    return this.executionService.executeDefinition(
      dto.definition,
      dto.triggerData ?? {},
      {
        workflowId: dto.workflowId,
        name: dto.name,
      },
    );
  }

  @Post('execute-stream')
  @ApiOperation({
    summary:
      'SSE stream: node_start / node_success / node_error then done (for canvas loaders)',
  })
  async executeStream(@Body() dto: ExecuteWorkflowDto, @Res() res: Response) {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const send = (payload: Record<string, unknown>) => {
      if (res.writableEnded) return;
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    // Keep proxies / browsers from closing long video generations
    const heartbeat = setInterval(() => {
      send({ type: 'ping', t: Date.now() });
    }, 8_000);

    try {
      const result = await this.executionService.executeDefinition(
        dto.definition,
        dto.triggerData ?? {},
        {
          workflowId: dto.workflowId,
          name: dto.name,
          onNodeEvent: (event) => send({ ...event }),
        },
      );
      send({ type: 'done', ...result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      send({ type: 'error', error: message });
    } finally {
      clearInterval(heartbeat);
      if (!res.writableEnded) res.end();
    }
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get workflow by ID' })
  findOne(@Param('id') id: string) {
    return this.workflowService.findOne(id);
  }

  @Put(':id')
  @ApiOperation({ summary: 'Update workflow' })
  update(@Param('id') id: string, @Body() dto: UpdateWorkflowDto) {
    return this.workflowService.update(id, dto);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete workflow' })
  remove(@Param('id') id: string) {
    return this.workflowService.remove(id);
  }

  @Post(':id/sync-n8n')
  @ApiOperation({ summary: 'Sync workflow to n8n' })
  syncN8n(@Param('id') id: string) {
    return this.workflowService.syncToN8n(id);
  }

  @Post(':id/run')
  @ApiOperation({ summary: 'Execute workflow manually' })
  run(@Param('id') id: string, @Body() dto: RunWorkflowDto) {
    return this.executionService.runWorkflow(id, dto.triggerData ?? {}, {
      async: dto.async ?? false,
    });
  }

  @Get(':id/chats')
  @ApiOperation({ summary: 'List saved chat threads for this workflow' })
  listChats(@Param('id') id: string) {
    return this.chatThreads.list(id);
  }

  @Post(':id/chats')
  @ApiOperation({ summary: 'Create a new chat thread' })
  createChat(
    @Param('id') id: string,
    @Body() body: { title?: string; messages?: unknown[] },
  ) {
    return this.chatThreads.create(id, {
      title: body?.title,
      messages: body?.messages as
        | import('./workflow-chat-thread.service').UiChatMessage[]
        | undefined,
    });
  }

  @Get(':id/chats/:chatId')
  @ApiOperation({ summary: 'Load one chat thread with messages' })
  getChat(@Param('id') id: string, @Param('chatId') chatId: string) {
    return this.chatThreads.get(id, chatId);
  }

  @Put(':id/chats/:chatId')
  @ApiOperation({ summary: 'Save chat messages / title' })
  saveChat(
    @Param('id') id: string,
    @Param('chatId') chatId: string,
    @Body() body: { title?: string; messages?: unknown[] },
  ) {
    return this.chatThreads.save(id, chatId, {
      title: body?.title,
      messages: body?.messages as
        | import('./workflow-chat-thread.service').UiChatMessage[]
        | undefined,
    });
  }

  @Delete(':id/chats/:chatId')
  @ApiOperation({ summary: 'Delete a chat thread' })
  deleteChat(@Param('id') id: string, @Param('chatId') chatId: string) {
    return this.chatThreads.remove(id, chatId);
  }
}
