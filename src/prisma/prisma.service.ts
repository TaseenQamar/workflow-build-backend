import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  private connected = false;

  get isConnected(): boolean {
    return this.connected;
  }

  async onModuleInit(): Promise<void> {
    await this.tryConnect();
  }

  async tryConnect(): Promise<boolean> {
    try {
      await this.$connect();
      await this.$queryRaw`SELECT 1`;
      this.connected = true;
      console.log('[Prisma] Connected to PostgreSQL');
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(
        `[Prisma] Database unavailable — run: brew services start postgresql@16 && npm run db:setup. ${message}`,
      );
      this.connected = false;
      return false;
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.connected) await this.$disconnect();
  }
}
