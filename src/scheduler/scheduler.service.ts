import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { ExecutionService } from '../execution/execution.service';
import { formatScheduleStamp } from '../common/utils/schedule-stamp';

@Injectable()
export class SchedulerService implements OnModuleInit {
  private readonly logger = new Logger(SchedulerService.name);
  /** Prevent overlapping LLM runs for the same workflow (every_minute). */
  private readonly runningWorkflowIds = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly executionService: ExecutionService,
  ) {}

  onModuleInit() {
    this.logger.log(
      'Scheduler ready — checks every minute (runs sync, no Redis required)',
    );
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async processSchedules() {
    if (!this.prisma.isConnected) {
      return;
    }

    const now = new Date();
    const schedules = await this.prisma.schedule.findMany({
      where: { active: true },
      include: { workflow: true },
    });

    for (const schedule of schedules) {
      if (
        !this.shouldRun(
          schedule.cron,
          schedule.lastRunAt,
          now,
          schedule.timezone || 'Asia/Karachi',
        )
      ) {
        continue;
      }

      if (this.runningWorkflowIds.has(schedule.workflowId)) {
        this.logger.warn(
          `Schedule SKIP (still running): ${schedule.workflow.name}`,
        );
        continue;
      }

      this.logger.log(
        `Schedule FIRE: ${schedule.workflow.name} (${schedule.cron} ${schedule.timezone})`,
      );

      this.runningWorkflowIds.add(schedule.workflowId);
      // Mark attempt immediately so the same local minute does not double-fire
      try {
        await this.prisma.schedule.update({
          where: { id: schedule.id },
          data: { lastRunAt: now },
        });
      } catch {
        /* ignore */
      }

      try {
        await this.executionService.runWorkflow(
          schedule.workflowId,
          {
            ...this.buildTriggerData(schedule.cron, schedule.timezone, now),
            workflowName: schedule.workflow.name,
            workflowDescription: String(schedule.workflow.description ?? ''),
          },
          { async: false },
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error(
          `Schedule failed for ${schedule.workflowId}: ${msg}`,
        );
      } finally {
        this.runningWorkflowIds.delete(schedule.workflowId);
      }
    }
  }

  /** Manual / test fire — same payload as cron, no chat needed. */
  async runNow(workflowId: string) {
    const schedule = await this.prisma.schedule.findFirst({
      where: { workflowId },
      include: { workflow: true },
    });
    if (!schedule) {
      return {
        ok: false,
        error:
          'No schedule registered. Add a Schedule node, turn Active on, and Save the workflow.',
      };
    }

    const now = new Date();
    this.logger.log(`Schedule RUN NOW: ${schedule.workflow.name}`);

    const result = await this.executionService.runWorkflow(
      workflowId,
      {
        ...this.buildTriggerData(schedule.cron, schedule.timezone, now),
        workflowName: schedule.workflow.name,
        workflowDescription: String(schedule.workflow.description ?? ''),
      },
      { async: false },
    );

    await this.prisma.schedule.update({
      where: { id: schedule.id },
      data: { lastRunAt: now },
    });

    return { ok: true, schedule, result };
  }

  async setActive(workflowId: string, active: boolean) {
    const schedule = await this.prisma.schedule.findFirst({
      where: { workflowId },
    });
    if (!schedule) {
      return {
        ok: false,
        error:
          'No schedule registered. Add a Schedule node, Save the workflow, then pause/resume.',
      };
    }
    await this.prisma.schedule.update({
      where: { id: schedule.id },
      data: { active },
    });
    await this.prisma.workflow.update({
      where: { id: workflowId },
      data: { active },
    });
    this.logger.log(
      `Schedule ${active ? 'RESUMED' : 'PAUSED'} for workflow ${workflowId}`,
    );
    return { ok: true, active, workflowId };
  }

  create(workflowId: string, cron: string, timezone = 'Asia/Karachi') {
    return this.prisma.schedule.create({
      data: { workflowId, cron, timezone, active: true },
    });
  }

  list() {
    return this.prisma.schedule.findMany({
      include: { workflow: { select: { id: true, name: true, active: true } } },
    });
  }

  private buildTriggerData(cron: string, timezone: string, now: Date) {
    const tz = timezone || 'Asia/Karachi';
    const stamp = formatScheduleStamp(now, tz);
    return {
      _scheduled: true,
      triggerType: 'schedule',
      cron,
      timezone: tz,
      scheduledAt: now.toISOString(),
      scheduledAtLocal: stamp,
      postStamp: stamp,
      message: `Scheduled run at ${stamp}. Follow the Agent Schedule Prompt. Use attached Agent tools only.`,
      body: `Scheduled run at ${stamp}.`,
    };
  }

  private shouldRun(
    cron: string,
    lastRun: Date | null,
    now: Date,
    timezone: string,
  ): boolean {
    const parts = cron.trim().split(/\s+/);
    if (parts.length < 5) return false;

    const [minPart, hourPart] = parts;
    const local = this.zonedParts(now, timezone);

    // Once per local clock minute
    if (cron.trim() === '* * * * *') {
      return !this.alreadyRanThisLocalMinute(lastRun, now, timezone);
    }

    if (minPart === '0' && hourPart === '*') {
      if (local.minute !== 0) return false;
      return !this.alreadyRanThisLocalMinute(lastRun, now, timezone);
    }

    const wantMinute = Number(minPart);
    const wantHour = Number(hourPart);
    if (Number.isNaN(wantMinute) || Number.isNaN(wantHour)) {
      if (!lastRun) return false;
      return now.getTime() - lastRun.getTime() >= 300_000;
    }

    if (local.hour !== wantHour || local.minute !== wantMinute) {
      return false;
    }

    return !this.alreadyRanThisLocalMinute(lastRun, now, timezone);
  }

  private alreadyRanThisLocalMinute(
    lastRun: Date | null,
    now: Date,
    timezone: string,
  ): boolean {
    if (!lastRun) return false;
    const a = this.zonedParts(lastRun, timezone);
    const b = this.zonedParts(now, timezone);
    return (
      a.year === b.year &&
      a.month === b.month &&
      a.day === b.day &&
      a.hour === b.hour &&
      a.minute === b.minute
    );
  }

  private zonedParts(date: Date, timeZone: string) {
    const fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    const parts = Object.fromEntries(
      fmt.formatToParts(date).map((p) => [p.type, p.value]),
    );
    return {
      year: Number(parts['year']),
      month: Number(parts['month']),
      day: Number(parts['day']),
      hour: Number(parts['hour']),
      minute: Number(parts['minute']),
    };
  }
}
