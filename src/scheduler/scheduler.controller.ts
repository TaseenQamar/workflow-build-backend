import { Controller, Get, Post, Body, Param } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SchedulerService } from './scheduler.service';

@ApiTags('scheduler')
@Controller('api/schedules')
export class SchedulerController {
  constructor(private readonly scheduler: SchedulerService) {}

  @Get()
  @ApiOperation({ summary: 'List cron schedules' })
  list() {
    return this.scheduler.list();
  }

  @Post(':workflowId')
  @ApiOperation({ summary: 'Create cron schedule for workflow' })
  create(
    @Param('workflowId') workflowId: string,
    @Body() body: { cron: string; timezone?: string },
  ) {
    return this.scheduler.create(
      workflowId,
      body.cron,
      body.timezone ?? 'Asia/Karachi',
    );
  }

  @Post(':workflowId/run-now')
  @ApiOperation({
    summary: 'Fire scheduled workflow immediately (no chat prompt)',
  })
  runNow(@Param('workflowId') workflowId: string) {
    return this.scheduler.runNow(workflowId);
  }

  @Post(':workflowId/pause')
  @ApiOperation({ summary: 'Pause cron — stop automatic posting' })
  pause(@Param('workflowId') workflowId: string) {
    return this.scheduler.setActive(workflowId, false);
  }

  @Post(':workflowId/resume')
  @ApiOperation({ summary: 'Resume cron — allow automatic posting' })
  resume(@Param('workflowId') workflowId: string) {
    return this.scheduler.setActive(workflowId, true);
  }
}
