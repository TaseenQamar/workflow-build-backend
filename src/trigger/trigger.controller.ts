import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { TriggerService } from './trigger.service';

@ApiTags('triggers')
@Controller('api')
export class TriggerController {
  constructor(private readonly triggerService: TriggerService) {}

  @Get('triggers')
  @ApiOperation({ summary: 'List registered webhook triggers' })
  list() {
    return this.triggerService.list();
  }

  @Post('triggers/:workflowId')
  @ApiOperation({ summary: 'Register webhook trigger for workflow' })
  register(
    @Param('workflowId') workflowId: string,
    @Body() body: { path: string; method?: string },
  ) {
    return this.triggerService.register(
      workflowId,
      body.path,
      body.method ?? 'POST',
    );
  }

  @Post('webhooks/:path')
  @ApiOperation({ summary: 'Webhook entry point — triggers workflow' })
  webhook(
    @Param('path') path: string,
    @Body() body: Record<string, unknown>,
    @Query('sync') sync?: string,
  ) {
    return this.triggerService.handleWebhook(path, body, sync !== 'true');
  }
}
