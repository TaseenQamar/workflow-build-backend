import { Module } from '@nestjs/common';
import { IntegrationModule } from '../integration/integration.module';
import { N8nModule } from '../n8n/n8n.module';
import { NodeRegistry } from './node.registry';
import { ExecutionEngineService } from './engine/execution-engine.service';
import { WebhookHandler } from './handlers/webhook.handler';
import { ChatTriggerHandler } from './handlers/chat-trigger.handler';
import { HttpHandler } from './handlers/http.handler';
import { AiHandler } from './handlers/ai.handler';
import { AiAgentHandler } from './handlers/ai-agent.handler';
import { ChatModelHandler } from './handlers/chat-model.handler';
import { MemoryHandler } from './handlers/memory.handler';
import { ToolHandler } from './handlers/tool.handler';
import { EmailHandler } from './handlers/email.handler';
import { SlackHandler } from './handlers/slack.handler';
import { ConditionHandler } from './handlers/condition.handler';
import { DelayHandler } from './handlers/delay.handler';
import { N8nHandler } from './handlers/n8n.handler';
import { SpreadsheetHandler } from './handlers/spreadsheet.handler';
import { CodeHandler } from './handlers/code.handler';
import { NodeController } from './node.controller';

@Module({
  imports: [IntegrationModule, N8nModule],
  controllers: [NodeController],
  providers: [
    NodeRegistry,
    ExecutionEngineService,
    WebhookHandler,
    ChatTriggerHandler,
    HttpHandler,
    AiHandler,
    AiAgentHandler,
    ChatModelHandler,
    MemoryHandler,
    ToolHandler,
    EmailHandler,
    SlackHandler,
    ConditionHandler,
    DelayHandler,
    N8nHandler,
    CodeHandler,
    SpreadsheetHandler,
  ],
  exports: [NodeRegistry, ExecutionEngineService],
})
export class NodeModule {}
