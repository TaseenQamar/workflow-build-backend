import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Logger, forwardRef } from '@nestjs/common';
import { Job } from 'bullmq';
import { ExecutionMode, ExecutionStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { WorkflowService } from '../workflow/workflow.service';
import { ExecutionService } from './execution.service';

export const WORKFLOW_QUEUE = 'workflow-execution';

export interface WorkflowJobData {
  executionId: string;
  workflowId: string;
  triggerData: Record<string, unknown>;
  engine?: string;
}

@Processor(WORKFLOW_QUEUE)
export class ExecutionProcessor extends WorkerHost {
  private readonly logger = new Logger(ExecutionProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly workflowService: WorkflowService,
    @Inject(forwardRef(() => ExecutionService))
    private readonly executionService: ExecutionService,
  ) {
    super();
  }

  async process(job: Job<WorkflowJobData>): Promise<void> {
    const { executionId, workflowId, triggerData, engine } = job.data;
    this.logger.log(`Processing job ${job.id} for execution ${executionId}`);

    await this.prisma.execution.update({
      where: { id: executionId },
      data: { status: ExecutionStatus.RUNNING },
    });

    const workflow = await this.workflowService.findOne(workflowId);

    if (engine === 'N8N' || workflow.executionMode === ExecutionMode.N8N) {
      await this.executionService.executeViaN8n(executionId, workflow, triggerData);
      return;
    }

    const definition = this.workflowService.getDefinition(workflow);
    await this.executionService.executeNow(
      executionId,
      workflowId,
      definition,
      triggerData,
    );
  }
}
