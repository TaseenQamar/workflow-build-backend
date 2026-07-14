import { Module, forwardRef } from '@nestjs/common';
import { N8nController } from './n8n.controller';
import { N8nService } from './n8n.service';
import { N8nConverterService } from './n8n-converter.service';
import { WorkflowModule } from '../workflow/workflow.module';

@Module({
  imports: [forwardRef(() => WorkflowModule)],
  controllers: [N8nController],
  providers: [N8nService, N8nConverterService],
  exports: [N8nService, N8nConverterService],
})
export class N8nModule {}
