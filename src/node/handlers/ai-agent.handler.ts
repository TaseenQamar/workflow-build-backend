import { Injectable, Logger } from '@nestjs/common';
import { OpenAiProvider, OpenAiChatMessage, OpenAiToolDef, OpenAiToolCall } from '../../integration/providers/openai.provider';
import { GeminiProvider } from '../../integration/providers/gemini.provider';
import { IntegrationService } from '../../integration/integration.service';
import { ChatMemoryService } from '../../memory/chat-memory.service';
import { interpolateTemplate } from '../../common/utils/interpolate';
import {
  AiProviderName,
  getProviderPreset,
} from '../../integration/llm-provider.catalog';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowConnection,
  WorkflowNode,
} from '../../common/types/workflow.types';
import { GoogleSheetsHandler } from './google-sheets.handler';
import { EmailHandler } from './email.handler';
import { SlackHandler } from './slack.handler';
import {
  CLUSTER_VALLEY_AGENT_GUIDE,
  buildLiveWorkflowContext,
} from '../../agent/project-knowledge';

/**
 * n8n-style Tools Agent:
 * Chat Model + Memory + Tools (Google Sheets / Email / …) attach via config ports.
 * Agent decides which tool to call; tools run, then Agent replies.
 */
@Injectable()
export class AiAgentHandler implements NodeHandler {
  readonly type = 'ai_agent' as const;
  private readonly logger = new Logger(AiAgentHandler.name);

  constructor(
    private readonly openai: OpenAiProvider,
    private readonly gemini: GeminiProvider,
    private readonly integrations: IntegrationService,
    private readonly memoryStore: ChatMemoryService,
    private readonly sheetsTool: GoogleSheetsHandler,
    private readonly emailTool: EmailHandler,
    private readonly slackTool: SlackHandler,
  ) {}

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const definition = context.definition;
    if (!definition) {
      return { output: context.data, error: 'AI Agent missing workflow definition' };
    }

    const attached = this.resolveAttachments(
      definition.connections,
      definition.nodes,
      node.id,
    );
    const chatModel = attached.chatModel?.data ?? {};
    const memory = attached.memory?.data ?? {};
    const toolNodes = attached.tools;
    const memoryAttached = !!attached.memory;

    const defaultProvider = this.integrations.getDefaultAiProvider();
    const provider = defaultProvider;
    const preset = getProviderPreset(provider);
    const attachedModel = String(chatModel['model'] ?? '').trim();
    const model = attachedModel || preset.defaultModel;

    const instructions = interpolateTemplate(
      String(
        node.data['instructions'] ??
          node.data['prompt'] ??
          'You are a helpful assistant with tools. Use tools when the user asks to change sheets or send email.',
      ),
      context.data,
    );
    const isScheduled =
      context.data['_scheduled'] === true ||
      context.data['triggerType'] === 'schedule';
    // Schedule runs: Agent right-panel "Schedule Prompt" is the job (not chat)
    const scheduledPrompt = String(
      node.data['scheduledPrompt'] ?? node.data['schedulePrompt'] ?? '',
    ).trim();
    const userMessage = isScheduled
      ? scheduledPrompt ||
        String(
          context.data['message'] ??
            'Scheduled automation run. Call attached tools now: google_sheets (daily next row) then send_slack (with imagePrompt if present). Do not wait for a chat message.',
        )
      : String(
          context.data['message'] ??
            context.data['body'] ??
            JSON.stringify(context.data),
        );

    const windowSize = Math.max(
      1,
      Number(memory['windowSize'] ?? memory['contextWindowLength'] ?? 10) || 10,
    );
    const memoryType = String(memory['memoryType'] ?? 'window_buffer');
    const sessionKeyTemplate = String(
      memory['sessionKey'] ?? memory['sessionId'] ?? '{{sessionId}}',
    );
    const sessionKey =
      interpolateTemplate(sessionKeyTemplate, context.data).trim() ||
      String(context.data['sessionId'] ?? 'default');

    let trimmedHistory: Array<{ role: 'user' | 'assistant'; content: string }> =
      [];
    if (memoryAttached) {
      const fromStore = await this.memoryStore.getHistory(sessionKey);
      const fromTrigger =
        (context.data['_chatHistory'] as Array<{
          role: string;
          content: string;
        }>) ?? [];
      const rawHistory =
        fromStore.length > 0
          ? fromStore
              .filter((m) => m.role === 'user' || m.role === 'assistant')
              .map((m) => ({
                role: m.role as 'user' | 'assistant',
                content: m.content,
              }))
          : fromTrigger
              .filter(
                (m) =>
                  (m.role === 'user' || m.role === 'assistant') &&
                  typeof m.content === 'string',
              )
              .map((m) => ({
                role: m.role as 'user' | 'assistant',
                content: m.content,
              }));
      trimmedHistory = this.memoryStore
        .trim(rawHistory, windowSize)
        .filter((m) => m.role === 'user' || m.role === 'assistant')
        .map((m) => ({
          role: m.role as 'user' | 'assistant',
          content: m.content,
        }));
    }

    const toolDefs = this.buildToolDefs(toolNodes);
    const toolMap = new Map(
      toolNodes.map((t) => [this.toolFunctionName(t), t]),
    );

