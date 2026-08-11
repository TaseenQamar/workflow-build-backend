import { Module, forwardRef } from '@nestjs/common';
import { WorkflowController } from './workflow.controller';
import { WorkflowService } from './workflow.service';
import { WorkflowChatThreadService } from './workflow-chat-thread.service';
import { ExecutionModule } from '../execution/execution.module';
import { N8nModule } from '../n8n/n8n.module';

@Module({
  imports: [forwardRef(() => ExecutionModule), forwardRef(() => N8nModule)],
  controllers: [WorkflowController],
  providers: [WorkflowService, WorkflowChatThreadService],
  exports: [WorkflowService, WorkflowChatThreadService],
})
export class WorkflowModule {}
