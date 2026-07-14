import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { PrismaService } from './prisma/prisma.service';

@ApiTags('health')
@Controller()
export class HealthController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('health')
  @ApiOperation({ summary: 'API health check' })
  async health() {
    let db = this.prisma.isConnected;
    if (!db) {
      db = await this.prisma.tryConnect();
    } else {
      try {
        await this.prisma.$queryRaw`SELECT 1`;
        db = true;
      } catch {
        db = await this.prisma.tryConnect();
      }
    }

    return {
      status: 'ok',
      timestamp: new Date().toISOString(),
      database: db ? 'connected' : 'disconnected',
    };
  }
}
