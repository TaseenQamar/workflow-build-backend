import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { ExecutionMode, ExecutionStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { WorkflowService } from '../workflow/workflow.service';
import { ExecutionEngineService } from '../node/engine/execution-engine.service';
import { N8nService } from '../n8n/n8n.service';
import { WORKFLOW_QUEUE, WorkflowJobData } from './execution.processor';
import { WorkflowDefinition } from '../common/types/workflow.types';
import { randomUUID } from 'crypto';
import { WorkflowDefinitionDto } from '../workflow/dto/workflow.dto';

@Injectable()
export class ExecutionService {
  private readonly logger = new Logger(ExecutionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly workflowService: WorkflowService,
    private readonly engine: ExecutionEngineService,
    private readonly n8n: N8nService,
    @InjectQueue(WORKFLOW_QUEUE) private readonly queue: Queue,
  ) {}

  async findAll(workflowId?: string) {
    return this.prisma.execution.findMany({
      where: workflowId ? { workflowId } : undefined,
      orderBy: { startedAt: 'desc' },
      take: 50,
      include: {
        workflow: {
          select: {
            id: true,
            name: true,
            executionMode: true,
            n8nWebhookPath: true,
          },
        },
        _count: { select: { nodeLogs: true } },
      },
    });
  }

  async findOne(id: string) {
    return this.prisma.execution.findUniqueOrThrow({
      where: { id },
      include: {
        workflow: { select: { id: true, name: true, executionMode: true } },
        nodeLogs: { orderBy: { startedAt: 'asc' } },
      },
    });
  }

  async runWorkflow(
    workflowId: string,
    triggerData: Record<string, unknown>,
    options?: { async?: boolean },
  ) {
    const workflow = await this.workflowService.findOne(workflowId);
    const definition = this.workflowService.getDefinition(workflow);
    const engine =
      workflow.executionMode === ExecutionMode.N8N ? 'N8N' : 'LOCAL';

    const execution = await this.prisma.execution.create({
      data: {
        workflowId,
        status: options?.async ? ExecutionStatus.QUEUED : ExecutionStatus.RUNNING,
        triggerData: triggerData as object,
        engine,
      },
    });

    if (options?.async) {
      const jobData: WorkflowJobData = {
        executionId: execution.id,
        workflowId,
        triggerData,
        engine,
      };
      await this.queue.add('execute', jobData, {
        jobId: execution.id,
        removeOnComplete: 100,
        removeOnFail: 50,
      });

      return {
        executionId: execution.id,
        status: ExecutionStatus.QUEUED,
        engine,
        message: 'Workflow queued for background execution',
      };
    }

    if (workflow.executionMode === ExecutionMode.N8N) {
      return this.executeViaN8n(execution.id, workflow, triggerData);
    }

    return this.executeNow(execution.id, workflowId, definition, triggerData);
  }

  async executeDefinition(
    definition: WorkflowDefinitionDto,
    triggerData: Record<string, unknown>,
    options?: {
      workflowId?: string;
      name?: string;
      onNodeEvent?: import('../common/types/workflow.types').ExecutionContext['onNodeEvent'];
    },
  ) {
    const start = Date.now();
    const onNodeEvent = options?.onNodeEvent;

    // Without DB: still run in-memory (Chat works offline from Postgres)
    if (!this.prisma.isConnected) {
      const executionId = randomUUID();
      try {
        const output = await this.engine.execute(
          executionId,
          options?.workflowId ?? 'inline',
          definition as WorkflowDefinition,
          triggerData,
          onNodeEvent,
        );
        return {
          executionId,
          workflowId: options?.workflowId ?? null,
          status: ExecutionStatus.SUCCESS,
          engine: 'LOCAL',
          durationMs: Date.now() - start,
          output,
          persisted: false,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          executionId,
          workflowId: options?.workflowId ?? null,
          status: ExecutionStatus.FAILED,
          engine: 'LOCAL',
          durationMs: Date.now() - start,
          error: message,
          persisted: false,
        };
      }
    }

    // With DB: upsert workflow + create execution + node logs
    let workflowId = options?.workflowId;
    const name = (options?.name ?? 'Untitled Workflow').trim() || 'Untitled Workflow';

    if (workflowId) {
      try {
        await this.prisma.workflow.update({
          where: { id: workflowId },
          data: {
            name,
            definition: definition as object,
            executionMode: ExecutionMode.LOCAL,
          },
        });
      } catch {
        workflowId = undefined;
      }
    }

    if (!workflowId) {
      const created = await this.prisma.workflow.create({
        data: {
          name,
          description: 'Saved from Chat / Run',
          definition: definition as object,
          executionMode: ExecutionMode.LOCAL,
          status: 'DRAFT',
          active: false,
        },
      });
      workflowId = created.id;
    }

    const execution = await this.prisma.execution.create({
      data: {
        workflowId,
        status: ExecutionStatus.RUNNING,
        triggerData: triggerData as object,
        engine: 'LOCAL',
      },
    });

    const result = await this.executeNow(
      execution.id,
      workflowId,
      definition as WorkflowDefinition,
      triggerData,
      onNodeEvent,
    );

    return { ...result, workflowId, persisted: true };
  }

  async executeViaN8n(
    executionId: string,
    workflow: {
      id: string;
      n8nWebhookPath: string | null;
      name: string;
    },
    triggerData: Record<string, unknown>,
  ) {
    const start = Date.now();
    let path = workflow.n8nWebhookPath;

    if (!path) {
      const sync = await this.workflowService.syncToN8n(workflow.id);
      if (sync.synced && 'n8nWebhookPath' in sync) {
        path = sync.n8nWebhookPath ?? null;
      }
    }

    if (!path) {
      const message = 'No n8n webhook path configured';
      await this.prisma.execution.update({
        where: { id: executionId },
        data: {
          status: ExecutionStatus.FAILED,
          error: message,
          finishedAt: new Date(),
          durationMs: Date.now() - start,
        },
      });
      return { executionId, status: ExecutionStatus.FAILED, error: message };
    }

    try {
      const output = await this.n8n.triggerWebhook(path, triggerData);
      const durationMs = Date.now() - start;

      await this.prisma.execution.update({
        where: { id: executionId },
        data: {
          status: ExecutionStatus.SUCCESS,
          output: output as object,
          finishedAt: new Date(),
          durationMs,
          engine: 'N8N',
        },
      });

      return {
        executionId,
        status: ExecutionStatus.SUCCESS,
        engine: 'N8N',
        durationMs,
        output,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const durationMs = Date.now() - start;

      await this.prisma.execution.update({
        where: { id: executionId },
        data: {
          status: ExecutionStatus.FAILED,
          error: message,
          finishedAt: new Date(),
          durationMs,
          engine: 'N8N',
        },
      });

      return {
        executionId,
        status: ExecutionStatus.FAILED,
        engine: 'N8N',
        durationMs,
        error: message,
      };
    }
  }

  async executeNow(
    executionId: string,
    workflowId: string,
    definition: ReturnType<WorkflowService['getDefinition']>,
    triggerData: Record<string, unknown>,
    onNodeEvent?: import('../common/types/workflow.types').ExecutionContext['onNodeEvent'],
  ) {
    const start = Date.now();

    try {
      const output = await this.engine.execute(
        executionId,
        workflowId,
        definition,
        triggerData,
        onNodeEvent,
      );

      const durationMs = Date.now() - start;
      await this.prisma.execution.update({
        where: { id: executionId },
        data: {
          status: ExecutionStatus.SUCCESS,
          output: output as object,
          finishedAt: new Date(),
          durationMs,
          engine: 'LOCAL',
        },
      });

      return {
        executionId,
        status: ExecutionStatus.SUCCESS,
        engine: 'LOCAL',
        durationMs,
        output,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const durationMs = Date.now() - start;
      const partial =
        err &&
        typeof err === 'object' &&
        'output' in err &&
        (err as { output?: Record<string, unknown> }).output
          ? (err as { output: Record<string, unknown> }).output
          : undefined;

      await this.prisma.execution.update({
        where: { id: executionId },
        data: {
          status: ExecutionStatus.FAILED,
          error: message,
          finishedAt: new Date(),
          durationMs,
          engine: 'LOCAL',
          ...(partial ? { output: partial as object } : {}),
        },
      });

      this.logger.error(`Execution ${executionId} failed: ${message}`);

      return {
        executionId,
        status: ExecutionStatus.FAILED,
        engine: 'LOCAL',
        durationMs,
        error: message,
        ...(partial ? { output: partial } : {}),
      };
    }
  }

  async getStats() {
    const [total, success, failed, running, n8nRuns, localRuns] =
      await Promise.all([
        this.prisma.execution.count(),
        this.prisma.execution.count({
          where: { status: ExecutionStatus.SUCCESS },
        }),
        this.prisma.execution.count({
          where: { status: ExecutionStatus.FAILED },
        }),
        this.prisma.execution.count({
          where: {
            status: { in: [ExecutionStatus.RUNNING, ExecutionStatus.QUEUED] },
          },
        }),
        this.prisma.execution.count({ where: { engine: 'N8N' } }),
        this.prisma.execution.count({ where: { engine: 'LOCAL' } }),
      ]);

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const todayCount = await this.prisma.execution.count({
      where: { startedAt: { gte: today } },
    });

    let n8nHealth = { connected: false };
    try {
      n8nHealth = await this.n8n.checkHealth();
    } catch {
      /* ignore */
    }

    return {
      total,
      success,
      failed,
      running,
      todayCount,
      n8nRuns,
      localRuns,
      n8nConnected: n8nHealth.connected,
      successRate: total > 0 ? ((success / total) * 100).toFixed(1) : '0',
    };
  }
}
