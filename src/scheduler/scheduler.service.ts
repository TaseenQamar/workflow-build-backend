import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import {
  WORKFLOW_QUEUE,
  WorkflowJobData,
} from '../execution/execution.processor';
import { ExecutionService } from '../execution/execution.service';

@Injectable()
export class SchedulerService implements OnModuleInit {
  private readonly logger = new Logger(SchedulerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly executionService: ExecutionService,
    @InjectQueue(WORKFLOW_QUEUE) private readonly queue: Queue,
  ) {}

  onModuleInit() {
    this.logger.log('Scheduler service initialized');
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async processSchedules() {
    const now = new Date();
    const schedules = await this.prisma.schedule.findMany({
      where: { active: true },
      include: { workflow: true },
    });

    for (const schedule of schedules) {
      if (this.shouldRun(schedule.cron, schedule.lastRunAt, now)) {
        this.logger.log(`Running scheduled workflow: ${schedule.workflow.name}`);

        await this.executionService.runWorkflow(
          schedule.workflowId,
          { _scheduled: true, cron: schedule.cron },
          { async: true },
        );

        await this.prisma.schedule.update({
          where: { id: schedule.id },
          data: { lastRunAt: now },
        });
      }
    }
  }

  create(workflowId: string, cron: string, timezone = 'Asia/Karachi') {
    return this.prisma.schedule.create({
      data: { workflowId, cron, timezone },
    });
  }

  list() {
    return this.prisma.schedule.findMany({
      include: { workflow: { select: { id: true, name: true } } },
    });
  }

  private shouldRun(
    cron: string,
    lastRun: Date | null,
    now: Date,
  ): boolean {
    if (!lastRun) return cron === '* * * * *';
    const diffMs = now.getTime() - lastRun.getTime();
    if (cron === '* * * * *') return diffMs >= 60_000;
    if (cron === '0 * * * *') return diffMs >= 3_600_000;
    return diffMs >= 300_000;
  }
}