    const hasSheetsTool = toolNodes.some((t) => t.type === 'google_sheets');
    const hasEmailTool = toolNodes.some((t) => t.type === 'email');
    const hasSlackTool = toolNodes.some((t) => t.type === 'slack');
    const casualOnly = isScheduled
      ? false
      : this.isCasualChatOnly(userMessage);
    const guideOnly = isScheduled ? false : this.isGuideQuestion(userMessage);
    const noTools = casualOnly || guideOnly;
    const liveWorkflow = buildLiveWorkflowContext(
      {
        nodes: definition.nodes,
        connections: definition.connections,
      },
      {
        workflowName: String(context.data['workflowName'] ?? ''),
        description: String(context.data['workflowDescription'] ?? ''),
      },
    );
    const system = [
      instructions,
      '',
      'You are the Cluster Valley AI assistant for THIS workflow: guide users clearly, then use tools only when they ask for sheet/email/Slack actions.',
      isScheduled
        ? 'SCHEDULED RUN: Use the Schedule Prompt as your job. Call google_sheets first (daily next row), then send_slack with the row text. If the row has an ImagePrompt, pass imagePrompt to send_slack. Do not ask questions.'
        : 'LANGUAGE: Default is English. Reply in English unless the user clearly writes in another language (Urdu / Roman Urdu / Hindi / etc.) — then match that language. Short greetings like hi/hello → English.',
      'When the user asks about the flow/workflow/kaise kaam karta hai: explain the full Chat → Agent → Tools flow using the live workflow section below — immediately, no tools.',
      '',
      CLUSTER_VALLEY_AGENT_GUIDE,
      '',
      liveWorkflow,
      '',
      '--- Tool policy ---',
      isScheduled
        ? 'CRITICAL — scheduled run: call the attached notify tools now (send_slack and/or send_email). Do not reply without tools if Slack/Email are attached.'
        : 'CRITICAL — when to use tools:',
      isScheduled
        ? ''
        : '- Call google_sheets / send_email ONLY when the user clearly asks to change a sheet or send email (e.g. add/update/delete row, send mail).',
      isScheduled
        ? ''
        : '- For greetings and small talk (hi, hello, thanks, ok, bye, kya haal, theek hai) — reply normally and DO NOT call any tool. Never repeat the last sheet update just because it was done earlier.',
      '- Memory of a past sheet change is NOT a reason to run tools again.',
      isScheduled
        ? ''
        : '- For how-to / "what is this" / "kaise kaam karta hai" questions: answer from the product guide + live workflow — usually NO tools.',
      hasSheetsTool && (hasEmailTool || hasSlackTool)
        ? 'After a successful google_sheets WRITE in THIS turn, also notify via send_email and/or send_slack if those tools are attached (auto-send may run).'
        : '',
      'After tools finish, summarize what actually happened in the reply language (English by default, or the user\'s language if they used another).',
      toolDefs.length
        ? `Connected tools: ${toolDefs.map((t) => t.function.name).join(', ')}`
        : 'No tools connected — ask user to wire Google Sheets / Email to the Agent Tool port.',
      casualOnly
        ? 'This message is casual chat only — answer briefly, no tools.'
        : '',
      guideOnly
        ? 'This message is a how-to / product question — explain from the guide + live workflow, no tools.'
        : '',
    ]
      .filter(Boolean)
      .join('\n');

    let messages: OpenAiChatMessage[] = [
      { role: 'system', content: system },
      ...trimmedHistory.map((m) => ({
        role: m.role as 'user' | 'assistant',
        content: m.content,
      })),
      { role: 'user', content: userMessage },
    ];

    const toolRuns: Array<{ name: string; ok: boolean; summary: string }> = [];
    let finalText = '';
    let demoMode = false;
    let usedProvider: string = provider;
    let usedModel = model;
    const maxRounds = 4;
    const chatModelNode = attached.chatModel;
    // Greetings / how-to: do not expose tools
    const activeTools = noTools ? [] : toolDefs;

    if (chatModelNode) {
      context.onNodeEvent?.({
        type: 'node_start',
        nodeId: chatModelNode.id,
        nodeType: chatModelNode.type,
        nodeLabel: chatModelNode.label,
      });
    }

    try {
      for (let round = 0; round < maxRounds; round++) {
        const turn = await this.completeTurn(
          provider,
          model,
          messages,
          system,
          activeTools,
        );
        demoMode = turn.demoMode;
        usedProvider = turn.usedProvider;
        usedModel = turn.usedModel;

        const calls = (turn.tool_calls ?? []).filter((c) => {
          // Extra safety: ignore tool calls on casual / guide messages
          if (noTools) return false;
          return true;
        });
        if (!calls.length) {
          finalText = turn.content || finalText;
          break;
        }

        messages.push({
          role: 'assistant',
          content: turn.content || null,
          tool_calls: calls,
        });

        for (const call of calls) {
          const name = call.function?.name ?? '';
          const toolNode = toolMap.get(name);
          const args = this.safeParseArgs(call.function?.arguments ?? '{}');
          const exec = await this.runAttachedTool(
            toolNode,
            name,
            args,
            context,
            toolRuns,
          );
          // Hard-stop automation if a tool fails (user wants fail-at-node)
          if (!exec.ok) {
            if (chatModelNode) {
              context.onNodeEvent?.({
                type: 'node_error',
                nodeId: chatModelNode.id,
                nodeType: chatModelNode.type,
                nodeLabel: chatModelNode.label,
                error: exec.summary,
              });
            }
            return {
              output: {
                ...context.data,
                ...exec.outputPatch,
                aiResponse: `Tool failed on ${toolNode?.label ?? name}: ${exec.summary}`,
                agent: {
                  provider: usedProvider,
                  model: usedModel,
                  toolRuns,
                  failedTool: name,
                },
              },
              error: `${toolNode?.label ?? name}: ${exec.summary}`,
            };
          }
          context.data = { ...context.data, ...exec.outputPatch };
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            name,
            content: JSON.stringify({
              ok: exec.ok,
              summary: exec.summary,
              result: exec.raw,
            }),
          });
        }

