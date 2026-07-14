import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ExecutionService } from '../execution/execution.service';
import { WorkflowService } from '../workflow/workflow.service';

@Injectable()
export class TriggerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly executionService: ExecutionService,
    private readonly workflowService: WorkflowService,
  ) {}

  async register(workflowId: string, path: string, method = 'POST') {
    await this.workflowService.findOne(workflowId);
    return this.prisma.trigger.upsert({
      where: { path },
      create: { workflowId, type: 'webhook', path, method },
      update: { workflowId, method, active: true },
    });
  }

  async handleWebhook(
    path: string,
    body: Record<string, unknown>,
    async = true,
  ) {
    const trigger = await this.prisma.trigger.findFirst({
      where: { path, active: true },
      include: { workflow: true },
    });

    if (!trigger) {
      throw new NotFoundException(`No active trigger for path: ${path}`);
    }

    return this.executionService.runWorkflow(trigger.workflowId, body, {
      async,
    });
  }

  list() {
    return this.prisma.trigger.findMany({
      include: { workflow: { select: { id: true, name: true } } },
    });
  }
}
