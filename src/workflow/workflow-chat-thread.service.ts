import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export type UiChatMessage = {
  id: string;
  role: 'user' | 'assistant' | 'error';
  text: string;
  at?: string;
};

@Injectable()
export class WorkflowChatThreadService {
  private readonly logger = new Logger(WorkflowChatThreadService.name);

  constructor(private readonly prisma: PrismaService) {}

  private async dbReady(): Promise<boolean> {
    if (this.prisma.isConnected) return true;
    return this.prisma.tryConnect();
  }

  async list(workflowId: string) {
    if (!(await this.dbReady())) return [];
    const rows = await this.prisma.workflowChatThread.findMany({
      where: { workflowId },
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true,
        title: true,
        updatedAt: true,
        createdAt: true,
        messages: true,
      },
    });
    return rows.map((r) => {
      const msgs = this.parseMessages(r.messages);
      const last = msgs[msgs.length - 1];
      return {
        id: r.id,
        title: r.title,
        updatedAt: r.updatedAt,
        createdAt: r.createdAt,
        preview: last?.text?.slice(0, 80) ?? '',
        messageCount: msgs.length,
      };
    });
  }

  async get(workflowId: string, chatId: string) {
    if (!(await this.dbReady())) {
      throw new NotFoundException('Database offline');
    }
    const row = await this.prisma.workflowChatThread.findFirst({
      where: { id: chatId, workflowId },
    });
    if (!row) throw new NotFoundException('Chat not found');
    return {
      id: row.id,
      title: row.title,
      messages: this.parseMessages(row.messages),
      updatedAt: row.updatedAt,
      createdAt: row.createdAt,
      sessionKey: this.sessionKey(workflowId, row.id),
    };
  }

  async create(
    workflowId: string,
    opts?: { title?: string; messages?: UiChatMessage[] },
  ) {
    if (!(await this.dbReady())) {
      throw new NotFoundException('Database offline — cannot save chat');
    }
    // Ensure workflow exists
    await this.prisma.workflow.findUniqueOrThrow({ where: { id: workflowId } });
    const title = (opts?.title ?? 'New chat').trim() || 'New chat';
    const messages = opts?.messages ?? [];
    const row = await this.prisma.workflowChatThread.create({
      data: {
        workflowId,
        title,
        messages: messages as unknown as Prisma.InputJsonValue,
      },
    });
    this.logger.log(`Chat thread created ${row.id} for workflow ${workflowId}`);
    return {
      id: row.id,
      title: row.title,
      messages,
      updatedAt: row.updatedAt,
      createdAt: row.createdAt,
      sessionKey: this.sessionKey(workflowId, row.id),
    };
  }

  async save(
    workflowId: string,
    chatId: string,
    body: { title?: string; messages?: UiChatMessage[] },
  ) {
    if (!(await this.dbReady())) {
      throw new NotFoundException('Database offline');
    }
    const existing = await this.prisma.workflowChatThread.findFirst({
      where: { id: chatId, workflowId },
    });
    if (!existing) throw new NotFoundException('Chat not found');

    let title = body.title?.trim();
    const messages = body.messages;
    if (!title && messages?.length) {
      const firstUser = messages.find((m) => m.role === 'user');
      if (firstUser?.text) {
        title = firstUser.text.slice(0, 48).trim() || existing.title;
      }
    }

    const row = await this.prisma.workflowChatThread.update({
      where: { id: chatId },
      data: {
        ...(title ? { title } : {}),
        ...(messages
          ? { messages: messages as unknown as Prisma.InputJsonValue }
          : {}),
      },
    });
    return {
      id: row.id,
      title: row.title,
      messages: this.parseMessages(row.messages),
      updatedAt: row.updatedAt,
      createdAt: row.createdAt,
      sessionKey: this.sessionKey(workflowId, row.id),
    };
  }

  async remove(workflowId: string, chatId: string) {
    if (!(await this.dbReady())) {
      return { deleted: false };
    }
    const result = await this.prisma.workflowChatThread.deleteMany({
      where: { id: chatId, workflowId },
    });
    return { deleted: result.count > 0 };
  }

  sessionKey(workflowId: string, chatId: string): string {
    return `wf:${workflowId}:t:${chatId}`;
  }

  private parseMessages(raw: unknown): UiChatMessage[] {
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (m): m is UiChatMessage =>
          !!m &&
          typeof m === 'object' &&
          typeof (m as UiChatMessage).id === 'string' &&
          typeof (m as UiChatMessage).text === 'string' &&
          ((m as UiChatMessage).role === 'user' ||
            (m as UiChatMessage).role === 'assistant' ||
            (m as UiChatMessage).role === 'error'),
      )
      .map((m) => ({
        id: m.id,
        role: m.role,
        text: m.text,
        at: typeof m.at === 'string' ? m.at : undefined,
      }));
  }
}
