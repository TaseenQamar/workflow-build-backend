import { Injectable, Logger } from '@nestjs/common';
import { NodeExecutionStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { NodeRegistry } from '../node.registry';
import {
  ExecutionContext,
  WorkflowConnection,
  WorkflowDefinition,
  WorkflowNode,
  isConfigNodeType,
} from '../../common/types/workflow.types';

@Injectable()
export class ExecutionEngineService {
  private readonly logger = new Logger(ExecutionEngineService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: NodeRegistry,
  ) {}

  async execute(
    executionId: string,
    workflowId: string,
    definition: WorkflowDefinition,
    triggerData: Record<string, unknown>,
    onNodeEvent?: ExecutionContext['onNodeEvent'],
  ): Promise<Record<string, unknown>> {
    const startNode = this.findStartNode(definition);
    if (!startNode) {
      throw new Error('No start node found in workflow');
    }

    const context: ExecutionContext = {
      executionId,
      workflowId,
      data: triggerData,
      variables: {},
      definition,
      onNodeEvent,
    };

    let currentNode: WorkflowNode | null = startNode;
    let lastOutput = triggerData;

    while (currentNode) {
      if (isConfigNodeType(currentNode.type)) {
        currentNode = this.findNextNode(definition, currentNode);
        continue;
      }

      const nodeStart = Date.now();
      const logId = await this.startNodeLog(
        executionId,
        currentNode,
        context.data,
      );

      try {
        const handler = this.registry.get(currentNode.type);
        if (!handler) {
          throw new Error(`Unknown node type: ${currentNode.type}`);
        }

        this.logger.log(
          `Executing node ${currentNode.label} (${currentNode.type})`,
        );

        context.onNodeEvent?.({
          type: 'node_start',
          nodeId: currentNode.id,
          nodeType: currentNode.type,
          nodeLabel: currentNode.label,
        });

        const result = await handler.execute(currentNode, context);
        const durationMs = Date.now() - nodeStart;

        // Always keep latest output (needed when agent soft-fails a social tool)
        if (result.output && typeof result.output === 'object') {
          context.data = result.output;
          lastOutput = result.output;
        }

        if (result.error) {
          await this.finishNodeLog(logId, {
            status: NodeExecutionStatus.FAILED,
            error: result.error,
            output: lastOutput as object,
            durationMs,
          });
          context.onNodeEvent?.({
            type: 'node_error',
            nodeId: currentNode.id,
            nodeType: currentNode.type,
            nodeLabel: currentNode.label,
            error: result.error,
          });
          const err = new Error(result.error) as Error & {
            output?: Record<string, unknown>;
          };
          err.output = lastOutput;
          throw err;
        }

        await this.finishNodeLog(logId, {
          status: NodeExecutionStatus.SUCCESS,
          output: result.output as object,
          durationMs,
        });

        context.onNodeEvent?.({
          type: 'node_success',
          nodeId: currentNode.id,
          nodeType: currentNode.type,
          nodeLabel: currentNode.label,
        });

        currentNode = this.findNextNode(
          definition,
          currentNode,
          result.branch,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const partial =
          err &&
          typeof err === 'object' &&
          'output' in err &&
          (err as { output?: Record<string, unknown> }).output
            ? (err as { output: Record<string, unknown> }).output
            : undefined;
        await this.finishNodeLog(logId, {
          status: NodeExecutionStatus.FAILED,
          error: message,
          durationMs: Date.now() - nodeStart,
          ...(partial ? { output: partial as object } : {}),
        });
        if (currentNode) {
          context.onNodeEvent?.({
            type: 'node_error',
            nodeId: currentNode.id,
            nodeType: currentNode.type,
            nodeLabel: currentNode.label,
            error: message,
          });
        }
        if (partial) {
          const wrapped = new Error(message) as Error & {
            output?: Record<string, unknown>;
          };
          wrapped.output = partial;
          throw wrapped;
        }
        throw err;
      }
    }

    return lastOutput;
  }

  private async startNodeLog(
    executionId: string,
    node: WorkflowNode,
    input: Record<string, unknown>,
  ): Promise<string | null> {
    if (!this.prisma.isConnected) return null;

    const log = await this.prisma.nodeExecutionLog.create({
      data: {
        executionId,
        nodeId: node.id,
        nodeType: node.type,
        nodeLabel: node.label,
        status: NodeExecutionStatus.RUNNING,
        input: input as object,
      },
    });
    return log.id;
  }

  private async finishNodeLog(
    logId: string | null,
    data: {
      status: NodeExecutionStatus;
      durationMs: number;
      output?: object;
      error?: string;
    },
  ): Promise<void> {
    if (!logId || !this.prisma.isConnected) return;

    await this.prisma.nodeExecutionLog.update({
      where: { id: logId },
      data: {
        status: data.status,
        output: data.output,
        error: data.error,
        durationMs: data.durationMs,
        finishedAt: new Date(),
      },
    });
  }

  private findStartNode(definition: WorkflowDefinition): WorkflowNode | null {
    const flowTargets = new Set(
      definition.connections
        .filter((c) => c.kind !== 'config')
        .map((c) => c.to),
    );
    const trigger = definition.nodes.find(
      (n) =>
        !isConfigNodeType(n.type) &&
        (['webhook', 'chat_trigger', 'schedule', 'manual_trigger', 'rss'].includes(
          n.type,
        ) ||
          !flowTargets.has(n.id)),
    );
    return trigger ?? definition.nodes.find((n) => !isConfigNodeType(n.type)) ?? null;
  }

  private findNextNode(
    definition: WorkflowDefinition,
    current: WorkflowNode,
    branch?: string,
  ): WorkflowNode | null {
    const flowConnections = definition.connections.filter(
      (c) => c.kind !== 'config',
    );
    const fromHere = flowConnections.filter((c) => c.from === current.id);

    // User wires exist: follow ONLY those. Do not auto-jump by position.
    if (flowConnections.length > 0) {
      if (!fromHere.length) {
        this.logger.log(
          `Node ${current.label} has no outgoing flow wire — chain ends`,
        );
        return null;
      }

      let conn: WorkflowConnection;
      if (branch && fromHere.length > 1) {
        conn =
          fromHere.find((c) => (c.output ?? 'main') === branch) ??
          fromHere.find((c) => c.output === 'true' && branch === 'true') ??
          fromHere[0];
      } else {
        conn =
          fromHere.find((c) => (c.output ?? 'main') === 'main') ?? fromHere[0];
      }

      const next = definition.nodes.find((n) => n.id === conn.to) ?? null;
      if (next) {
        this.logger.log(
          `Wire: ${current.label} --[${conn.output ?? 'main'}]→ ${next.label}`,
        );
      }
      return next;
    }

    // No flow wires at all: left→right fallback for simple unlinked canvas
    return this.autoChainNext(definition, current);
  }

  private autoChainNext(
    definition: WorkflowDefinition,
    current: WorkflowNode,
  ): WorkflowNode | null {
    const sorted = [...definition.nodes]
      .filter((n) => !isConfigNodeType(n.type))
      .sort((a, b) => a.position.x - b.position.x || a.position.y - b.position.y);
    const idx = sorted.findIndex((n) => n.id === current.id);
    return idx >= 0 && idx < sorted.length - 1 ? sorted[idx + 1] : null;
  }
}
