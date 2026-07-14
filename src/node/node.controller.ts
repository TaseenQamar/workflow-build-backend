import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { NodeRegistry } from './node.registry';

@ApiTags('nodes')
@Controller('api/nodes')
export class NodeController {
  constructor(private readonly registry: NodeRegistry) {}

  @Get('types')
  @ApiOperation({ summary: 'List available node types' })
  listTypes() {
    return {
      types: this.registry.listTypes().map((type) => ({
        type,
        label: type.charAt(0).toUpperCase() + type.slice(1),
      })),
    };
  }
}
