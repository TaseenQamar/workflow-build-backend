import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ExecutionService } from './execution.service';

@ApiTags('executions')
@Controller('api/executions')
export class ExecutionController {
  constructor(private readonly executionService: ExecutionService) {}

  @Get()
  @ApiOperation({ summary: 'List execution history' })
  findAll(@Query('workflowId') workflowId?: string) {
    return this.executionService.findAll(workflowId);
  }

  @Get('stats')
  @ApiOperation({ summary: 'Execution statistics' })
  stats() {
    return this.executionService.getStats();
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get execution details with node logs' })
  findOne(@Param('id') id: string) {
    return this.executionService.findOne(id);
  }
}
