import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ExecutionMode, Prisma, WorkflowStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { N8nService } from '../n8n/n8n.service';
import { N8nConverterService } from '../n8n/n8n-converter.service';
import {
  CreateWorkflowDto,
  UpdateWorkflowDto,
  WorkflowDefinitionDto,
} from './dto/workflow.dto';
import { WorkflowDefinition } from '../common/types/workflow.types';

@Injectable()
export class WorkflowService {
  private readonly logger = new Logger(WorkflowService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly n8n: N8nService,
    private readonly converter: N8nConverterService,
  ) {}

  async findAll() {
    return this.prisma.workflow.findMany({
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true,
        name: true,
        description: true,
        status: true,
        active: true,
        executionMode: true,
        n8nWorkflowId: true,
        n8nWebhookPath: true,
        version: true,
        createdBy: true,
        createdAt: true,
        updatedAt: true,
        _count: { select: { executions: true } },
      },
    });
  }

  async findOne(id: string) {
    const workflow = await this.prisma.workflow.findUnique({
      where: { id },
      include: { triggers: true, schedules: true },
    });
    if (!workflow) throw new NotFoundException(`Workflow ${id} not found`);
    return workflow;
  }

  async create(dto: CreateWorkflowDto) {
    this.validateDefinition(dto.definition);

    const hasSchedule = dto.definition.nodes.some((n) => n.type === 'schedule');
    // Respect Active checkbox — user can pause schedule posting
    const active = dto.active ?? (hasSchedule ? true : false);

    const workflow = await this.prisma.workflow.create({
      data: {
        name: dto.name,
        description: dto.description,
        definition: dto.definition as unknown as Prisma.InputJsonValue,
        createdBy: dto.createdBy ?? 'system',
        active,
        executionMode: dto.executionMode ?? ExecutionMode.HYBRID,
        status: active ? WorkflowStatus.ACTIVE : WorkflowStatus.DRAFT,
      },
    });

    await this.syncTriggers(workflow.id, dto.definition);
    await this.syncSchedules(workflow.id, dto.definition, active);
    if (active) await this.syncToN8n(workflow.id);

    return this.findOne(workflow.id);
  }

  async update(id: string, dto: UpdateWorkflowDto) {
    const existing = await this.findOne(id);
    if (dto.definition) this.validateDefinition(dto.definition);

    const definition = dto.definition ?? this.getDefinition(existing);
    const hasSchedule = definition.nodes.some((n) => n.type === 'schedule');
    // Respect Active from editor (false = pause cron / stop posting)
    const active =
      dto.active !== undefined
        ? dto.active
        : hasSchedule
          ? existing.active
          : existing.active;

    await this.prisma.workflow.update({
      where: { id },
      data: {
        name: dto.name,
        description: dto.description,
        definition: dto.definition as unknown as Prisma.InputJsonValue,
        version: dto.definition ? { increment: 1 } : undefined,
        status: active ? WorkflowStatus.ACTIVE : dto.status,
        active,
        executionMode: dto.executionMode,
      },
    });

    if (dto.definition) {
      await this.syncTriggers(id, dto.definition);
      await this.syncSchedules(id, dto.definition, active);
    } else if (hasSchedule) {
      await this.syncSchedules(id, definition, active);
    }

    if (active) await this.syncToN8n(id);

    return this.findOne(id);
  }

  async remove(id: string) {
    const workflow = await this.findOne(id);
    if (workflow.n8nWorkflowId) {
      try {
        await this.n8n.deactivateWorkflow(workflow.n8nWorkflowId);
      } catch (err) {
        this.logger.warn(`Could not deactivate n8n workflow: ${err}`);
      }
    }
    return this.prisma.workflow.delete({ where: { id } });
  }

  async syncToN8n(workflowId: string) {
    const workflow = await this.findOne(workflowId);
    const definition = this.getDefinition(workflow);
    const health = await this.n8n.checkHealth();

    if (!health.connected) {
      this.logger.warn('n8n offline — skipping sync');
      return { synced: false, reason: 'n8n offline' };
    }

    try {
      const result = await this.n8n.syncLocalWorkflow(
        workflowId,
        workflow.name,
        definition,
        workflow.n8nWorkflowId,
      );

      await this.prisma.workflow.update({
        where: { id: workflowId },
        data: {
          n8nWorkflowId: result.n8nWorkflowId,
          n8nWebhookPath: result.n8nWebhookPath,
        },
      });

      return { synced: true, ...result };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`n8n sync failed: ${message}`);
      return { synced: false, error: message };
    }
  }

  getDefinition(workflow: { definition: unknown }): WorkflowDefinition {
    return workflow.definition as WorkflowDefinition;
  }

  private async syncTriggers(
    workflowId: string,
    definition: WorkflowDefinitionDto,
  ) {
    const webhookNodes = definition.nodes.filter((n) => n.type === 'webhook');

    for (const node of webhookNodes) {
      const path = String(
        node.data['path'] ?? node.data['webhookPath'] ?? '',
      ).replace(/^\//, '');
      if (!path) continue;

      await this.prisma.trigger.upsert({
        where: { path },
        create: {
          workflowId,
          type: 'webhook',
          path,
          method: String(node.data['method'] ?? 'POST'),
        },
        update: { workflowId, active: true },
      });
    }
  }

  /**
   * When workflow has a Schedule node, register/update DB schedule
   * so Backend cron runner posts at the chosen local time (e.g. 9:00 Asia/Karachi).
   */
  private async syncSchedules(
    workflowId: string,
    definition: WorkflowDefinitionDto,
    active: boolean,
  ) {
    const scheduleNode = definition.nodes.find((n) => n.type === 'schedule');
    if (!scheduleNode) {
      await this.prisma.schedule.updateMany({
        where: { workflowId },
        data: { active: false },
      });
      return;
    }

    const hour = Number(scheduleNode.data['hour'] ?? 9);
    const minute = Number(scheduleNode.data['minute'] ?? 0);
    const timezone = String(
      scheduleNode.data['timezone'] ?? 'Asia/Karachi',
    );
    const interval = String(scheduleNode.data['interval'] ?? '').trim();
    let cron = String(scheduleNode.data['cron'] ?? '').trim();
    // Prefer interval so "every minute" never stays stuck on old daily cron
    if (interval === 'every_minute') cron = '* * * * *';
    else if (interval === 'hourly') cron = '0 * * * *';
    else if (!cron) cron = `${minute} ${hour} * * *`;

    const existing = await this.prisma.schedule.findFirst({
      where: { workflowId },
    });

    if (existing) {
      await this.prisma.schedule.update({
        where: { id: existing.id },
        data: { cron, timezone, active },
      });
    } else {
      await this.prisma.schedule.create({
        data: { workflowId, cron, timezone, active },
      });
    }

    this.logger.log(
      `Schedule synced for ${workflowId}: ${cron} (${timezone}) active=${active}`,
    );
  }

  validateDefinition(definition: WorkflowDefinitionDto): void {
    if (!definition.nodes?.length) {
      throw new BadRequestException('Workflow must have at least one node');
    }

    const ids = new Set(definition.nodes.map((n) => n.id));
    for (const conn of definition.connections ?? []) {
      if (!ids.has(conn.from) || !ids.has(conn.to)) {
        throw new BadRequestException(
          `Invalid connection: ${conn.from} -> ${conn.to}`,
        );
      }
    }

    const hasTrigger = definition.nodes.some((n) =>
      [
        'webhook',
        'chat_trigger',
        'schedule',
        'manual_trigger',
        'manual',
        'rss',
      ].includes(n.type),
    );
    if (!hasTrigger) {
      throw new BadRequestException(
        'Workflow must have at least one trigger node',
      );
    }
  }
}
