import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { PrismaModule } from './prisma/prisma.module';
import { WorkflowModule } from './workflow/workflow.module';
import { ExecutionModule } from './execution/execution.module';
import { NodeModule } from './node/node.module';
import { TriggerModule } from './trigger/trigger.module';
import { IntegrationModule } from './integration/integration.module';
import { N8nModule } from './n8n/n8n.module';
import { SchedulerModule } from './scheduler/scheduler.module';
import { MemoryModule } from './memory/memory.module';
import { HealthController } from './health.controller';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    BullModule.forRoot({
      connection: {
        host: process.env.REDIS_HOST ?? 'localhost',
        port: parseInt(process.env.REDIS_PORT ?? '6379', 10),
      },
    }),
    PrismaModule,
    MemoryModule,
    WorkflowModule,
    ExecutionModule,
    NodeModule,
    TriggerModule,
    IntegrationModule,
    N8nModule,
    SchedulerModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
