import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { PrismaService } from '../prisma/prisma.service';

export interface ChatMemoryMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

interface MemoryFile {
  sessions: Record<
    string,
    {
      messages: ChatMemoryMessage[];
      updatedAt: string;
    }
  >;
}

/**
 * n8n-style Window Buffer Memory.
 * Primary store: PostgreSQL (`ChatMemorySession`).
 * Fallback: local JSON file when DB is offline.
 */
@Injectable()
export class ChatMemoryService {
  private readonly logger = new Logger(ChatMemoryService.name);
  private readonly filePath = join(
    __dirname,
    '..',
    '..',
    '..',
    'data',
    'chat-memory.json',
  );

  constructor(private readonly prisma: PrismaService) {}

  async getHistory(sessionKey: string): Promise<ChatMemoryMessage[]> {
    if (!sessionKey.trim()) return [];

    if (await this.dbReady()) {
      try {
        const row = await this.prisma.chatMemorySession.findUnique({
          where: { sessionKey },
        });
        return this.parseMessages(row?.messages);
      } catch (err) {
        this.logger.warn(
          `Postgres memory read failed — file fallback: ${String(err)}`,
        );
      }
    }

    const file = this.readFile();
    return [...(file.sessions[sessionKey]?.messages ?? [])];
  }

  /**
   * Keep the last `windowSize` interactions (user+assistant pairs ≈ 2 messages each).
   */
  trim(
    messages: ChatMemoryMessage[],
    windowSize: number,
  ): ChatMemoryMessage[] {
    const maxPairs = Math.max(1, Math.floor(windowSize) || 10);
    const maxMessages = maxPairs * 2;
    const withoutSystem = messages.filter((m) => m.role !== 'system');
    return withoutSystem.slice(-maxMessages);
  }

  async append(
    sessionKey: string,
    userContent: string,
    assistantContent: string,
    windowSize: number,
  ): Promise<ChatMemoryMessage[]> {
    if (!sessionKey.trim()) {
      return [
        { role: 'user', content: userContent },
        { role: 'assistant', content: assistantContent },
      ];
    }

    const prev = await this.getHistory(sessionKey);
    const next = this.trim(
      [
        ...prev,
        { role: 'user', content: userContent },
        { role: 'assistant', content: assistantContent },
      ],
      windowSize,
    );

    if (await this.dbReady()) {
      try {
        await this.prisma.chatMemorySession.upsert({
          where: { sessionKey },
          create: {
            sessionKey,
            messages: next as unknown as Prisma.InputJsonValue,
          },
          update: {
            messages: next as unknown as Prisma.InputJsonValue,
          },
        });
        await this.pruneOldSessions();
        this.logger.debug(
          `Postgres memory ${sessionKey}: ${next.length} msgs (window=${windowSize})`,
        );
        return next;
      } catch (err) {
        this.logger.warn(
          `Postgres memory write failed — file fallback: ${String(err)}`,
        );
      }
    }

    this.writeFileSession(sessionKey, next);
    return next;
  }

  async clear(sessionKey: string): Promise<void> {
    if (!sessionKey.trim()) return;

    if (await this.dbReady()) {
      try {
        await this.prisma.chatMemorySession.deleteMany({
          where: { sessionKey },
        });
        this.logger.log(`Cleared Postgres chat memory for ${sessionKey}`);
      } catch (err) {
        this.logger.warn(`Postgres memory clear failed: ${String(err)}`);
      }
    }

    const file = this.readFile();
    if (file.sessions[sessionKey]) {
      delete file.sessions[sessionKey];
      this.writeFile(file);
      this.logger.log(`Cleared file chat memory for ${sessionKey}`);
    }
  }

  private async dbReady(): Promise<boolean> {
    if (this.prisma.isConnected) return true;
    return this.prisma.tryConnect();
  }

  private parseMessages(raw: unknown): ChatMemoryMessage[] {
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (m): m is ChatMemoryMessage =>
          !!m &&
          typeof m === 'object' &&
          (m.role === 'user' ||
            m.role === 'assistant' ||
            m.role === 'system') &&
          typeof m.content === 'string',
      )
      .map((m) => ({ role: m.role, content: m.content }));
  }

  /** Keep latest 200 sessions in Postgres. */
  private async pruneOldSessions(): Promise<void> {
    try {
      const count = await this.prisma.chatMemorySession.count();
      if (count <= 200) return;
      const stale = await this.prisma.chatMemorySession.findMany({
        orderBy: { updatedAt: 'asc' },
        take: count - 200,
        select: { id: true },
      });
      if (stale.length) {
        await this.prisma.chatMemorySession.deleteMany({
          where: { id: { in: stale.map((s) => s.id) } },
        });
      }
    } catch {
      /* ignore prune errors */
    }
  }

  private writeFileSession(
    sessionKey: string,
    messages: ChatMemoryMessage[],
  ): void {
    const file = this.readFile();
    file.sessions[sessionKey] = {
      messages,
      updatedAt: new Date().toISOString(),
    };
    this.writeFile(file);
  }

  private readFile(): MemoryFile {
    try {
      if (!existsSync(this.filePath)) return { sessions: {} };
      const raw = JSON.parse(readFileSync(this.filePath, 'utf-8')) as MemoryFile;
      return { sessions: raw.sessions ?? {} };
    } catch {
      return { sessions: {} };
    }
  }

  private writeFile(data: MemoryFile): void {
    const dir = join(this.filePath, '..');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const keys = Object.keys(data.sessions);
    if (keys.length > 200) {
      const sorted = keys.sort(
        (a, b) =>
          (data.sessions[a]?.updatedAt ?? '').localeCompare(
            data.sessions[b]?.updatedAt ?? '',
          ),
      );
      for (const k of sorted.slice(0, keys.length - 200)) {
        delete data.sessions[k];
      }
    }
    writeFileSync(this.filePath, JSON.stringify(data, null, 2), 'utf-8');
  }
}
