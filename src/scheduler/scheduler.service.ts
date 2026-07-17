import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { ExecutionService } from '../execution/execution.service';

@Injectable()
export class SchedulerService implements OnModuleInit {
  private readonly logger = new Logger(SchedulerService.name);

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

      this.logger.log(
        `Schedule FIRE: ${schedule.workflow.name} (${schedule.cron} ${schedule.timezone})`,
      );

      try {
        // Sync run — no Bull/Redis. Chat prompt not required.
        await this.executionService.runWorkflow(
          schedule.workflowId,
          this.buildTriggerData(schedule.cron, schedule.timezone, now),
          { async: false },
        );

        await this.prisma.schedule.update({
          where: { id: schedule.id },
          data: { lastRunAt: now },
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error(
          `Schedule failed for ${schedule.workflowId}: ${msg}`,
        );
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
      this.buildTriggerData(schedule.cron, schedule.timezone, now),
      { async: false },
    );

    await this.prisma.schedule.update({
      where: { id: schedule.id },
      data: { lastRunAt: now, active: true },
    });

    return { ok: true, schedule, result };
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
    return {
      _scheduled: true,
      triggerType: 'schedule',
      cron,
      timezone,
      scheduledAt: now.toISOString(),
      // Downstream Slack / Agent — no chat prompt required
      message:
        'Scheduled automation run. Execute the workflow actions now (Slack / Email / tools). Do not wait for a chat message.',
      body: 'Scheduled automation run.',
    };
  }

  /**
   * Supports common crons:
   *  - `M H * * *`  daily at H:M in timezone
   *  - `* * * * *` every minute
   *  - `0 * * * *` hourly
   */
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

    if (cron.trim() === '* * * * *') {
      if (!lastRun) return true;
      return now.getTime() - lastRun.getTime() >= 55_000;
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
