import { BullModule } from '@nestjs/bullmq';
import { Module, forwardRef } from '@nestjs/common';
import { ExecutionController } from './execution.controller';
import { ExecutionService } from './execution.service';
import { ExecutionProcessor, WORKFLOW_QUEUE } from './execution.processor';
import { WorkflowModule } from '../workflow/workflow.module';
import { NodeModule } from '../node/node.module';
import { N8nModule } from '../n8n/n8n.module';

@Module({
  imports: [
    forwardRef(() => WorkflowModule),
    NodeModule,
    N8nModule,
    BullModule.registerQueue({ name: WORKFLOW_QUEUE }),
  ],
  controllers: [ExecutionController],
  providers: [ExecutionService, ExecutionProcessor],
  exports: [ExecutionService],
})
export class ExecutionModule {}
