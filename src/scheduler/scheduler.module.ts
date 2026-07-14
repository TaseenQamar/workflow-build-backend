import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { BullModule } from '@nestjs/bullmq';
import { SchedulerController } from './scheduler.controller';
import { SchedulerService } from './scheduler.service';
import { ExecutionModule } from '../execution/execution.module';
import { WorkflowModule } from '../workflow/workflow.module';
import { WORKFLOW_QUEUE } from '../execution/execution.processor';

@Module({
  imports: [
    ScheduleModule.forRoot(),
    WorkflowModule,
    ExecutionModule,
    BullModule.registerQueue({ name: WORKFLOW_QUEUE }),
  ],
  controllers: [SchedulerController],
  providers: [SchedulerService],
})
export class SchedulerModule {}
