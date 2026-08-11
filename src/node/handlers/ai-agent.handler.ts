import { Injectable, Logger } from '@nestjs/common';
import { OpenAiProvider, OpenAiChatMessage, OpenAiToolDef, OpenAiToolCall } from '../../integration/providers/openai.provider';
import { GeminiProvider } from '../../integration/providers/gemini.provider';
import { IntegrationService } from '../../integration/integration.service';
import { ChatMemoryService } from '../../memory/chat-memory.service';
import { interpolateTemplate } from '../../common/utils/interpolate';
import {
  AiProviderName,
  getProviderPreset,
  isAiProviderName,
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
  FacebookHandler,
  InstagramHandler,
  LinkedInHandler,
  WhatsAppHandler,
  TwitterHandler,
} from './social-nodes.handlers';
import { TikTokHandler } from './tiktok.handler';
import { YoutubeHandler } from './youtube.handler';
import {
  DiscordHandler,
  TelegramHandler,
} from './extra-nodes.handlers';
import { SheetPostMarkService } from '../../integration/sheet-post-mark.service';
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
    private readonly linkedinTool: LinkedInHandler,
    private readonly facebookTool: FacebookHandler,
    private readonly instagramTool: InstagramHandler,
    private readonly whatsappTool: WhatsAppHandler,
    private readonly twitterTool: TwitterHandler,
    private readonly tiktokTool: TikTokHandler,
    private readonly youtubeTool: YoutubeHandler,
    private readonly telegramTool: TelegramHandler,
    private readonly discordTool: DiscordHandler,
    private readonly sheetMark: SheetPostMarkService,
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
    const memoryAttached = !!attached.memory;

    const defaultProvider = this.integrations.getDefaultAiProvider();
    const nodeProviderRaw = String(chatModel['provider'] ?? '').trim();
    const provider: AiProviderName = isAiProviderName(nodeProviderRaw)
      ? nodeProviderRaw
      : defaultProvider;
    const preset = getProviderPreset(provider);
    const attachedModel = String(chatModel['model'] ?? '').trim();
    // Chat path syncs model via applyDefaultProviderToChatModels; cron uses saved
    // definition — coerce invalid model (e.g. gpt-4o-mini on Groq) to provider default.
    let model = attachedModel || preset.defaultModel;
    if (
      preset.models.length &&
      attachedModel &&
      !preset.models.includes(attachedModel) &&
      // allow custom / openrouter / groq ids not in short list when they look provider-native
      !(provider === 'openrouter' && attachedModel.includes('/')) &&
      !(provider === 'groq' && attachedModel.includes('/')) &&
      !(provider === 'ollama') &&
      !(provider === 'custom')
    ) {
      this.logger.warn(
        `Model "${attachedModel}" not valid for ${provider} — using ${preset.defaultModel}`,
      );
      model = preset.defaultModel;
    }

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
    // Only tools wired to AI Agent Tool port (Facebook/Sheets stay on Agent)
    const toolNodes = attached.tools;
    const scheduledPrompt = String(
      node.data['scheduledPrompt'] ?? node.data['schedulePrompt'] ?? '',
    ).trim();
    const userMessage = isScheduled
      ? scheduledPrompt ||
        String(
          context.data['message'] ??
            'Scheduled automation run. Call attached tools now: google_sheets (daily next row) then the attached social tool (linkedin / send_slack / facebook / …) with message + imagePrompt if present. Do not wait for a chat message.',
        )
      : String(
          context.data['message'] ??
            context.data['body'] ??
            JSON.stringify(context.data),
        );
    if (!isScheduled) {
      context.data['_chatUserMessage'] = userMessage;
    }

    const windowSize = Math.max(
      1,
      Number(memory['windowSize'] ?? memory['contextWindowLength'] ?? 10) || 10,
    );
    const memoryType = String(memory['memoryType'] ?? 'window_buffer');
    const sessionKeyTemplate = String(
      memory['sessionKey'] ?? memory['sessionId'] ?? '{{sessionId}}',
    );
    // Cron must NOT reuse chat session memory (token bloat → Groq 413/400)
    const sessionKey = isScheduled
      ? `schedule:${context.workflowId || 'wf'}`
      : interpolateTemplate(sessionKeyTemplate, context.data).trim() ||
        String(context.data['sessionId'] ?? 'default');

    let trimmedHistory: Array<{ role: 'user' | 'assistant'; content: string }> =
      [];
    if (memoryAttached && !isScheduled) {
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
    const casualOnly = isScheduled
      ? false
      : this.isCasualChatOnly(userMessage);
    const guideOnly = isScheduled ? false : this.isGuideQuestion(userMessage);
    const noTools = casualOnly || guideOnly;
    const wantsPost =
      isScheduled || this.wantsSocialPostIntent(userMessage);
    const wantsSheetWork =
      isScheduled ||
      wantsPost ||
      /\b(sheet|excel|row|rows|google|spreadsheet|read|fetch|get\s+row|dikhao|padho|update|append|delete)\b/i.test(
        userMessage,
      );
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
    // Schedule: Agent tools = Sheets only; social nodes run after Agent on the flow
    const workflowDescription = String(
      context.data['workflowDescription'] ?? '',
    ).trim();
    const system = isScheduled
      ? [
          instructions,
          '',
          'SCHEDULED RUN. Your only tool job is google_sheets (next unposted row).',
          'Do NOT call facebook/linkedin/slack as tools — those nodes receive the sheet row AFTER you on the main workflow wire.',
          'Follow the Schedule Prompt. Prefer sheet Message + ImagePrompt. Do not invent captions.',
          scheduledPrompt
            ? `Schedule Prompt (user job):\n${scheduledPrompt}`
            : 'Call google_sheets once for the next unposted row, then stop.',
          workflowDescription
            ? `Workflow description: ${workflowDescription}`
            : '',
          toolDefs.length
            ? `Connected Agent tools: ${toolDefs.map((t) => t.function.name).join(', ')}`
            : 'No tools connected — wire Google Sheets to the AI Agent Tool port.',
          'After tools, reply with a one-line summary of the row loaded.',
        ]
          .filter(Boolean)
          .join('\n')
      : [
          instructions,
          '',
          'You are the Cluster Valley AI assistant for THIS workflow: guide users clearly, then use tools only when they ask for sheet/email/Slack actions.',
          'LANGUAGE: Reply in the SAME language/script the user just used. Roman Urdu → Roman Urdu. Urdu → Urdu. English → English. Hindi → Hindi. Do not switch language. Keep greetings short (1–2 lines). Never dump sheet/API logs into a greeting reply.',
          'When the user asks about the flow/workflow/kaise kaam karta hai: explain Chat → Agent → Sheets tool → Facebook/LinkedIn (next node) — no tools.',
          '',
          CLUSTER_VALLEY_AGENT_GUIDE,
          '',
          liveWorkflow,
          '',
          '--- Tool policy ---',
          'CRITICAL — when to use tools:',
          '- Call google_sheets ONLY when the user clearly asks to read/update a sheet OR post to Facebook/LinkedIn/Slack.',
          '- For greetings (hi, hello, salam, thanks, ok, bye, kya haal) — short friendly reply ONLY. DO NOT call google_sheets. DO NOT post.',
          '- Facebook/LinkedIn are NOT tools — they run after you on the wire only when the user asked to post (or on schedule).',
          '- Memory of a past sheet change is NOT a reason to run tools again.',
          '- For how-to questions: explain from the guide + live workflow — usually NO tools.',
          'After tools finish, summarize in the user\'s language.',
          toolDefs.length
            ? `Connected tools: ${toolDefs.map((t) => t.function.name).join(', ')}`
            : 'No tools connected — wire Google Sheets to the AI Agent Tool port.',
          casualOnly
            ? 'THIS MESSAGE IS CASUAL ONLY — reply briefly in their language. Zero tools. Zero sheet. Zero Facebook.'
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
            const name = c.function?.name ?? '';
            // Groq sometimes invents facebook/send_slack — ignore (social is flow, not tool)
            if (!toolMap.has(name)) {
              this.logger.warn(`Ignoring unknown/hallucinated tool call: ${name}`);
              return false;
            }
            const toolNode = toolMap.get(name);
            // Don't re-call Facebook/LinkedIn after first attempt this run
            if (
              toolNode &&
              [
                'linkedin',
                'facebook',
                'instagram',
                'whatsapp',
                'twitter',
                'tiktok',
                'youtube',
                'telegram',
                'discord',
                'slack',
              ].includes(toolNode.type) &&
              this.platformAttempted(context.data, toolNode.type)
            ) {
              return false;
            }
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
            // Sheets hard-fail; social/notify soft-fail (Post column still written)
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
          for (const social of [
            'linkedin',
            'facebook',
            'instagram',
            'whatsapp',
            'twitter',
            'tiktok',
            'youtube',
            'telegram',
            'discord',
          ] as const) {
            const autoSocial = await this.maybeAutoNotifyAfterSheets(
              toolNodes,
              social,
              toolRuns,
              context,
            );
            if (autoSocial) {
              context.data = { ...context.data, ...autoSocial.outputPatch };
              if (!autoSocial.ok) {
                this.logger.warn(
                  `Auto ${social} soft-failed (sheet kept): ${autoSocial.summary}`,
                );
              }
            }
          }
        }
      } catch (llmErr) {
        const msg = llmErr instanceof Error ? llmErr.message : String(llmErr);
        // Groq invents facebook/send_slack → tool_use_failed. Soft-continue so
        // Agent → Facebook flow can still post the sheet row.
        const toolHallucination =
          /tool_use_failed|not in request\.tools|Failed to call a function/i.test(
            msg,
          );
        if (!isScheduled && !toolHallucination) {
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
        this.logger.warn(
          `${isScheduled ? 'Schedule' : 'Chat'} LLM soft-fail — continuing sheet/Facebook: ${msg.slice(0, 200)}`,
        );
        finalText =
          finalText ||
          `LLM tool hiccup (${msg.slice(0, 100)}). Continuing with attached Sheets → Facebook flow.`;
      }

      // Sheets tool loads the row; Facebook/LinkedIn run AFTER Agent on the main flow
      const hasSheetsToolNow = toolNodes.some((t) => t.type === 'google_sheets');
      const hasSocialTool = toolNodes.some((t) =>
        [
          'linkedin',
          'facebook',
          'instagram',
          'whatsapp',
          'twitter',
          'tiktok',
          'youtube',
          'telegram',
          'discord',
          'slack',
        ].includes(t.type),
      );
      const wantsSocialPost =
        hasSocialTool &&
        !casualOnly &&
        (isScheduled ||
          this.wantsSocialPostIntent(userMessage) ||
          toolRuns.some((r) =>
            /linkedin|facebook|instagram|whatsapp|twitter|tiktok|youtube|telegram|discord|send_slack/i.test(
              r.name,
            ),
          ));
      // Schedule: always load sheet. Chat: only when user asked sheet/post (never on "hi")
      if (
        (isScheduled && hasSheetsToolNow) ||
        (wantsSocialPost && !casualOnly) ||
        (wantsSheetWork && !casualOnly && !guideOnly && hasSheetsToolNow)
      ) {
        if (isScheduled && hasSocialTool) {
          for (const t of toolNodes) {
            if (
              [
                'linkedin',
                'facebook',
                'instagram',
                'whatsapp',
                'twitter',
                'tiktok',
                'youtube',
                'telegram',
                'discord',
                'slack',
              ].includes(t.type)
            ) {
              this.resetSoftSocialAttempt(context, t.type);
            }
          }
        }
        await this.ensureSheetSocialPipeline(toolNodes, toolRuns, context);
        if (!finalText.trim() && toolRuns.length) {
          finalText = this.fallbackSummary(toolRuns, userMessage);
        }
        const markPatch = await this.ensureSheetPostMarked(context);
        if (markPatch) {
          context.data = { ...context.data, ...markPatch };
        }
      }

      // Tell downstream Facebook/LinkedIn (flow wire) whether posting is allowed
      if (casualOnly || guideOnly) {
        delete context.data['nextPost'];
        delete context.data['_sheetMark'];
        context.data['_skipDownstreamSocial'] = true;
        context.data['_allowSocialPost'] = false;
      } else if (wantsPost) {
        context.data['_allowSocialPost'] = true;
        context.data['_skipDownstreamSocial'] = false;
        // Chat brief wins for video topic/language/duration (Urdu, car racing, 10s, …)
        if (
          /tik\s*tok|tiktok|you\s*tube|youtube|shorts|reel|\bvideo\b|motivat|racing|generate|banao|bana\b|urdu|hindi|arabic|english/i.test(
            userMessage,
          )
        ) {
          const chatVideoBrief =
            /car|racing|motivat|urdu|hindi|arabic|english|\d+\s*s|second|reel|generate|banao|voice|awaz/i.test(
              userMessage,
            );
          if (
            chatVideoBrief ||
            !String(context.data['videoPrompt'] ?? '').trim()
          ) {
            context.data['videoPrompt'] = userMessage;
          }
          if (!String(context.data['message'] ?? '').trim()) {
            context.data['message'] = 'AI TikTok video';
          }
        }
      } else {
        // Sheet read-only chat — do not post to Facebook after Agent
        context.data['_skipDownstreamSocial'] = true;
        context.data['_allowSocialPost'] = false;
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
        try {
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
        } catch (wrapErr) {
          this.logger.warn(
            `Agent wrap-up LLM failed: ${wrapErr instanceof Error ? wrapErr.message : wrapErr}`,
          );
          finalText = this.fallbackSummary(toolRuns, userMessage);
        }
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

    // Skip appending memory on scheduled runs (we used empty history)
    if (memoryAttached && sessionKey && !isScheduled) {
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
    const preset = getProviderPreset(compat);
    let usedModel = model || preset.defaultModel;
    const runOnce = async (m: string) =>
      this.openai.completeWithTools('', {
        system,
        model: m,
        provider: compat,
        messages,
        tools: tools.length ? tools : undefined,
        tool_choice: tools.length ? 'auto' : undefined,
      });

    try {
      const result = await runOnce(usedModel);
      return {
        content: result.content,
        tool_calls: result.tool_calls,
        demoMode: result.demoMode || demoMode,
        usedProvider: compat,
        usedModel,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Groq hallucinated a tool not in the list — do not abort the whole agent
      if (
        /tool_use_failed|not in request\.tools|Failed to call a function/i.test(
          msg,
        )
      ) {
        this.logger.warn(
          `Ignoring Groq tool hallucination (continue without that call): ${msg.slice(0, 180)}`,
        );
        return {
          content: '',
          tool_calls: undefined,
          demoMode,
          usedProvider: compat,
          usedModel,
        };
      }
      // Wrong / deprecated model on Groq (e.g. gpt-4o-mini, mixtral) → retry default
      const modelIssue =
        /model|decommission|deprecated|not.?found|invalid|does not exist/i.test(
          msg,
        );
      if (
        modelIssue &&
        preset.defaultModel &&
        usedModel !== preset.defaultModel
      ) {
        this.logger.warn(
          `Model "${usedModel}" failed on ${compat} — retrying ${preset.defaultModel}: ${msg}`,
        );
        usedModel = preset.defaultModel;
        try {
          const result = await runOnce(usedModel);
          return {
            content: result.content,
            tool_calls: result.tool_calls,
            demoMode: result.demoMode || demoMode,
            usedProvider: compat,
            usedModel,
          };
        } catch (retryErr) {
          err = retryErr;
        }
      }
      // Fallback: some models reject tools — ask for JSON tool call
      const label = getProviderPreset(compat).label;
      this.logger.warn(`Tools API failed (${label}): ${err}`);

      // Rate limit / overload → try another configured provider automatically
      if (/429|rate.?limit|too many requests|capacity|overloaded/i.test(msg)) {
        const fallbacks: AiProviderName[] = [
          'gemini',
          'openrouter',
          'openai',
          'ollama',
          'groq',
          'custom',
        ].filter((p) => p !== compat) as AiProviderName[];
        for (const alt of fallbacks) {
          try {
            const ok =
              alt === 'gemini'
                ? await this.gemini.isConfigured()
                : await this.openai.isConfigured(alt);
            if (!ok) continue;
            this.logger.warn(
              `${compat} rate-limited — falling back to ${alt}`,
            );
            const altPreset = getProviderPreset(alt);
            const altModel = altPreset.defaultModel;
            if (alt === 'gemini') {
              return await this.completeTurn(
                'gemini',
                altModel,
                messages,
                system,
                tools,
              );
            }
            const result = await this.openai.completeWithTools('', {
              system,
              model: altModel,
              provider: alt,
              messages,
              tools: tools.length ? tools : undefined,
              tool_choice: tools.length ? 'auto' : undefined,
            });
            return {
              content: result.content,
              tool_calls: result.tool_calls,
              demoMode: result.demoMode || false,
              usedProvider: alt,
              usedModel: altModel,
            };
          } catch (altErr) {
            this.logger.warn(
              `Fallback ${alt} failed: ${
                altErr instanceof Error ? altErr.message : String(altErr)
              }`,
            );
          }
        }
      }

      try {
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
        return {
          content: result.content,
          tool_calls: parsed ? [parsed] : undefined,
          demoMode: result.demoMode || demoMode,
          usedProvider: compat,
          usedModel,
        };
      } catch {
        throw err instanceof Error ? err : new Error(String(err));
      }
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
      if (n.type === 'linkedin') {
        return {
          type: 'function',
          function: {
            name,
            description:
              'Post to LinkedIn (text + optional AI image). Call after google_sheets when the user asks to post on LinkedIn. If the sheet row has ImagePrompt (or the user wants an image), pass imagePrompt — the system generates the image and uploads it to LinkedIn like Slack. Prefer sheet message/imagePrompt from context when available.',
            parameters: {
              type: 'object',
              properties: {
                message: {
                  type: 'string',
                  description:
                    'Caption / post text — prefer the sheet Message column value',
                },
                imagePrompt: {
                  type: 'string',
                  description:
                    'Image generation prompt from sheet ImagePrompt (or user request). Required for image posts when imageUrl is empty.',
                },
                imageUrl: {
                  type: 'string',
                  description:
                    'Optional public HTTPS image URL. If empty, imagePrompt is used to generate an image.',
                },
              },
            },
          },
        };
      }
      if (n.type === 'facebook') {
        return {
          type: 'function',
          function: {
            name,
            description:
              'Post to Facebook Page (text + optional AI image). Call after google_sheets when the user asks to post on Facebook. If the sheet row has ImagePrompt (or the user wants an image), pass imagePrompt — the system generates a public image URL and posts it like LinkedIn. Prefer sheet message/imagePrompt from context when available.',
            parameters: {
              type: 'object',
              properties: {
                message: {
                  type: 'string',
                  description:
                    'Caption / post text — prefer the sheet Message column value',
                },
                imagePrompt: {
                  type: 'string',
                  description:
                    'Image generation prompt from sheet ImagePrompt (or user request). Required for image posts when imageUrl is empty.',
                },
                imageUrl: {
                  type: 'string',
                  description:
                    'Optional public HTTPS image URL. If empty, imagePrompt is used to generate an image.',
                },
                link: {
                  type: 'string',
                  description: 'Optional link for text feed posts',
                },
              },
            },
          },
        };
      }
      if (n.type === 'tiktok') {
        return {
          type: 'function',
          function: {
            name,
            description:
              'Post to TikTok (photo or short video). For “generate AI video and post on TikTok”, pass videoPrompt (and optional message). Call after google_sheets when using a sheet row. videoPrompt generates AI video; imagePrompt is used if video fails (image→vertical MP4).',
            parameters: {
              type: 'object',
              properties: {
                message: {
                  type: 'string',
                  description: 'Caption / title for the TikTok post',
                },
                videoPrompt: {
                  type: 'string',
                  description:
                    'AI video brief. Example: "create a motivate video 10s in Urdu". Include duration and language when the user asks.',
                },
                language: {
                  type: 'string',
                  description: 'Narration language: english, urdu, hindi, arabic',
                },
                durationSec: {
                  type: 'number',
                  description: 'Target video length in seconds (10–30)',
                },
                imagePrompt: {
                  type: 'string',
                  description:
                    'Fallback image prompt if AI video is unavailable',
                },
                imageUrl: {
                  type: 'string',
                  description: 'Optional public HTTPS image URL',
                },
                videoUrl: {
                  type: 'string',
                  description: 'Optional public HTTPS mp4 URL',
                },
              },
            },
          },
        };
      }
      
      if (n.type === 'youtube') {
        return {
          type: 'function',
          function: {
            name,
            description:
              'Upload a YouTube Short (vertical video). For “generate AI video and post on YouTube”, pass videoPrompt (and optional message/title). Call after google_sheets when using a sheet row.',
            parameters: {
              type: 'object',
              properties: {
                message: {
                  type: 'string',
                  description: 'Title / description for the YouTube Short',
                },
                videoPrompt: {
                  type: 'string',
                  description:
                    'AI video brief. Example: "create a motivate video 10s in Urdu". Include duration and language when the user asks.',
                },
                language: {
                  type: 'string',
                  description: 'Narration language: english, urdu, hindi, arabic',
                },
                durationSec: {
                  type: 'number',
                  description: 'Target video length in seconds (10–30)',
                },
                imagePrompt: {
                  type: 'string',
                  description:
                    'Fallback image prompt if AI video is unavailable',
                },
                imageUrl: {
                  type: 'string',
                  description: 'Optional public HTTPS image URL',
                },
                videoUrl: {
                  type: 'string',
                  description: 'Optional public HTTPS mp4 URL',
                },
              },
            },
          },
        };
      }
if (
        n.type === 'instagram' ||
        n.type === 'whatsapp' ||
        n.type === 'twitter' ||
        n.type === 'telegram' ||
        n.type === 'discord'
      ) {
        return {
          type: 'function',
          function: {
            name,
            description: `Post to ${n.label} (caption + optional image). Call after google_sheets. Pass message and imagePrompt from the sheet row when present — image is generated like Slack when ImageUrl is empty.`,
            parameters: {
              type: 'object',
              properties: {
                message: {
                  type: 'string',
                  description: 'Caption / post text from sheet Message',
                },
                imagePrompt: {
                  type: 'string',
                  description:
                    'Image generation prompt from sheet ImagePrompt column',
                },
                imageUrl: {
                  type: 'string',
                  description: 'Optional public HTTPS image URL',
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
   * If Sheets succeeded and Email/Slack/social tool is attached but was not called,
   * invoke it with node defaults + sheet notification context.
   */
  /**
   * If schedule ran sheets + social but Post column never wrote, mark now.
   */
  private async ensureSheetPostMarked(
    context: ExecutionContext,
  ): Promise<Record<string, unknown> | null> {
    const mark = context.data['_sheetMark'] as
      | { spreadsheetId?: string; sheetRow?: number }
      | undefined;
    if (!mark?.spreadsheetId || !mark.sheetRow) return null;

    const existing = context.data['sheetPostStatus'] as
      | { ok?: boolean; status?: string }
      | undefined;
    if (existing?.ok === true && existing.status) return null;

    // Only when a social/notify tool actually ran (avoid marking failed if LinkedIn missing)
    const socialKeys = [
      'linkedin',
      'facebook',
      'instagram',
      'whatsapp',
      'twitter',
      'tiktok',
      'youtube',
      'telegram',
      'discord',
      'slack',
    ] as const;
    const attempted = socialKeys.some((k) => {
      const p = context.data[k];
      return !!p && typeof p === 'object';
    });
    if (!attempted) return null;

    const postedOk = this.inferSocialPostedOk(context.data);
    this.logger.log(
      `Ensuring Post column mark → ${postedOk ? 'success' : 'failed'} (row ${mark.sheetRow})`,
    );
    return this.sheetMark.mark(context, postedOk);
  }

  private inferSocialPostedOk(data: Record<string, unknown>): boolean {
    const keys = [
      'linkedin',
      'facebook',
      'instagram',
      'whatsapp',
      'twitter',
      'tiktok',
      'youtube',
      'telegram',
      'discord',
      'slack',
    ] as const;
    for (const key of keys) {
      const p = data[key] as Record<string, unknown> | undefined;
      if (!p || typeof p !== 'object') continue;
      if (p['posted'] === true || p['sent'] === true || p['ok'] === true) {
        return true;
      }
      if (p['duplicate'] === true) return true;
    }
    return false;
  }

  /**
   * Reliable daily post path: load next sheet row, then post to every attached
   * LinkedIn/Facebook/… tool. Does not depend on the LLM calling tools correctly.
   */
  private async ensureSheetSocialPipeline(
    toolNodes: WorkflowNode[],
    toolRuns: Array<{ name: string; ok: boolean; summary: string }>,
    context: ExecutionContext,
  ): Promise<void> {
    const sheetNodes = toolNodes.filter((t) => t.type === 'google_sheets');
    const socialNodes = toolNodes.filter((t) =>
      [
        'linkedin',
        'facebook',
        'instagram',
        'whatsapp',
        'twitter',
        'tiktok',
        'youtube',
        'telegram',
        'discord',
        'slack',
      ].includes(t.type),
    );
    if (!sheetNodes.length && !socialNodes.length) return;

    const gs = context.data['googleSheets'] as
      | Record<string, unknown>
      | undefined;
    const hasRow =
      !!context.data['_sheetMark'] ||
      (!!context.data['nextPost'] &&
        gs?.['operation'] === 'read_next_daily' &&
        gs?.['ok'] === true &&
        gs?.['skipped'] !== true);

    if (sheetNodes.length && !hasRow) {
      for (const t of sheetNodes) {
        const name = this.toolFunctionName(t);
        this.logger.log(`Pipeline: loading next sheet row via ${name}`);
        const exec = await this.runAttachedTool(
          t,
          name,
          {
            operation: 'read_next_daily',
            dailyPickMode: 'unposted',
          },
          context,
          toolRuns,
        );
        context.data = { ...context.data, ...exec.outputPatch };
      }
    }

    // Prefer sheet caption over schedule/chat instruction text
    const next = context.data['nextPost'] as
      | { message?: string; imagePrompt?: string; imageUrl?: string }
      | undefined;
    const sheetCaption = String(next?.message ?? '').trim();
    if (sheetCaption) {
      context.data['message'] = sheetCaption;
      context.data['body'] = sheetCaption;
    }
    const sheetImg = String(next?.imagePrompt ?? '').trim();
    if (sheetImg) {
      context.data['imagePrompt'] = sheetImg;
      context.data['slackImagePrompt'] = sheetImg;
    } else if (next) {
      // Clear leftover ImagePrompt from a previous row (causes flaky image_required fails)
      delete context.data['imagePrompt'];
      delete context.data['slackImagePrompt'];
      delete context.data['generateImage'];
      delete context.data['_wantSlackImage'];
    }
    const sheetUrl = String(next?.imageUrl ?? '').trim();
    if (/^https:\/\//i.test(sheetUrl)) {
      context.data['imageUrl'] = sheetUrl;
    } else if (next) {
      delete context.data['imageUrl'];
    }

    const postStatus = String(
      (context.data['sheetPostStatus'] as { status?: string } | undefined)
        ?.status ?? '',
    )
      .trim()
      .toLowerCase();
    if (
      postStatus === 'success' ||
      postStatus === 'ok' ||
      postStatus === 'posted'
    ) {
      this.logger.log('Pipeline: Post column already success — skip social');
      return;
    }

    // Need a sheet mark (queue row) before social, unless social-only chat post
    if (!context.data['_sheetMark'] && sheetNodes.length) {
      const gs2 = context.data['googleSheets'] as
        | Record<string, unknown>
        | undefined;
      if (gs2?.['skipped'] === true) {
        this.logger.log(
          `Pipeline: no row to post (${String(gs2['message'] ?? 'skipped')})`,
        );
        return;
      }
    }

    for (const t of socialNodes) {
      if (this.platformPostedOk(context.data, t.type)) {
        this.logger.log(`Pipeline: ${t.type} already posted — skip`);
        continue;
      }
      // Soft-fail from early LLM call (before sheet) — clear and post for real
      this.resetSoftSocialAttempt(context, t.type);
      // Don't spam Facebook/LinkedIn when token/permission already failed this run
      if (this.platformAttempted(context.data, t.type)) {
        this.logger.log(
          `Pipeline: ${t.type} already attempted this run — skip retry`,
        );
        continue;
      }
      const name = this.toolFunctionName(t);
      const args = this.buildSocialToolArgs(context, t.type);
      this.logger.log(`Pipeline: posting via ${name}`);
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

  private wantsSocialPostIntent(message: string): boolean {
    const m = String(message ?? '');
    return /tik\s*tok|tiktok|you\s*tube|youtube|shorts|linkedin|facebook|instagram|whatsapp|twitter|tweet|telegram|discord|slack|excel|google\s*sheet|sheet|post|bhejo|bhej|publish|share|caption|imageprompt|\bvideo\b|reel|generate|banao|bana\b|kro\b|daily\s+post|run\s+(this\s+)?flow/i.test(
      m,
    );
  }

  private platformPostedOk(
    data: Record<string, unknown>,
    kind: string,
  ): boolean {
    const p = data[kind] as Record<string, unknown> | undefined;
    if (!p || typeof p !== 'object') return false;
    if (p['dryRun'] === true) return false;
    return (
      p['posted'] === true ||
      p['sent'] === true ||
      p['ok'] === true ||
      p['duplicate'] === true
    );
  }

  /** True if this platform already hit a live API (or hard fail) — soft skips can retry. */
  private platformAttempted(
    data: Record<string, unknown>,
    kind: string,
  ): boolean {
    const p = data[kind] as Record<string, unknown> | undefined;
    if (!p || typeof p !== 'object') return false;
    if (p['dryRun'] === true || p['skipped'] === true) return false;
    if (this.platformPostedOk(data, kind)) return true;
    const reason = String(p['reason'] ?? '')
      .trim()
      .toLowerCase();
    // Soft / pre-API — pipeline may retry after google_sheets loads the row
    if (
      reason === 'image_required' ||
      reason === 'empty message and no image' ||
      reason === 'empty text and no image' ||
      reason === 'casual_chat' ||
      reason === 'deferred_until_sheet' ||
      reason === 'waiting_for_sheet'
    ) {
      return false;
    }
    // Live Graph/LinkedIn error (or any other posted:false after API)
    return p['error'] != null || p['posted'] === false;
  }

  /** Drop soft Facebook/LinkedIn soft-fails so schedule pipeline can post for real. */
  private resetSoftSocialAttempt(
    context: ExecutionContext,
    kind: string,
  ): void {
    if (this.platformPostedOk(context.data, kind)) return;
    if (this.platformAttempted(context.data, kind)) return;
    delete context.data[kind];
  }

  private buildSocialToolArgs(
    context: ExecutionContext,
    kind: string,
  ): Record<string, unknown> {
    const next = context.data['nextPost'] as
      | { message?: string; imagePrompt?: string; imageUrl?: string }
      | undefined;
    const args: Record<string, unknown> = {};
    const msg = String(
      next?.message ?? context.data['message'] ?? '',
    ).trim();
    // Ignore schedule instruction blobs as caption
    const isScheduleInstruction =
      /^scheduled\s+run/i.test(msg) ||
      /call google_sheets/i.test(msg) ||
      /do not wait for/i.test(msg);
    if (msg && !isScheduleInstruction) args['message'] = msg;
    else if (next?.message) args['message'] = String(next.message).trim();

    const img = String(
      next?.imagePrompt ??
        context.data['imagePrompt'] ??
        context.data['slackImagePrompt'] ??
        '',
    ).trim();
    if (img) {
      args['imagePrompt'] = img;
      if (kind === 'slack') args['generateImage'] = true;
    }
    const url = String(
      next?.imageUrl ?? context.data['imageUrl'] ?? '',
    ).trim();
    if (/^https:\/\//i.test(url)) args['imageUrl'] = url;
    return args;
  }

  private async maybeAutoNotifyAfterSheets(
    toolNodes: WorkflowNode[],
    kind:
      | 'email'
      | 'slack'
      | 'linkedin'
      | 'facebook'
      | 'instagram'
      | 'whatsapp'
      | 'twitter'
      | 'tiktok'
      | 'youtube'
      | 'telegram'
      | 'discord',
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
    // Skip only when this platform already posted successfully
    if (this.platformPostedOk(context.data, kind)) return null;
    // Soft defer / image_required from early LLM call — clear and post after sheet
    if (kind !== 'email') this.resetSoftSocialAttempt(context, kind);
    // One attempt per run — avoid 4x Facebook API spam on token errors
    if (kind !== 'email' && this.platformAttempted(context.data, kind)) {
      return null;
    }
    const postSuccess = ['success', 'ok', 'posted'].includes(
      String(
        (context.data['sheetPostStatus'] as { status?: string } | undefined)
          ?.status ?? '',
      )
        .trim()
        .toLowerCase(),
    );
    if (postSuccess && kind !== 'email') return null;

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

    const args =
      kind === 'email' ? {} : this.buildSocialToolArgs(context, kind);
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
      /\b(sheet|excel|row|rows|column|email|mail|e-mail|slack|linkedin|facebook|instagram|whatsapp|twitter|tiktok|youtube|telegram|discord|append|update|delete|remove|send|google|spreadsheet|notification|notify|image|picture|photo|generate|dall|tasveer|likho|likh|add\s+karo|update\s+karo|bhejo|bhej|row\s+add|nayi\s+row|naya\s+row)\b/i.test(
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
            : toolNode.type === 'linkedin'
              ? this.linkedinTool
              : toolNode.type === 'facebook'
                ? this.facebookTool
                : toolNode.type === 'instagram'
                  ? this.instagramTool
                  : toolNode.type === 'whatsapp'
                    ? this.whatsappTool
                    : toolNode.type === 'twitter'
                      ? this.twitterTool
                      : toolNode.type === 'tiktok'
                        ? this.tiktokTool
                      : toolNode.type === 'youtube'
                        ? this.youtubeTool
                      : toolNode.type === 'telegram'
                        ? this.telegramTool
                        : toolNode.type === 'discord'
                          ? this.discordTool
                          : null;
    if (!handler) {
      return {
        ok: false,
        summary: `Tool type "${toolNode.type}" not supported on Agent Tool port`,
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
      const wantsSocialPost =
        /\b(facebook|linkedin|instagram|whatsapp|twitter|tiktok|youtube|slack|telegram|discord|post|bhejo|bhej|publish|share|image)\b/i.test(
          userMsg,
        );
      const wantsSlackPost =
        /\b(slack|post|bhejo|bhej|notify|channel)\b/i.test(userMsg);
      const requestedRow = scheduled
        ? null // cron must advance queue — never pin a chat "row N"
        : GoogleSheetsHandler.parseRequestedDataRow(userMsg);

      // Schedule: ALWAYS next unposted row after Post=success (queue)
      if (scheduled) {
        data['operation'] = 'read_next_daily';
        data['dailyPickMode'] = 'unposted';
        delete data['requestedDataRow'];
        delete context.data['requestedDataRow'];
        // Clear sticky explicit row left on the node from chat ("get row 2")
        data['requestedDataRow'] = '';
      } else if (requestedRow || (wantsRead && wantsSlackPost) || wantsSocialPost) {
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
      }
      // Chat only: LLM may ask for a specific row. Schedule ignores args.row.
      if (
        !scheduled &&
        (args['row'] != null || args['rowIndex'] != null)
      ) {
        const n = Number(args['row'] ?? args['rowIndex']);
        if (n >= 1) {
          data['operation'] = 'read_next_daily';
          data['requestedDataRow'] = n;
          context.data['requestedDataRow'] = n;
          data['dailyPickMode'] = 'explicit';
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

    if (
      toolNode.type === 'linkedin' ||
      toolNode.type === 'facebook' ||
      toolNode.type === 'instagram' ||
      toolNode.type === 'whatsapp' ||
      toolNode.type === 'twitter' ||
      toolNode.type === 'tiktok' ||
      toolNode.type === 'youtube' ||
      toolNode.type === 'telegram' ||
      toolNode.type === 'discord'
    ) {
      const isScheduled =
        context.data['_scheduled'] === true ||
        context.data['triggerType'] === 'schedule';
      const hasSheetRow =
        !!context.data['_sheetMark'] || !!context.data['nextPost'];
      const hasSheetsOnCanvas = !!context.definition?.nodes.some(
        (n) => n.type === 'google_sheets',
      );
      // Schedule + LLM: never post social before the sheet row is loaded
      // (early call was blocking the real post via platformAttempted).
      if (isScheduled && hasSheetsOnCanvas && !hasSheetRow) {
        this.logger.log(
          `Defer ${toolNode.type}: waiting for google_sheets row on schedule`,
        );
        return {
          ok: true,
          summary: `Deferred ${toolNode.type} until google_sheets loads the next row`,
          raw: { deferred: true },
          outputPatch: {
            [toolNode.type]: {
              skipped: true,
              reason: 'deferred_until_sheet',
              hint: 'Call google_sheets first; Facebook/LinkedIn auto-posts after the row loads',
            },
          },
        };
      }

      const next = context.data['nextPost'] as
        | { message?: string; imagePrompt?: string; imageUrl?: string }
        | undefined;
      const sheetCaption = String(next?.message ?? '').trim();

      // When a sheet row is loaded, NEVER let LLM overwrite caption with schedule prompt
      if (hasSheetRow && sheetCaption) {
        context.data['message'] = sheetCaption;
        if (toolNode.type === 'linkedin') data['text'] = '{{message}}';
        if (
          toolNode.type === 'facebook' ||
          toolNode.type === 'instagram' ||
          toolNode.type === 'whatsapp' ||
          toolNode.type === 'twitter' ||
          toolNode.type === 'tiktok' ||
          toolNode.type === 'youtube' ||
          toolNode.type === 'telegram' ||
          toolNode.type === 'discord'
        ) {
          data['message'] = '{{message}}';
          data['caption'] = '{{message}}';
        }
      } else {
        const argMsg =
          args['message'] != null ? String(args['message']).trim() : '';
        const isScheduleInstruction =
          /^scheduled\s+run/i.test(argMsg) ||
          /call google_sheets/i.test(argMsg) ||
          /do not wait for/i.test(argMsg);
        if (argMsg && !isScheduleInstruction) {
          context.data['message'] = argMsg;
          if (toolNode.type === 'linkedin') data['text'] = argMsg;
          if (
            toolNode.type === 'facebook' ||
            toolNode.type === 'instagram' ||
            toolNode.type === 'whatsapp' ||
            toolNode.type === 'twitter' ||
            toolNode.type === 'tiktok' ||
            toolNode.type === 'youtube' ||
            toolNode.type === 'telegram' ||
            toolNode.type === 'discord'
          ) {
            data['message'] = argMsg;
            data['caption'] = argMsg;
          }
        }
      }

      const argImage =
        args['imagePrompt'] != null ? String(args['imagePrompt']).trim() : '';
      const ctxImage = String(
        next?.imagePrompt ??
          context.data['imagePrompt'] ??
          context.data['slackImagePrompt'] ??
          '',
      ).trim();
      const imagePrompt = ctxImage || argImage;
      if (imagePrompt) {
        data['imagePrompt'] = imagePrompt;
        context.data['imagePrompt'] = imagePrompt;
        context.data['slackImagePrompt'] = imagePrompt;
      }

      const argUrl =
        args['imageUrl'] != null ? String(args['imageUrl']).trim() : '';
      const ctxUrl = String(
        next?.imageUrl ?? context.data['imageUrl'] ?? '',
      ).trim();
      const imageUrl = (/^https:\/\//i.test(ctxUrl) ? ctxUrl : '') || argUrl;
      if (/^https:\/\//i.test(imageUrl)) {
        data['imageUrl'] = imageUrl;
        context.data['imageUrl'] = imageUrl;
      }

      if (toolNode.type === 'tiktok' || toolNode.type === 'youtube') {
        const argVideoPrompt =
          args['videoPrompt'] != null ? String(args['videoPrompt']).trim() : '';
        const argVideoUrl =
          args['videoUrl'] != null ? String(args['videoUrl']).trim() : '';
        const nextVp = String(
          (context.data['nextPost'] as { videoPrompt?: string } | undefined)
            ?.videoPrompt ?? '',
        ).trim();
        const ctxVideoPrompt = String(context.data['videoPrompt'] ?? '').trim();
        const videoPrompt = argVideoPrompt || nextVp || ctxVideoPrompt;
        if (videoPrompt) {
          data['videoPrompt'] = videoPrompt;
          context.data['videoPrompt'] = videoPrompt;
        }
        const lang =
          args['language'] != null ? String(args['language']).trim() : '';
        if (lang) {
          context.data['videoPrompt'] =
            `${context.data['videoPrompt'] || videoPrompt} in ${lang}`.trim();
        }
        const dur =
          args['durationSec'] != null ? Number(args['durationSec']) : NaN;
        if (Number.isFinite(dur) && dur > 0) {
          const clamped = Math.max(10, Math.min(Math.round(dur), 30));
          context.data['videoPrompt'] =
            `${context.data['videoPrompt'] || videoPrompt} ${clamped}s`.trim();
        }
        if (/^https:\/\//i.test(argVideoUrl)) {
          data['videoUrl'] = argVideoUrl;
          context.data['videoUrl'] = argVideoUrl;
        }
      }

      if (toolNode.type === 'facebook') {
        const argLink = args['link'] != null ? String(args['link']).trim() : '';
        if (argLink) {
          data['link'] = argLink;
          context.data['link'] = argLink;
        }
      }

      // Always live when called as Agent tool (panel Dry Run is preview only)
      data['dryRun'] = 'false';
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
      const linkedin = out['linkedin'] as Record<string, unknown> | undefined;
      const facebook = out['facebook'] as Record<string, unknown> | undefined;
      const youtube = out['youtube'] as Record<string, unknown> | undefined;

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
      } else if (toolNode.type === 'linkedin' && linkedin && typeof linkedin === 'object') {
        if (linkedin['posted'] === true) {
          summary = linkedin['imagePosted']
            ? 'LinkedIn posted with image'
            : 'LinkedIn text posted';
          if (linkedin['imageError']) {
            summary += ` (image warning: ${String(linkedin['imageError']).slice(0, 120)})`;
          }
        } else if (linkedin['dryRun'] === true) {
          summary = `LinkedIn dry-run: ${String(linkedin['hint'] ?? 'preview only')}`;
        } else {
          summary = `LinkedIn failed: ${JSON.stringify(linkedin['error'] ?? linkedin['reason'] ?? linkedin['imageError'] ?? 'unknown').slice(0, 280)}`;
        }
      } else if (toolNode.type === 'facebook' && facebook && typeof facebook === 'object') {
        if (facebook['posted'] === true) {
          summary = facebook['imagePosted']
            ? 'Facebook posted with image'
            : 'Facebook text posted';
          if (facebook['duplicate'] === true) {
            summary += ' (duplicate — queue marked success)';
          }
          if (facebook['imageError']) {
            summary += ` (image warning: ${String(facebook['imageError']).slice(0, 120)})`;
          }
        } else if (facebook['dryRun'] === true) {
          summary = `Facebook dry-run: ${String(facebook['hint'] ?? 'preview only')}`;
        } else {
          summary = `Facebook failed: ${JSON.stringify(facebook['error'] ?? facebook['reason'] ?? facebook['imageError'] ?? 'unknown').slice(0, 280)}`;
        }
      } else if (toolNode.type === 'youtube' && youtube && typeof youtube === 'object') {
        if (youtube['posted'] === true) {
          summary = `YouTube Short uploaded${youtube['videoId'] ? ' → ' + String(youtube['videoId']) : ''}`;
        } else if (youtube['dryRun'] === true) {
          summary = `YouTube dry-run: ${String(youtube['hint'] ?? 'preview only')}`;
        } else if (youtube['skipped'] === true) {
          summary = `YouTube skipped: ${String(youtube['reason'] ?? '')}`;
        } else {
          summary = `YouTube failed: ${String(youtube['error'] ?? youtube['hint'] ?? 'unknown').slice(0, 280)}`;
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
      } else if (
        toolNode.type === 'email' ||
        toolNode.type === 'slack' ||
        toolNode.type === 'linkedin' ||
        toolNode.type === 'facebook' ||
        toolNode.type === 'instagram' ||
        toolNode.type === 'whatsapp' ||
        toolNode.type === 'twitter' ||
      toolNode.type === 'tiktok' ||
        toolNode.type === 'youtube' ||
        toolNode.type === 'telegram' ||
        toolNode.type === 'discord'
      ) {
        // Soft: notify/social failures must not abort schedule; sheet mark already applied
        ok = true;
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

    const toolTypes = new Set([
      'google_sheets',
      'email',
      // Social is NOT an Agent tool — wire Agent → Facebook/LinkedIn on main flow
    ]);

    let chatModel: WorkflowNode | undefined;
    let memory: WorkflowNode | undefined;
    const tools: WorkflowNode[] = [];

    for (const c of configConns) {
      const source = nodeMap.get(c.from);
      if (!source) continue;
      const port = String(c.targetPort ?? '').trim();
      if (port === 'chatModel' || source.type === 'chat_model') {
        chatModel = source;
      } else if (port === 'memory' || source.type === 'memory') {
        memory = source;
      } else if (
        port === 'tool' ||
        source.type === 'tool' ||
        (toolTypes.has(source.type) &&
          port !== 'chatModel' &&
          port !== 'memory')
      ) {
        // n8n: Sheets / LinkedIn / Facebook / … on Agent Tool port
        tools.push(source);
      }
    }

    return { chatModel, memory, tools };
  }
}
