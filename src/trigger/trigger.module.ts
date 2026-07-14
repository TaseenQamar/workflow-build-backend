import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { TriggerController } from './trigger.controller';
import { TriggerService } from './trigger.service';
import { ExecutionModule } from '../execution/execution.module';
import { WorkflowModule } from '../workflow/workflow.module';
import { WORKFLOW_QUEUE } from '../execution/execution.processor';

@Module({
  imports: [
    WorkflowModule,
    ExecutionModule,
    BullModule.registerQueue({ name: WORKFLOW_QUEUE }),
  ],
  controllers: [TriggerController],
  providers: [TriggerService],
  exports: [TriggerService],
})
export class TriggerModule {}