        // After sheet write: auto email + auto slack if those tools are attached
        const autoEmail = await this.maybeAutoNotifyAfterSheets(
          toolNodes,
          'email',
          toolRuns,
          context,
        );
        if (autoEmail) {
          context.data = { ...context.data, ...autoEmail.outputPatch };
          if (!autoEmail.ok) {
            this.logger.warn(
              `Auto email soft-failed (sheet kept): ${autoEmail.summary}`,
            );
          }
        }
        const autoSlack = await this.maybeAutoNotifyAfterSheets(
          toolNodes,
          'slack',
          toolRuns,
          context,
        );
        if (autoSlack) {
          context.data = { ...context.data, ...autoSlack.outputPatch };
          if (!autoSlack.ok) {
            this.logger.warn(
              `Auto Slack soft-failed (sheet kept): ${autoSlack.summary}`,
            );
          }
        }
      }

      // Scheduled run: ensure Sheets (daily row) then Slack/Email even if LLM skipped tools
      if (isScheduled) {
        const ranSheets = toolRuns.some(
          (r) => r.name === 'google_sheets' || r.name.includes('sheet'),
        );
        if (!ranSheets) {
          for (const t of toolNodes) {
            if (t.type !== 'google_sheets') continue;
            const name = this.toolFunctionName(t);
            const exec = await this.runAttachedTool(
              t,
              name,
              { operation: String(t.data['operation'] ?? 'read_next_daily') },
              context,
              toolRuns,
            );
            context.data = { ...context.data, ...exec.outputPatch };
          }
        }
        const ranNotify = toolRuns.some(
          (r) =>
            r.name === 'send_slack' ||
            r.name === 'send_email' ||
            r.name.includes('slack') ||
            r.name.includes('email'),
        );
        if (!ranNotify) {
          for (const t of toolNodes) {
            if (t.type !== 'slack' && t.type !== 'email') continue;
            const name = this.toolFunctionName(t);
            const args: Record<string, unknown> = {};
            const img = String(
              context.data['imagePrompt'] ??
                context.data['slackImagePrompt'] ??
                '',
            ).trim();
            if (t.type === 'slack' && img) {
              args['imagePrompt'] = img;
              args['generateImage'] = true;
            }
            const msg = String(
              context.data['message'] ??
                (context.data['nextPost'] as { message?: string } | undefined)
                  ?.message ??
                '',
            ).trim();
            if (t.type === 'slack' && msg) args['message'] = msg;
            const exec = await this.runAttachedTool(
              t,
              name,
              args,
              context,
              toolRuns,
            );
            context.data = { ...context.data, ...exec.outputPatch };
          }
        }
        if (!finalText.trim() && toolRuns.length) {
          finalText = this.fallbackSummary(toolRuns, userMessage);
        }
      }

      if (chatModelNode) {
        context.onNodeEvent?.({
          type: 'node_success',
          nodeId: chatModelNode.id,
          nodeType: chatModelNode.type,
          nodeLabel: chatModelNode.label,
        });
      }

      if (!finalText) {
        const toolHint = toolRuns.length
          ? `\nTools already run:\n${toolRuns
              .map((r) => `- ${r.ok ? 'ok' : 'fail'} ${r.name}: ${r.summary}`)
              .join('\n')}`
          : '';
        const wrap = await this.completeTurn(
          provider,
          model,
          [
            ...messages,
            {
              role: 'user',
              content:
                'Briefly confirm to the user what the tools did (Urdu/English mix ok). Include sheet + email/Slack status.' +
                toolHint,
            },
          ],
          system,
          [],
        );
        finalText = wrap.content || this.fallbackSummary(toolRuns, userMessage);
        demoMode = wrap.demoMode || demoMode;
      }

      if (!finalText.trim()) {
        finalText = this.fallbackSummary(toolRuns, userMessage);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (chatModelNode) {
        context.onNodeEvent?.({
          type: 'node_error',
          nodeId: chatModelNode.id,
          nodeType: chatModelNode.type,
          nodeLabel: chatModelNode.label,
          error: msg,
        });
      }
      return { output: context.data, error: msg };
    }

    let updatedHistory = [
      ...trimmedHistory,
      { role: 'user' as const, content: userMessage },
      { role: 'assistant' as const, content: finalText },
    ];

    if (memoryAttached && sessionKey) {
      const stored = await this.memoryStore.append(
        sessionKey,
        userMessage,
        finalText,
        windowSize,
      );
      updatedHistory = stored
        .filter((m) => m.role === 'user' || m.role === 'assistant')
        .map((m) => ({
          role: m.role as 'user' | 'assistant',
          content: m.content,
        }));
    }

    const outputKey = String(node.data['outputKey'] ?? 'aiResponse');

    return {
      output: {
        ...context.data,
        [outputKey]: finalText,
        aiResponse: finalText,
        _chatHistory: updatedHistory,
        sessionId: sessionKey,
        agent: {
          provider: usedProvider,
          model: usedModel,
          instructions,
          message: userMessage,
          response: finalText,
          toolsAttached: toolNodes.map((t) => t.type),
          tools: toolNodes.length,
          toolRuns,
          memoryWindow: windowSize,
          memoryType,
          sessionKey,
          memoryTurns: Math.floor(updatedHistory.length / 2),
          demoMode,
          chatModelAttached: !!attached.chatModel,
          memoryAttached,
          style: 'n8n-tools-agent',
        },
      },
    };
  }

  private fallbackSummary(
    runs: Array<{ name: string; ok: boolean; summary: string }>,
    userMessage: string,
  ): string {
    if (!runs.length) {
      return `Got it: "${userMessage.slice(0, 120)}". No tool was attached or called — connect Google Sheets or Email to the Agent Tool port.`;
    }
    return runs.map((r) => `${r.ok ? '✓' : '✗'} ${r.name}: ${r.summary}`).join('\n');
  }

  private async completeTurn(
    provider: AiProviderName,
    model: string,
    messages: OpenAiChatMessage[],
    system: string,
    tools: OpenAiToolDef[],
  ): Promise<{
    content: string;
    tool_calls?: OpenAiToolCall[];
    demoMode: boolean;
    usedProvider: string;
    usedModel: string;
  }> {
    // Gemini: no OpenAI tools API here — prompt + JSON fallback after text
    if (provider === 'gemini') {
      const demoMode = !(await this.gemini.isConfigured());
      const geminiModel = model.startsWith('gemini')
        ? model
        : 'gemini-2.0-flash-lite';
      const flat = messages
        .filter((m) => m.role === 'user' || m.role === 'assistant' || m.role === 'tool')
        .map((m) => `${m.role}: ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content)}`)
        .join('\n');
      const toolHint = tools.length
        ? `\n\nIf you need a tool, reply ONLY with JSON:\n{"tool":"${tools[0].function.name}","args":{...}}\nElse reply normally.`
        : '';
      const response = await this.gemini.complete(flat + toolHint, {
        model: geminiModel,
        system,
      });
      const parsed = this.parseJsonToolCall(response, tools);
      if (parsed) {
        return {
          content: '',
          tool_calls: [parsed],
          demoMode,
          usedProvider: 'gemini',
          usedModel: geminiModel,
        };
      }
      return {
        content: response,
        demoMode,
        usedProvider: 'gemini',
        usedModel: geminiModel,
      };
    }

    const compat = provider;
    const demoMode = !(await this.openai.isConfigured(compat));
    const usedModel = model || getProviderPreset(compat).defaultModel;
    try {
      const result = await this.openai.completeWithTools('', {
        system,
        model: usedModel,
        provider: compat,
        messages,
        tools: tools.length ? tools : undefined,
        tool_choice: tools.length ? 'auto' : undefined,
      });
      return {
        content: result.content,
        tool_calls: result.tool_calls,
        demoMode: result.demoMode || demoMode,
        usedProvider: compat,
        usedModel,
      };
    } catch (err) {
      // Fallback: some models reject tools — ask for JSON tool call
      const label = getProviderPreset(compat).label;
      this.logger.warn(`Tools API failed (${label}): ${err}`);
      const result = await this.openai.completeWithTools('', {
        system:
          system +
          (tools.length
            ? `\nIf you need a tool, reply ONLY JSON: {"tool":"<name>","args":{...}}`
            : ''),
        model: usedModel,
        provider: compat,
        messages,
      });
      const parsed = this.parseJsonToolCall(result.content, tools);
      if (parsed) {
        return {
          content: '',
          tool_calls: [parsed],
          demoMode: result.demoMode || demoMode,
          usedProvider: compat,
          usedModel,
        };
      }
      return {
        content: result.content,
        demoMode: result.demoMode || demoMode,
        usedProvider: compat,
        usedModel,
      };
    }
  }

  private parseJsonToolCall(
    text: string,
    tools: OpenAiToolDef[],
  ): OpenAiToolCall | null {
    if (!text || !tools.length) return null;
    const m = text.match(/\{[\s\S]*"tool"\s*:\s*"[^"]+"[\s\S]*\}/);
    if (!m) return null;
    try {
      const obj = JSON.parse(m[0]) as { tool?: string; args?: Record<string, unknown> };
      const name = String(obj.tool ?? '');
      if (!tools.some((t) => t.function.name === name)) return null;
      return {
        id: `json_${Date.now()}`,
        type: 'function',
        function: {
          name,
          arguments: JSON.stringify(obj.args ?? {}),
        },
      };
    } catch {
      return null;
    }
  }

  private buildToolDefs(toolNodes: WorkflowNode[]): OpenAiToolDef[] {
    return toolNodes.map((n) => {
      const name = this.toolFunctionName(n);
      if (n.type === 'google_sheets') {
        return {
          type: 'function',
          function: {
            name,
            description:
              'Google Sheets tool. Use operation "read" when the user asks to get/show/fetch rows (then Slack can post them). Use append/update/delete ONLY when they clearly ask to change the sheet. Never call for hi/hello/thanks.',
            parameters: {
              type: 'object',
              properties: {
                operation: {
                  type: 'string',
                  enum: [
                    'read',
                    'append',
                    'update_matching',
                    'delete_matching',
                    'read_next_daily',
                  ],
                  description:
                    'read = get rows; read_next_daily = pick one row (use row for 2nd/3rd); append/update/delete = change sheet',
                },
                row: {
                  type: 'number',
                  description:
                    '1-based data row number when user asks for second/third/row 2 etc.',
                },
                lookupColumn: {
                  type: 'string',
                  description: 'Column name to match for update/delete',
                },
                lookupValue: {
                  type: 'string',
                  description: 'Value to match, or * for all non-empty',
                },
                matchMode: {
                  type: 'string',
                  enum: ['first', 'all', 'all_rows'],
                },
                values: {
                  type: 'object',
                  description:
                    'Map of column header → value to write (for append/update)',
                  additionalProperties: { type: 'string' },
                },
              },
              required: ['operation'],
            },
          },
        };
      }
      if (n.type === 'email') {
        const defaultTo = String(n.data['to'] ?? '').trim();
        return {
          type: 'function',
          function: {
            name,
            description:
              'Send an email notification about the automation / sheet result (n8n-style tool). Call this after google_sheets succeeds. Do NOT invent recipient addresses (never use @example.com). Omit to/subject/body to use Email node defaults' +
              (defaultTo ? ` (default to: ${defaultTo})` : '') +
              '.',
            parameters: {
              type: 'object',
              properties: {
                to: {
                  type: 'string',
                  description:
                    'Recipient email — optional if the Email node already has To filled',
                },
                subject: {
                  type: 'string',
                  description:
                    'Optional — defaults to {{emailSubject}} from sheet tool context',
                },
                body: {
                  type: 'string',
                  description:
                    'Optional — defaults to {{emailNotifyBody}} from sheet tool context',
                },
              },
            },
          },
        };
      }
      if (n.type === 'slack') {
        const defaultCh = String(n.data['channel'] ?? '').trim();
        const imageOn =
          String(n.data['generateImage'] ?? '').toLowerCase() === 'true';
        return {
          type: 'function',
          function: {
            name,
            description:
              'Post a Slack channel notification' +
              (imageOn
                ? ' and optionally generate an AI image from imagePrompt then upload it to Slack'
                : ' (optional: pass imagePrompt to generate an image and post it)') +
              '. Call after google_sheets succeeds, when the user asks to notify Slack, or when they ask to generate/post an image to Slack. Omit channel/message to use Slack node defaults' +
              (defaultCh ? ` (default channel: ${defaultCh})` : '') +
              '.',
            parameters: {
              type: 'object',
              properties: {
                channel: {
                  type: 'string',
                  description:
                    'Channel name like #general — optional if Slack node already has channel',
                },
                message: {
                  type: 'string',
                  description:
                    'Optional caption / text — defaults to sheet summary / slackNotifyBody',
                },
                imagePrompt: {
                  type: 'string',
                  description:
                    'Optional. When the user wants an image on Slack, put a clear image-generation prompt here (e.g. "a red sports car at sunset"). The system generates the image with OpenAI and uploads it to Slack.',
                },
                generateImage: {
                  type: 'boolean',
                  description:
                    'Set true when the user asks to generate/post an image to Slack',
                },
              },
            },
          },
        };
      }
      return {
        type: 'function',
        function: {
          name,
          description: `Tool node: ${n.label} (${n.type})`,
          parameters: {
            type: 'object',
            properties: {
              input: { type: 'string' },
            },
          },
        },
      };
    });
  }

  private toolFunctionName(node: WorkflowNode): string {
    const custom = String(node.data['toolName'] ?? '').trim();
    if (custom) return custom.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
    if (node.type === 'google_sheets') return 'google_sheets';
    if (node.type === 'email') return 'send_email';
    if (node.type === 'slack') return 'send_slack';
    return `${node.type}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  }

  private safeParseArgs(raw: string): Record<string, unknown> {
    try {
      const v = JSON.parse(raw || '{}') as unknown;
      return v && typeof v === 'object' && !Array.isArray(v)
        ? (v as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }

  private async runAttachedTool(
    toolNode: WorkflowNode | undefined,
    name: string,
    args: Record<string, unknown>,
    context: ExecutionContext,
    toolRuns: Array<{ name: string; ok: boolean; summary: string }>,
  ): Promise<{
    ok: boolean;
    summary: string;
    raw: unknown;
    outputPatch: Record<string, unknown>;
  }> {
    if (toolNode) {
      context.onNodeEvent?.({
        type: 'node_start',
        nodeId: toolNode.id,
        nodeType: toolNode.type,
        nodeLabel: toolNode.label,
      });
    }
    const exec = await this.executeToolNode(toolNode, args, context);
    toolRuns.push({
      name,
      ok: exec.ok,
      summary: exec.summary,
    });
    if (toolNode) {
      context.onNodeEvent?.({
        type: exec.ok ? 'node_success' : 'node_error',
        nodeId: toolNode.id,
        nodeType: toolNode.type,
        nodeLabel: toolNode.label,
        error: exec.ok ? undefined : exec.summary,
      });
    }
    return exec;
  }

  /**
   * If Sheets wrote successfully and Email/Slack tool is attached but was not called,
   * invoke it with node defaults + sheet notification context.
   */
  private async maybeAutoNotifyAfterSheets(
    toolNodes: WorkflowNode[],
    kind: 'email' | 'slack',
    toolRuns: Array<{ name: string; ok: boolean; summary: string }>,
    context: ExecutionContext,
  ): Promise<{
    ok: boolean;
    summary: string;
    raw: unknown;
    outputPatch: Record<string, unknown>;
  } | null> {
    const notifyNode = toolNodes.find((t) => t.type === kind);
    if (!notifyNode) return null;

    const fn = this.toolFunctionName(notifyNode);
    const already = toolRuns.some(
      (r) =>
        r.name === fn ||
        (kind === 'email' && r.name === 'send_email') ||
        (kind === 'slack' && r.name === 'send_slack'),
    );
    // Slack may have run before Sheets — re-run so Post column can update
    const needsPostMark =
      kind === 'slack' &&
      !!context.data['_sheetMark'] &&
      !(context.data['sheetPostStatus'] as { ok?: boolean } | undefined)?.ok;
    if (already && !needsPostMark) return null;

    const gs = context.data['googleSheets'] as Record<string, unknown> | undefined;
    if (!gs || gs['ok'] === false || gs['skipped'] === true) return null;

    const op = String(gs['operation'] ?? '');
    const notifyOps = new Set([
      'append',
      'update_matching',
      'delete_matching',
      'update',
      'delete',
      'read',
      'read_next_daily',
    ]);
    if (gs['dryRun'] === true || !notifyOps.has(op)) return null;

    this.logger.log(
      `Auto-invoking ${fn} after successful google_sheets (${op})`,
    );

    const args: Record<string, unknown> = {};
    if (kind === 'slack') {
      const body = String(
        context.data['slackNotifyBody'] ??
          context.data['message'] ??
          context.data['sheetSummary'] ??
          '',
      ).trim();
      if (body) args['message'] = body;
      const img = String(
        context.data['imagePrompt'] ?? context.data['slackImagePrompt'] ?? '',
      ).trim();
      if (img) {
        args['imagePrompt'] = img;
        args['generateImage'] = true;
      }
    }
    return this.runAttachedTool(notifyNode, fn, args, context, toolRuns);
  }

  /**
   * How-to / product questions — answer from guide, don't run Sheets/Email.
   */
  private isGuideQuestion(message: string): boolean {
    const text = String(message ?? '').trim();
    if (!text) return false;
    // If they also ask to mutate sheet/email in the same message, allow tools
    if (
      /\b(add|append|update|delete|remove|send\s+email|bhej|likh|row\s+add)\b/i.test(
        text,
      )
    ) {
      return false;
    }
    return /\b(kya\s+(hai|karta|kare|kar\s*sakta)|kaise\s+(kaam|use|ban|chal)|how\s+(do|does|to|can)|what\s+(can|is|does)|explain|guide|help|bat(a|ao)|samjha|workflow|tools?\s+kya|email\s+kaise|sheet\s+kaise|setting)\b/i.test(
      text,
    );
  }

  /**
   * Greetings / acknowledgements — must NOT trigger Sheets or Email tools.
   */
  private isCasualChatOnly(message: string): boolean {
    const text = String(message ?? '').trim();
    if (!text) return true;

    if (
      /^(hi|hii+|hello|hey+|yo|sup|salam|assalamu?\s*alaikum|asalam|ok+|okay|k|thanks|thank\s*you|thx|ty|bye|goodbye|good\s*morning|good\s*night|good\s*evening|hmm+|yes|no|yep|nope|haan|han|nahi|ji|theek|thik|acha|accha|great|cool|nice|wow|lol|haha|👋|🙏)\s*[!.?؟]*$/i.test(
        text,
      )
    ) {
      return true;
    }

    const mentionsWork =
      /\b(sheet|excel|row|rows|column|email|mail|e-mail|slack|append|update|delete|remove|send|google|spreadsheet|notification|notify|image|picture|photo|generate|dall|tasveer|likho|likh|add\s+karo|update\s+karo|bhejo|bhej|row\s+add|nayi\s+row|naya\s+row)\b/i.test(
        text,
      );
    if (mentionsWork) return false;

    // Short chitchat without work keywords
    if (
      text.length <= 48 &&
      /^(kya\s+haal|kais[ea]|kaise\s+ho|how\s+are|what'?s\s+up|whats\s+up|how\s+r\s|sab\s+theek|all\s+good)/i.test(
        text,
      )
    ) {
      return true;
    }

    return false;
  }

  private isUsableRecipient(email: string): boolean {
    const e = (email || '').trim().toLowerCase();
    if (!e.includes('@') || e.includes('{{')) return false;
    if (
      e.endsWith('@example.com') ||
      e.endsWith('@example.org') ||
      e.endsWith('@test.com') ||
      e.startsWith('your_email@') ||
      e.startsWith('user@') ||
      e === 'email@email.com'
    ) {
      return false;
    }
    return true;
  }

  /** True if text is an instruction to post, not the Slack body itself. */
  private isSlackInstructionOnly(text: string): boolean {
    const t = text.trim().toLowerCase();
    if (!t) return true;
    if (t.length > 160) return false;
    return /^(slack\s+pe|send\s+(to\s+)?slack|post\s+(to\s+)?slack|notify\s+(on\s+)?slack|message\s+bhej|bhej\s+do|send\s+message)/i.test(
      t,
    );
  }

  /**
   * Pull the actual Slack body from chat, e.g.
   * - send to slack: Hello team
   * - slack pe ye bhejo "Hello team"
   * - message: Hello team
   */
  private extractSlackMessageFromChat(userMsg: string): string | null {
    const text = userMsg.trim();
    if (!text) return null;

    const quoted = text.match(/["“](.+?)["”]/);
    if (quoted?.[1]?.trim() && quoted[1].trim().length >= 2) {
      return quoted[1].trim();
    }

    const labeled = text.match(
      /(?:message|msg|text|bhejo|bhej|send|post)\s*[:\-–]\s*(.+)$/i,
    );
    if (labeled?.[1]?.trim()) {
      const body = labeled[1].trim();
      if (!this.isSlackInstructionOnly(body) && body.length >= 2) return body;
    }

    const afterSlack = text.match(
      /(?:slack\s*(?:pe|par|ko)?|send\s+to\s+slack|post\s+to\s+slack)\s*[:\-–]?\s*(.+)$/i,
    );
    if (afterSlack?.[1]?.trim()) {
      let body = afterSlack[1].trim();
      body = body.replace(/^(ye|this|message|msg)\s+/i, '').trim();
      if (
        body &&
        !this.isSlackInstructionOnly(body) &&
        !/^(message|msg)\s*bhej/i.test(body) &&
        body.length >= 3
      ) {
        return body;
      }
    }

    return null;
  }

  private async executeToolNode(
    toolNode: WorkflowNode | undefined,
    args: Record<string, unknown>,
    context: ExecutionContext,
  ): Promise<{
    ok: boolean;
    summary: string;
    raw: unknown;
    outputPatch: Record<string, unknown>;
  }> {
    if (!toolNode) {
      return {
        ok: false,
        summary: 'Unknown tool',
        raw: null,
        outputPatch: {},
      };
    }

    const handler =
      toolNode.type === 'google_sheets'
        ? this.sheetsTool
        : toolNode.type === 'email'
          ? this.emailTool
          : toolNode.type === 'slack'
            ? this.slackTool
            : null;
    if (!handler) {
      return {
        ok: false,
        summary: `Tool type "${toolNode.type}" not supported yet — use google_sheets, email, or slack on Tool port`,
        raw: null,
        outputPatch: {},
      };
    }

    // Clone node data + AI args (n8n $fromAI style)
    const data: Record<string, unknown> = {
      ...toolNode.data,
      panelDirect: 'true',
      fromAgentTool: 'true',
      requireAgent: 'false',
    };

    if (toolNode.type === 'google_sheets') {
      const userMsg = String(
        context.data['message'] ?? context.data['body'] ?? '',
      );
      const scheduled =
        context.data['_scheduled'] === true ||
        context.data['triggerType'] === 'schedule';
      const nodeOp = String(toolNode.data['operation'] ?? '')
        .trim()
        .toLowerCase();
      if (
        !scheduled &&
        this.isCasualChatOnly(userMsg) &&
        nodeOp !== 'read_next_daily' &&
        nodeOp !== 'read'
      ) {
        return {
          ok: true,
          summary: 'Skipped sheet tool — message is casual chat (no write).',
          raw: { skipped: true, reason: 'casual_chat' },
          outputPatch: {
            googleSheets: {
              ok: true,
              skipped: true,
              operation: 'skip',
              message: 'Greeting/small talk — sheet not changed.',
            },
          },
        };
      }

      const wantsRead =
        /\b(read|fetch|get\s+\d*\s*rows?|get\s+one\s+row|dikhao|dikha|show\s+(me\s+)?(the\s+)?(sheet|row)|padho|paro|second\s+row|third\s+row|first\s+row|\d+(?:st|nd|rd|th)?\s+row)\b/i.test(
          userMsg,
        ) || /\bget\b.+\brows?\b/i.test(userMsg);
      const wantsSlackPost =
        /\b(slack|post|bhejo|bhej|notify|channel)\b/i.test(userMsg);
      const requestedRow = GoogleSheetsHandler.parseRequestedDataRow(userMsg);

      // Explicit row ("second row") or get+post → read_next_daily queue/pick
      if (requestedRow || (wantsRead && wantsSlackPost)) {
        data['operation'] = 'read_next_daily';
        data['dailyPickMode'] = requestedRow
          ? 'explicit'
          : String(toolNode.data['dailyPickMode'] ?? 'unposted');
        if (requestedRow) {
          data['requestedDataRow'] = requestedRow;
          context.data['requestedDataRow'] = requestedRow;
        }
      } else if (wantsRead) {
        data['operation'] = 'read';
      } else if (nodeOp && nodeOp !== 'auto' && nodeOp !== 'chat') {
        data['operation'] = nodeOp;
      } else if (args['operation']) {
        data['operation'] = String(args['operation']);
      } else if (scheduled) {
        data['operation'] = 'read_next_daily';
        data['dailyPickMode'] = String(
          toolNode.data['dailyPickMode'] ?? 'unposted',
        );
      }
      if (args['row'] != null || args['rowIndex'] != null) {
        const n = Number(args['row'] ?? args['rowIndex']);
        if (n >= 1) {
          data['operation'] = 'read_next_daily';
          data['requestedDataRow'] = n;
          context.data['requestedDataRow'] = n;
        }
      }

      if (args['lookupColumn'])
        data['lookupColumn'] = String(args['lookupColumn']);
      if (args['lookupValue'] !== undefined)
        data['lookupValue'] = String(args['lookupValue']);
      if (args['matchMode']) data['matchMode'] = String(args['matchMode']);
      // Agent chat tools run for real (Dry Run on node is for sidebar preview only)
      data['dryRun'] =
        String(args['dryRun'] ?? 'false') === 'true' ? 'true' : 'false';
      data['requireChatIntent'] = 'false';
      if (args['values'] && typeof args['values'] === 'object') {
        const values = args['values'] as Record<string, string>;
        data['columnMap'] = { ...(data['columnMap'] as object), ...values };
        data['columnsToUpdate'] = Object.keys(values);
      }
    }

    if (toolNode.type === 'email') {
      const nodeTo = String(toolNode.data['to'] ?? '').trim();
      const argTo = args['to'] != null ? String(args['to']).trim() : '';
      // Prefer Email node "To". Ignore LLM placeholders like your_email@example.com
      if (this.isUsableRecipient(argTo) && !this.isUsableRecipient(nodeTo)) {
        data['to'] = argTo;
      } else if (this.isUsableRecipient(nodeTo)) {
        data['to'] = nodeTo;
      } else if (this.isUsableRecipient(argTo)) {
        data['to'] = argTo;
      }
      if (args['subject'] && String(args['subject']).trim()) {
        data['subject'] = String(args['subject']);
      }
      if (args['body'] && String(args['body']).trim()) {
        data['body'] = String(args['body']);
      }
    }

    if (toolNode.type === 'slack') {
      const nodeCh = String(toolNode.data['channel'] ?? '').trim();
      const argCh = args['channel'] != null ? String(args['channel']).trim() : '';
      // Prefer Slack node channel
      if (nodeCh) data['channel'] = nodeCh;
      else if (argCh) data['channel'] = argCh;

      const nodeMsg = String(toolNode.data['message'] ?? '').trim();
      const argMsg = args['message'] != null ? String(args['message']).trim() : '';
      const userMsg = String(
        context.data['message'] ?? context.data['body'] ?? '',
      ).trim();
      const nodeIsAutoTemplate =
        !nodeMsg ||
        nodeMsg === '{{slackNotifyBody}}' ||
        nodeMsg === '{{emailNotifyBody}}' ||
        nodeMsg === '{{aiResponse}}';

      // 1) Fixed text in Slack node Message box wins
      // 2) Else quoted / clear text from chat
      // 3) Else LLM arg (if not a vague instruction)
      // 4) Else leave empty → handler builds sheet/auto summary
      if (!nodeIsAutoTemplate) {
        data['message'] = nodeMsg;
      } else {
        const fromChat = this.extractSlackMessageFromChat(userMsg);
        if (fromChat) {
          data['message'] = fromChat;
        } else if (argMsg && !this.isSlackInstructionOnly(argMsg)) {
          data['message'] = argMsg;
        }
      }

      const argImage =
        args['imagePrompt'] != null ? String(args['imagePrompt']).trim() : '';
      const nodeImage = String(toolNode.data['imagePrompt'] ?? '').trim();
      const imagePrompt = argImage || nodeImage;
      if (imagePrompt) {
        data['imagePrompt'] = imagePrompt;
        context.data['slackImagePrompt'] = imagePrompt;
      }
      const genFlag =
        args['generateImage'] === true ||
        String(args['generateImage'] ?? '').toLowerCase() === 'true' ||
        String(toolNode.data['generateImage'] ?? '').toLowerCase() === 'true' ||
        !!imagePrompt;
      if (genFlag && imagePrompt) {
        data['generateImage'] = 'true';
        context.data['generateImage'] = 'true';
        context.data['_wantSlackImage'] = true;
      }
    }

    const invokeNode: WorkflowNode = { ...toolNode, data };
    try {
      const result = await handler.execute(invokeNode, {
        ...context,
        data: { ...context.data },
      });
      const out = result.output ?? {};
      const gs = out['googleSheets'] as Record<string, unknown> | undefined;
      const email = out['email'] as Record<string, unknown> | undefined;
      const slack = out['slack'] as Record<string, unknown> | undefined;

      // Tool-type-aware summary — do NOT prefer leftover sheetSummary on email/slack tool
      let summary = result.error ?? 'ok';
      if (toolNode.type === 'email' && email && typeof email === 'object') {
        if (email['demoMode'] === true || email['provider'] === 'demo') {
          summary = `Email DEMO (not delivered) → ${String(email['to'] ?? '')}. ${String(email['hint'] ?? 'Configure Settings → Outbound Email')}`;
        } else if (email['skipped'] === true) {
          summary = `Email skipped: ${String(email['reason'] ?? 'no recipient')}`;
        } else if (email['sent'] === true) {
          summary = `Email sent to ${String(email['to'] ?? '')} via ${String(email['provider'] ?? 'mailer')}`;
        } else {
          summary = `Email failed → ${String(email['to'] ?? '')}: ${String(email['error'] ?? email['hint'] ?? 'unknown')}`;
        }
      } else if (toolNode.type === 'slack' && slack && typeof slack === 'object') {
        if (slack['demoMode'] === true || slack['provider'] === 'demo') {
          summary = `Slack DEMO (not delivered) → ${String(slack['channel'] ?? '')}. ${String(slack['hint'] ?? 'Configure Settings → Slack')}`;
        } else if (slack['sent'] === true) {
          summary = slack['imagePosted']
            ? `Slack image posted to ${String(slack['channel'] ?? '')}`
            : `Slack posted to ${String(slack['channel'] ?? '')}`;
        } else {
          summary = `Slack failed → ${String(slack['channel'] ?? '')}: ${String(slack['error'] ?? slack['hint'] ?? 'unknown')}`;
        }
      } else if (toolNode.type === 'google_sheets') {
        summary =
          String(out['sheetSummary'] ?? '') ||
          (gs
            ? `Sheets ${String(gs['operation'] ?? '')}: ${JSON.stringify(gs).slice(0, 280)}`
            : summary);
      } else if (out['sheetSummary']) {
        summary = String(out['sheetSummary']);
      }

      let ok = !result.error;
      if (toolNode.type === 'google_sheets') {
        ok = ok && gs?.['ok'] !== false;
      } else if (toolNode.type === 'email' || toolNode.type === 'slack') {
        // Notify must not kill the run
        ok = !result.error;
      }

      return {
        ok,
        summary,
        raw: { googleSheets: gs, email, slack, error: result.error },
        outputPatch: out,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Tool ${toolNode.type} failed: ${msg}`);
      return { ok: false, summary: msg, raw: { error: msg }, outputPatch: {} };
    }
  }

  private resolveAttachments(
    connections: WorkflowConnection[],
    nodes: WorkflowNode[],
    agentId: string,
  ): {
    chatModel?: WorkflowNode;
    memory?: WorkflowNode;
    tools: WorkflowNode[];
  } {
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    const configConns = connections.filter(
      (c) => c.to === agentId && (c.kind === 'config' || !!c.targetPort),
    );

    let chatModel: WorkflowNode | undefined;
    let memory: WorkflowNode | undefined;
    const tools: WorkflowNode[] = [];

    for (const c of configConns) {
      const source = nodeMap.get(c.from);
      if (!source) continue;
      const port = c.targetPort ?? '';
      if (port === 'chatModel' || source.type === 'chat_model') {
        chatModel = source;
      } else if (port === 'memory' || source.type === 'memory') {
        memory = source;
      } else if (port === 'tool' || source.type === 'tool') {
        // n8n: any node on Tool port (google_sheets, email, …)
        tools.push(source);
      }
    }

    return { chatModel, memory, tools };
  }
}
