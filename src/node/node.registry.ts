import { Injectable } from '@nestjs/common';
import { NodeHandler, NodeType } from '../common/types/workflow.types';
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
import { GoogleSheetsHandler } from './handlers/google-sheets.handler';
import { CodeHandler } from './handlers/code.handler';
import {
  AggregateHandler,
  CryptoHandler,
  DateTimeHandler,
  DiscordHandler,
  FilterHandler,
  GraphqlHandler,
  HtmlExtractHandler,
  ManualTriggerHandler,
  MergeHandler,
  NoopHandler,
  PostgresHandler,
  RespondWebhookHandler,
  RssHandler,
  SchedulePassHandler,
  SetHandler,
  SplitOutHandler,
  StopAndErrorHandler,
  SwitchHandler,
  TelegramHandler,
} from './handlers/extra-nodes.handlers';
import {
  FacebookHandler,
  InstagramHandler,
  LinkedInHandler,
  WhatsAppHandler,
  TwitterHandler,
} from './handlers/social-nodes.handlers';
import { TikTokHandler } from './handlers/tiktok.handler';
import { YoutubeHandler } from './handlers/youtube.handler';

@Injectable()
export class NodeRegistry {
  private readonly handlers = new Map<NodeType, NodeHandler>();

  constructor(
    webhook: WebhookHandler,
    chatTrigger: ChatTriggerHandler,
    http: HttpHandler,
    ai: AiHandler,
    aiAgent: AiAgentHandler,
    chatModel: ChatModelHandler,
    memory: MemoryHandler,
    tool: ToolHandler,
    email: EmailHandler,
    slack: SlackHandler,
    condition: ConditionHandler,
    delay: DelayHandler,
    n8n: N8nHandler,
    code: CodeHandler,
    spreadsheet: SpreadsheetHandler,
    googleSheets: GoogleSheetsHandler,
    manualTrigger: ManualTriggerHandler,
    schedulePass: SchedulePassHandler,
    set: SetHandler,
    filter: FilterHandler,
    merge: MergeHandler,
    splitOut: SplitOutHandler,
    aggregate: AggregateHandler,
    noop: NoopHandler,
    stopAndError: StopAndErrorHandler,
    switchHandler: SwitchHandler,
    respondWebhook: RespondWebhookHandler,
    discord: DiscordHandler,
    telegram: TelegramHandler,
    graphql: GraphqlHandler,
    dateTime: DateTimeHandler,
    crypto: CryptoHandler,
    html: HtmlExtractHandler,
    rss: RssHandler,
    postgres: PostgresHandler,
    facebook: FacebookHandler,
    instagram: InstagramHandler,
    linkedin: LinkedInHandler,
    whatsapp: WhatsAppHandler,
    twitter: TwitterHandler,
    tiktok: TikTokHandler,
    youtube: YoutubeHandler,
  ) {
    for (const handler of [
      webhook,
      chatTrigger,
      http,
      ai,
      aiAgent,
      chatModel,
      memory,
      tool,
      email,
      slack,
      condition,
      delay,
      n8n,
      code,
      spreadsheet,
      googleSheets,
      manualTrigger,
      schedulePass,
      set,
      filter,
      merge,
      splitOut,
      aggregate,
      noop,
      stopAndError,
      switchHandler,
      respondWebhook,
      discord,
      telegram,
      graphql,
      dateTime,
      crypto,
      html,
      rss,
      postgres,
      facebook,
      instagram,
      linkedin,
      whatsapp,
      twitter,
      tiktok,
      youtube,
    ]) {
      this.handlers.set(handler.type, handler);
    }
  }

  get(type: string): NodeHandler | undefined {
    return this.handlers.get(type as NodeType);
  }

  listTypes(): string[] {
    return [...this.handlers.keys()];
  }
}
