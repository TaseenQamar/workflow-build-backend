import { Injectable, Logger } from '@nestjs/common';
import { GoogleSheetsService } from '../../integration/providers/google-sheets.service';
import { SheetPostCursorStore } from '../../integration/sheet-post-cursor.store';
import { interpolateTemplate } from '../../common/utils/interpolate';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowNode,
} from '../../common/types/workflow.types';

/**
 * n8n-style Google Sheets node — append / update / update_matching / read /
 * read_next_daily (daily Slack posting from sheet rows).
 */
@Injectable()
export class GoogleSheetsHandler implements NodeHandler {
  readonly type = 'google_sheets' as const;
  private readonly logger = new Logger(GoogleSheetsHandler.name);

  constructor(
    private readonly sheets: GoogleSheetsService,
    private readonly postCursor: SheetPostCursorStore,
  ) {}

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    let operation = String(node.data['operation'] ?? 'auto');
    const spreadsheetId = this.extractSpreadsheetId(
      interpolateTemplate(
        String(node.data['spreadsheetId'] ?? ''),
        context.data,
      ).trim(),
    );
    const sheetName = interpolateTemplate(
      String(node.data['sheetName'] ?? ''),
      context.data,
    ).trim();
    const dryRun = String(node.data['dryRun'] ?? 'false') === 'true';
    const panelDirect = String(node.data['panelDirect'] ?? '') === 'true';
    const fromAgentTool = String(node.data['fromAgentTool'] ?? '') === 'true';
    const isScheduled =
      context.data['_scheduled'] === true ||
      context.data['triggerType'] === 'schedule';
    // Cron: never parse chat intent — always next unposted row for posting
    if (
      isScheduled &&
      (operation === 'auto' ||
        operation === 'chat' ||
        !operation ||
        operation === 'read')
    ) {
      operation = 'read_next_daily';
      node = {
        ...node,
        data: {
          ...node.data,
          operation: 'read_next_daily',
          dailyPickMode: String(node.data['dailyPickMode'] ?? 'unposted'),
        },
      };
    }
    const message = String(
      context.data['message'] ?? context.data['body'] ?? '',
    ).trim();

    // Chat: "second row" / "third" → always pick that data row (not first unposted)
    const requestedFromChat = GoogleSheetsHandler.parseRequestedDataRow(message);
    if (
      fromAgentTool &&
      requestedFromChat &&
      (!Number(node.data['requestedDataRow']) ||
        Number(node.data['requestedDataRow']) < 1)
    ) {
      operation = 'read_next_daily';
      node = {
        ...node,
        data: {
          ...node.data,
          operation: 'read_next_daily',
          requestedDataRow: requestedFromChat,
          dailyPickMode: 'explicit',
        },
      };
      context.data['requestedDataRow'] = requestedFromChat;
    }

    const isDailyPost =
      operation === 'read_next_daily' || operation === 'load_daily_post';
    // Sidebar Execute → update intent; Agent tool → parse the user chat (get/read/post)
    const intent =
      panelDirect && !fromAgentTool
        ? { action: 'update' as const }
        : this.parseChatIntent(message, node);

    if (!spreadsheetId) {
      return {
        output: context.data,
        error:
          'Google Sheets: set Spreadsheet ID (from the sheet URL …/d/SPREADSHEET_ID/edit)',
      };
    }

    if (!sheetName) {
      return {
        output: context.data,
        error:
          'Google Sheets: set Sheet / Tab name exactly as shown at the bottom of your Google Sheet (any name is fine)',
      };
    }

    if (!this.sheets.isConfigured()) {
      return {
        output: {
          ...context.data,
          googleSheets: {
            ok: false,
            hint: 'Add Google Service Account JSON in Settings, then share the sheet with that email (Editor)',
            clientEmail: null,
          },
        },
        error:
          'Google Sheets credentials not configured. Select the Google Sheets node → paste Service Account JSON → Save credentials. Then share the sheet with that email as Editor.',
      };
    }

    // Workflow chat: Sheets after Agent — daily/schedule paths skip this gate
    const requireAgent =
      !panelDirect &&
      !isScheduled &&
      !isDailyPost &&
      String(node.data['requireAgent'] ?? 'true') === 'true';
    const aiText = String(context.data['aiResponse'] ?? '').trim();
    if (requireAgent && !aiText) {
      return {
        output: {
          ...context.data,
          googleSheets: {
            ok: false,
            skipped: true,
            operation: 'blocked',
            message:
              'Google Sheets blocked: AI Agent must run first. Wire: Chat → AI Agent → Google Sheets → Email',
          },
          sheetSummary:
            'Sheet update skip — AI Agent missing/disconnected from the flow.',
        },
      };
    }

    try {
      let result: NodeResult;

      if (isDailyPost) {
        result = await this.runReadNextDaily(
          node,
          context,
          spreadsheetId,
          sheetName,
          dryRun,
        );
        return await this.withSheetNotify(result, context, message, aiText);
      }

      // Chat-driven: "hi" pe sheet touch mat karo; "update karo" + sidebar data use karo
      if (operation === 'auto' || operation === 'chat') {
        if (intent.action === 'skip') {
          result = this.skipSheetsWrite(
            context,
            intent.reason ?? 'Sheet skip — no clear command.',
            message,
          );
        } else if (intent.action === 'read') {
          result = await this.runRead(
            node,
            context,
            spreadsheetId,
            sheetName,
            dryRun,
          );
        } else if (intent.action === 'append') {
          result = await this.runAppend(
            node,
            context,
            spreadsheetId,
            sheetName,
            dryRun,
          );
        } else {
          const bulkPreview = this.extractBulkRows(node, context);
          if (bulkPreview.length >= 1) {
            result = await this.runAppend(
              node,
              context,
              spreadsheetId,
              sheetName,
              dryRun,
            );
          } else {
            result = await this.runUpdateMatching(
              node,
              context,
              spreadsheetId,
              sheetName,
              dryRun,
              intent.matchAllRows === true,
              intent,
            );
          }
        }
        return await this.withSheetNotify(result, context, message, aiText);
      }

      // Fixed ops: chat gate skip only for workflow chat (not sidebar Execute)
      const gate =
        !panelDirect &&
        !isScheduled &&
        String(node.data['requireChatIntent'] ?? 'true') === 'true' &&
        operation !== 'read';
      if (gate && intent.action === 'skip') {
        result = this.skipSheetsWrite(
          context,
          intent.reason ?? 'Sheet skip — no clear command.',
          message,
        );
        return await this.withSheetNotify(result, context, message, aiText);
      }

      if (operation === 'read') {
        result = await this.runRead(
          node,
          context,
          spreadsheetId,
          sheetName,
          dryRun,
        );
      } else if (operation === 'delete_matching' || operation === 'delete') {
        result = await this.runDeleteMatching(
          node,
          context,
          spreadsheetId,
          sheetName,
          dryRun,
        );
      } else if (operation === 'update_matching' || operation === 'update_all') {
        result = await this.runUpdateMatching(
          node,
          context,
          spreadsheetId,
          sheetName,
          dryRun,
          operation === 'update_all' || intent.matchAllRows === true,
          intent.action === 'update' ? intent : undefined,
        );
      } else if (operation === 'update') {
        result = await this.runUpdateRange(
          node,
          context,
          spreadsheetId,
          sheetName,
          dryRun,
        );
      } else if (!panelDirect && intent.action === 'update') {
        result = await this.runUpdateMatching(
          node,
          context,
          spreadsheetId,
          sheetName,
          dryRun,
          intent.matchAllRows === true,
          intent,
        );
      } else {
        result = await this.runAppend(
          node,
          context,
          spreadsheetId,
          sheetName,
          dryRun,
        );
      }

      return await this.withSheetNotify(result, context, message, aiText);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { output: context.data, error: msg };
    }
  }

  /** Email / chat ke liye readable sheet summary + name + open link */
  private async withSheetNotify(
    result: NodeResult,
    context: ExecutionContext,
    userMessage: string,
    aiText: string,
  ): Promise<NodeResult> {
    if (result.error) return result;
    const out = { ...(result.output ?? context.data) };
    const gs = {
      ...((out['googleSheets'] as Record<string, unknown> | undefined) ?? {}),
    };
    if (!Object.keys(gs).length && !out['googleSheets']) return result;

    const op = String(gs['operation'] ?? '');
    const sheet = String(gs['sheetName'] ?? 'sheet');
    const spreadsheetId = String(gs['spreadsheetId'] ?? '').trim();

    let spreadsheetTitle = String(
      gs['spreadsheetTitle'] ??
        out['spreadsheetTitle'] ??
        context.data['spreadsheetTitle'] ??
        '',
    ).trim();
    let sheetId = gs['sheetId'] != null ? Number(gs['sheetId']) : undefined;

    if (spreadsheetId && this.sheets.isConfigured()) {
      try {
        const meta = await this.sheets.getSpreadsheetMeta(spreadsheetId);
        if (!spreadsheetTitle) spreadsheetTitle = meta.title;
        if (sheetId == null) {
          const tab = meta.sheets.find(
            (s) => s.title.toLowerCase() === sheet.toLowerCase(),
          );
          if (tab) sheetId = tab.sheetId;
        }
      } catch (err) {
        this.logger.warn(
          `Could not load spreadsheet title for email: ${String(err)}`,
        );
      }
    }

    const sheetUrl = spreadsheetId
      ? `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`
      : '';
    const sheetTabUrl =
      spreadsheetId && sheetId != null
        ? `${sheetUrl}#gid=${sheetId}`
        : sheetUrl;

    let summary = '';
    if (gs['skipped'] === true) {
      summary = String(gs['message'] ?? 'Sheet change skipped.');
    } else if (gs['dryRun'] === true) {
      summary = `Dry-run: ${op} on ${sheet} (not written yet).`;
    } else if (op === 'append') {
      summary = `Appended ${gs['rowsAppended'] ?? 1} row(s) on ${sheet}${
        gs['updatedRange'] ? ` (${gs['updatedRange']})` : ''
      }.`;
    } else if (op === 'update_matching') {
      summary = `Updated ${gs['matchedRows'] ?? 0} row(s) on ${sheet}. Columns: ${JSON.stringify(gs['columnsUpdated'] ?? [])}.`;
    } else if (op === 'delete_matching') {
      summary = `Deleted ${gs['matchedRows'] ?? 0} row(s) on ${sheet}.`;
    } else if (op === 'read') {
      summary = `Read ${gs['rows'] ?? 0} row(s) from ${sheet}.`;
    } else if (op === 'read_next_daily') {
      summary = String(
        out['sheetSummary'] ??
          `Daily row ready from ${sheet}.`,
      );
    } else if (op === 'blocked') {
      summary = String(gs['message'] ?? 'Sheet blocked.');
    } else {
      summary = `Google Sheets ${op} on ${sheet}.`;
    }

    // After read: prepare Slack-friendly text (first data row by default)
    let slackBody = String(out['slackNotifyBody'] ?? '').trim();
    if (
      (op === 'read' || op === 'read_next_daily') &&
      gs['ok'] === true &&
      gs['skipped'] !== true &&
      gs['dryRun'] !== true
    ) {
      if (!slackBody) {
        slackBody = this.formatSheetRowsForSlack(
          out['sheetData'] as string[][] | undefined,
          op === 'read' ? 1 : 1,
        );
      }
      if (!String(out['message'] ?? '').trim() || op === 'read') {
        // Prefer sheet row text for Slack when user asked get/post
        if (slackBody) {
          out['message'] = slackBody;
        }
      }
      if (slackBody) {
        out['slackNotifyBody'] = slackBody;
      }
    }

    const docLabel = spreadsheetTitle || spreadsheetId || 'Google Sheet';
    const emailSubject = spreadsheetTitle
      ? `${spreadsheetTitle} — ${sheet}: ${op || 'update'}`
      : `Sheet ${op || 'update'}: ${sheet}`;

    const emailBody =
      `Cluster Valley — Sheet automation\n\n` +
      `Spreadsheet: ${docLabel}\n` +
      `Tab: ${sheet}\n` +
      (sheetTabUrl ? `Open sheet: ${sheetTabUrl}\n` : '') +
      `\n` +
      `What happened:\n${summary}\n\n` +
      `User request:\n${userMessage || '(none)'}\n\n` +
      `AI Agent:\n${aiText || '(none)'}\n`;

    return {
      ...result,
      output: {
        ...out,
        googleSheets: {
          ...gs,
          spreadsheetTitle: spreadsheetTitle || undefined,
          sheetId: sheetId ?? undefined,
          spreadsheetUrl: sheetTabUrl || sheetUrl || undefined,
        },
        sheetSummary: summary,
        sheetUpdateMessage: summary,
        spreadsheetUrl: sheetTabUrl || sheetUrl || undefined,
        spreadsheetTitle: spreadsheetTitle || undefined,
        emailNotifyBody: emailBody,
        emailSubject,
        slackNotifyBody: emailBody,
      },
    };
  }

  private skipSheetsWrite(
    context: ExecutionContext,
    reason: string,
    message: string,
  ): NodeResult {
    return {
      output: {
        ...context.data,
        googleSheets: {
          ok: true,
          skipped: true,
          operation: 'skip',
          message: reason,
          chatMessage: message,
          hint:
            'Sheet was not changed. Say: "update the sheet" or "update Ticket ABC". Fill the column values in the right sidebar.',
        },
      },
    };
  }

  /**
   * Urdu/English chat → append | update | read | skip.
   * Data itself comes from sidebar columnMap — message only steers intent/row.
   */
  private parseChatIntent(
    message: string,
    node: WorkflowNode,
  ): {
    action: 'skip' | 'append' | 'update' | 'read';
    lookupValue?: string;
    matchAllRows?: boolean;
    matchFirst?: boolean;
    reason?: string;
  } {
    const text = message.trim();
    const lower = text.toLowerCase();

    if (!text) {
      return {
        action: 'skip',
        reason: 'Empty chat — sheet was not touched.',
      };
    }

    const chitchat =
      /^(hi|hii+|hello|hey|yo|sup|salam|assalam|asalam|ok|okay|thanks|thank you|thx|bye|good morning|good night|hmm+|yes|no|haan|han|nahi|ji)\s*[!.?]*$/i.test(
        text,
      );
    if (chitchat) {
      return {
        action: 'skip',
        reason: `"${text}" is a greeting — no sheet update/append.`,
      };
    }

    const wantsRead =
      /\b(read|fetch|get\s+\d*\s*rows?|get\s+one\s+row|get\s+a\s+row|dikhao|dikha|show\s+(me\s+)?(the\s+)?(sheet|row)|padho|paro|row\s+(nikalo|do|bhejo)|sheet\s+se\s+(lo|nikalo|read))\b/i.test(
        text,
      ) || /\bget\b.+\brows?\b/i.test(text);
    const wantsAppend =
      /\b(append|add\s+rows?|add\s+more|more\s+\d*\s*rows?|additional\s+rows?|new\s+rows?|nayi\s+rows?|naya\s+row|add\s+karo|insert|likh\s+do\s+row|row\s+add|rows?\s+add|sheet\s+me\s+(add|likho))\b/i.test(
        text,
      ) ||
      /\badd\b.+\brows?\b/i.test(text) ||
      /\brows?\b.+\b(add|append|likho)\b/i.test(text);
    const hasPipeTable =
      (text.match(/\|/g) ?? []).length >= 4 &&
      /\b(date|ticket|duration|start|end|cluster)\b/i.test(text);
    const wantsUpdate =
      /\b(update|edit|change|modify|badal|update karo|update kar|sheet update|excel update|rows? update|column update|ticke?t\s+update)\b/i.test(
        text,
      ) ||
      /\b(update|badal)\b/i.test(text) ||
      (/\b(sheet|excel)\b.*\b(karo|kar do|kr do|krdo|kren|karain)\b/i.test(
        text,
      ) &&
        !wantsAppend);

    const allRows =
      /\b(all rows?|saari rows?|sari rows?|sab rows?|poori sheet|sara sheet|whole sheet|\*)\b/i.test(
        text,
      ) && !wantsAppend;

    const ticketMatch =
      text.match(/\b(TICKET[-_\s]?\w[\w-]*)\b/i) ||
      text.match(/\b(T\d{2,})\b/i) ||
      text.match(/\bticket\s*[:=]\s*([A-Za-z0-9._-]+)/i);

    const lookupFromChat = ticketMatch?.[1]?.trim();

    if (wantsRead && !wantsUpdate && !wantsAppend) {
      return { action: 'read' };
    }
    // add rows / pasted table → append (not update)
    if (wantsAppend || hasPipeTable) {
      return { action: 'append' };
    }
    if (wantsUpdate || lookupFromChat || allRows) {
      return {
        action: 'update',
        lookupValue: lookupFromChat,
        matchAllRows: allRows || (!lookupFromChat && !String(node.data['lookupValue'] ?? '').trim()),
        matchFirst: /\b(first|pehli|pehle)\b/i.test(text),
      };
    }

    // Short unrelated chatter without sheet keywords
    if (text.length <= 12 && !/\b(sheet|excel|ticket|row|column|col)\b/i.test(lower)) {
      return {
        action: 'skip',
        reason: `No sheet command found in "${text}". Say: update the sheet / update Ticket-123.`,
      };
    }

    // Longer free text without clear command → don't invent an append
    if (!/\b(sheet|excel|ticket|row|update|append|add)\b/i.test(lower)) {
      return {
        action: 'skip',
        reason:
          'Sheet command unclear. Example: "update the sheet" (uses sidebar data) or "update TICKET-12".',
      };
    }

    return { action: 'update', matchAllRows: allRows };
  }

  private async runRead(
    node: WorkflowNode,
    context: ExecutionContext,
    spreadsheetId: string,
    sheetName: string,
    dryRun: boolean,
  ): Promise<NodeResult> {
    const rawRange =
      interpolateTemplate(
        String(node.data['range'] ?? ''),
        context.data,
      ).trim() || 'A1:Z1000';
    const range = this.qualifyRange(sheetName, rawRange);
    if (dryRun) {
      return {
        output: {
          ...context.data,
          googleSheets: {
            ok: true,
            dryRun: true,
            operation: 'read',
            spreadsheetId,
            sheetName,
            range,
            clientEmail: this.sheets.getClientEmail(),
          },
        },
      };
    }
    const values = await this.sheets.readRows(spreadsheetId, range);
    return {
      output: {
        ...context.data,
        sheetData: values,
        googleSheets: {
          ok: true,
          operation: 'read',
          spreadsheetId,
          sheetName,
          range,
          rows: values.length,
          values,
        },
      },
    };
  }

  /**
   * Daily posting: pick one data row (row 1 day 1, row 2 day 2…),
   * expose as nextPost / message / imagePrompt for Slack.
   */
  private async runReadNextDaily(
    node: WorkflowNode,
    context: ExecutionContext,
    spreadsheetId: string,
    sheetName: string,
    dryRun: boolean,
  ): Promise<NodeResult> {
    const rawRange =
      interpolateTemplate(
        String(node.data['range'] ?? ''),
        context.data,
      ).trim() || 'A1:Z1000';
    const range = this.qualifyRange(sheetName, rawRange);
    const pickModeRaw = String(
      node.data['dailyPickMode'] ?? node.data['pickMode'] ?? 'unposted',
    )
      .trim()
      .toLowerCase();
    const isScheduled =
      context.data['_scheduled'] === true ||
      context.data['triggerType'] === 'schedule';
    // Schedule always queues next unposted row. "explicit" is only via requestedDataRow (chat).
    const pickMode = isScheduled
      ? 'unposted'
      : !pickModeRaw || pickModeRaw === 'explicit'
        ? 'unposted'
        : pickModeRaw;
    const postStatusColumn =
      String(node.data['postStatusColumn'] ?? 'Post').trim() || 'Post';
    // 1-based data row from chat only — schedule never pins a row
    const requestedDataRow = isScheduled
      ? 0
      : Math.max(
          0,
          Number(
            node.data['requestedDataRow'] ??
              context.data['requestedDataRow'] ??
              0,
          ) || 0,
        );

    if (dryRun) {
      return {
        output: {
          ...context.data,
          googleSheets: {
            ok: true,
            dryRun: true,
            operation: 'read_next_daily',
            spreadsheetId,
            sheetName,
            range,
            pickMode,
            postStatusColumn,
            clientEmail: this.sheets.getClientEmail(),
          },
        },
      };
    }

    const values = await this.sheets.readRows(spreadsheetId, range);
    if (!values.length || values.length < 2) {
      return {
        output: {
          ...context.data,
          googleSheets: {
            ok: false,
            operation: 'read_next_daily',
            skipped: true,
            message:
              'No data rows. Need header + data. Columns: Message | ImagePrompt | Post',
          },
          sheetSummary: 'Post skipped — sheet has no data rows.',
        },
      };
    }

    const headers = values[0].map((h) => String(h ?? '').trim());
    const postColIdx = this.findHeaderIndex(headers, [
      postStatusColumn,
      'Post',
      'Status',
      'Posted',
      'post_status',
      'Post Status',
    ]);

    const dataEntries: {
      row: string[];
      sheetRow: number;
      dataIndex: number;
    }[] = [];
    for (let i = 1; i < values.length; i++) {
      const row = values[i] ?? [];
      if (!row.some((c) => String(c ?? '').trim())) continue;
      dataEntries.push({
        row,
        sheetRow: i + 1,
        dataIndex: dataEntries.length,
      });
    }

    if (!dataEntries.length) {
      return {
        output: {
          ...context.data,
          googleSheets: {
            ok: false,
            operation: 'read_next_daily',
            skipped: true,
            message: 'All data rows are empty.',
          },
        },
      };
    }

    let chosen = dataEntries[0];
    if (requestedDataRow >= 1) {
      // Explicit: "get second row" / "third row" → that data row (1 = first data row)
      const byRequest = dataEntries.find(
        (e) => e.dataIndex + 1 === requestedDataRow,
      );
      if (!byRequest) {
        return {
          output: {
            ...context.data,
            googleSheets: {
              ok: false,
              operation: 'read_next_daily',
              skipped: true,
              message: `Row ${requestedDataRow} not found — sheet has ${dataEntries.length} data row(s).`,
            },
            sheetSummary: `Requested row ${requestedDataRow} missing.`,
          },
        };
      }
      chosen = byRequest;
    } else if (pickMode === 'unposted' || pickMode === 'queue') {
      const pending = dataEntries.find((e) => {
        if (postColIdx < 0) return true;
        const status = String(e.row[postColIdx] ?? '')
          .trim()
          .toLowerCase();
        return status !== 'success' && status !== 'ok' && status !== 'posted';
      });
      if (!pending) {
        return {
          output: {
            ...context.data,
            googleSheets: {
              ok: true,
              skipped: true,
              operation: 'read_next_daily',
              spreadsheetId,
              sheetName,
              message:
                'All rows already Post=success. Add new rows or clear Post to retry.',
            },
            sheetSummary: 'No unposted rows left.',
          },
        };
      }
      chosen = pending;
    } else if (pickMode === 'day_of_month') {
      const day = new Date().getDate();
      chosen = dataEntries[(day - 1) % dataEntries.length];
    } else if (pickMode === 'day_of_year') {
      const now = new Date();
      const start = new Date(now.getFullYear(), 0, 0);
      const day = Math.floor((now.getTime() - start.getTime()) / 86_400_000);
      chosen = dataEntries[day % dataEntries.length];
    } else {
      const idx =
        this.postCursor.getNextIndex(
          context.workflowId,
          spreadsheetId,
          sheetName,
        ) % dataEntries.length;
      chosen = dataEntries[idx];
      this.postCursor.setNextIndex(
        context.workflowId,
        spreadsheetId,
        sheetName,
        (idx + 1) % dataEntries.length,
      );
    }

    const mapped = this.mapDailyPostRow(headers, chosen.row, {
      messageColumn: String(node.data['messageColumn'] ?? '').trim(),
      imagePromptColumn: String(node.data['imagePromptColumn'] ?? '').trim(),
      imageUrlColumn: String(node.data['imageUrlColumn'] ?? '').trim(),
      videoPromptColumn: String(node.data['videoPromptColumn'] ?? '').trim(),
    });
    const nextPost = {
      message: mapped.message,
      imagePrompt: mapped.imagePrompt,
      videoPrompt: mapped.videoPrompt,
      link: mapped.link,
      imageUrl: mapped.imageUrl,
      title: mapped.title,
      rowIndex: chosen.dataIndex + 1,
      sheetRow: chosen.sheetRow,
      postStatus:
        postColIdx >= 0 ? String(chosen.row[postColIdx] ?? '').trim() : '',
    };

    const caption = [mapped.title, mapped.message]
      .filter(Boolean)
      .join('\n')
      .trim();
    const wantImage = !!mapped.imagePrompt.trim();
    const wantVideo = !!mapped.videoPrompt.trim();

    let postColLetter = '';
    if (postColIdx >= 0) {
      postColLetter = this.sheets.columnIndexToLetter(postColIdx);
    } else {
      postColLetter = this.sheets.columnIndexToLetter(headers.length);
      try {
        await this.sheets.updateRows(
          spreadsheetId,
          this.qualifyRange(sheetName, `${postColLetter}1`),
          [[postStatusColumn]],
        );
      } catch (err) {
        this.logger.warn(
          `Could not create Post header: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    this.logger.log(
      `Sheet queue row ${nextPost.sheetRow} (${sheetName}) pick=${pickMode} image=${wantImage} video=${wantVideo}`,
    );

    return {
      output: {
        ...context.data,
        nextPost,
        message: caption || mapped.message,
        body: caption || mapped.message,
        link: mapped.link,
        imageUrl: mapped.imageUrl,
        imagePrompt: mapped.imagePrompt,
        videoPrompt: mapped.videoPrompt || context.data['videoPrompt'],
        slackImagePrompt: mapped.imagePrompt,
        generateImage: wantImage ? 'true' : context.data['generateImage'],
        _wantSlackImage: wantImage,
        sheetData: values,
        sheetSummary: `Queue row ${nextPost.sheetRow}: ${caption.slice(0, 120)}`,
        _sheetMark: {
          spreadsheetId,
          sheetName,
          sheetRow: chosen.sheetRow,
          columnLetter: postColLetter,
          columnName: postStatusColumn,
        },
        googleSheets: {
          ok: true,
          operation: 'read_next_daily',
          spreadsheetId,
          sheetName,
          range,
          pickMode,
          postStatusColumn,
          postedIndex: chosen.dataIndex,
          sheetRow: chosen.sheetRow,
          totalDataRows: dataEntries.length,
          nextPost,
          clientEmail: this.sheets.getClientEmail(),
        },
      },
    };
  }

  private findHeaderIndex(headers: string[], aliases: string[]): number {
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
    const wanted = aliases.map(norm);
    for (let i = 0; i < headers.length; i++) {
      if (wanted.includes(norm(headers[i] ?? ''))) return i;
    }
    return -1;
  }

  /**
   * "second row" / "row 2" / "2nd" / "third" → 1-based data row number.
   */
  static parseRequestedDataRow(message: string): number | null {
    const text = String(message ?? '').trim().toLowerCase();
    if (!text) return null;

    const ordinals: Record<string, number> = {
      first: 1,
      second: 2,
      third: 3,
      fourth: 4,
      fifth: 5,
      sixth: 6,
      seventh: 7,
      eighth: 8,
      ninth: 9,
      tenth: 10,
      '1st': 1,
      '2nd': 2,
      '3rd': 3,
      '4th': 4,
      '5th': 5,
      '6th': 6,
      '7th': 7,
      '8th': 8,
      '9th': 9,
      '10th': 10,
      // Roman Urdu / Hindi
      pehli: 1,
      pehla: 1,
      pahli: 1,
      pahla: 1,
      dusri: 2,
      doosri: 2,
      dusra: 2,
      doosra: 2,
      teesri: 3,
      teesra: 3,
      tisri: 3,
      chauthi: 4,
      chothi: 4,
    };

    for (const [word, n] of Object.entries(ordinals)) {
      if (
        new RegExp(`\\b${word}\\s+row\\b`, 'i').test(text) ||
        new RegExp(`\\brow\\s+${word}\\b`, 'i').test(text) ||
        new RegExp(`\\b${word}\\b.*\\brow\\b`, 'i').test(text) ||
        // "get second" / "dusri uthao" without the word "row"
        new RegExp(
          `\\b(?:get|fetch|show|post|uthao|utha|bhejo|bhej)\\s+${word}\\b`,
          'i',
        ).test(text)
      ) {
        return n;
      }
    }

    const m =
      text.match(/\brow\s*(?:#|number|no\.?|=|:)?\s*(\d+)\b/i) ||
      text.match(/\bget\s+(\d+)\s*(?:st|nd|rd|th)?\s*row\b/i) ||
      // Require ordinal suffix OR "row N" — do NOT match "1) … unposted row"
      text.match(/\b(\d+)(?:st|nd|rd|th)\s+row\b/i);
    if (m?.[1]) {
      const n = Number(m[1]);
      if (n >= 1 && n <= 5000) return n;
    }
    return null;
  }

  private mapDailyPostRow(
    headers: string[],
    row: string[],
    opts?: {
      messageColumn?: string;
      imagePromptColumn?: string;
      imageUrlColumn?: string;
      videoPromptColumn?: string;
    },
  ): {
    message: string;
    imagePrompt: string;
    videoPrompt: string;
    link: string;
    imageUrl: string;
    title: string;
  } {
    const norm = (s: string) =>
      s.toLowerCase().replace(/[^a-z0-9]+/g, '');
    const get = (...aliases: string[]) => {
      const wanted = aliases.map(norm).filter(Boolean);
      for (let i = 0; i < headers.length; i++) {
        if (wanted.includes(norm(headers[i]))) {
          return String(row[i] ?? '').trim();
        }
      }
      return '';
    };

    const getExactColumn = (columnName?: string) => {
      const name = String(columnName ?? '').trim();
      if (!name) return '';
      return get(name);
    };

    // Prefer Message/Caption — never fall back to Date / Id columns as caption
    const fromConfigured =
      getExactColumn(opts?.messageColumn) ||
      get('message', 'text', 'caption', 'description', 'body', 'content');

    const skipHeader = new Set([
      'post',
      'status',
      'posted',
      'poststatus',
      'imageprompt',
      'imageurl',
      'videoprompt',
      'videourl',
      'date',
      'dates',
      'id',
      'row',
      'timestamp',
      'time',
      'created',
      'updated',
    ]);

    const message =
      fromConfigured ||
      row
        .map((c, i) => ({
          c: String(c ?? '').trim(),
          h: norm(headers[i] ?? ''),
        }))
        .filter((x) => x.c && !skipHeader.has(x.h))
        .map((x) => x.c)[0] ||
      '';

    return {
      message,
      imagePrompt:
        getExactColumn(opts?.imagePromptColumn) ||
        get(
          'imageprompt',
          'image_prompt',
          'prompt',
          'imgprompt',
          'aiimage',
        ),
      videoPrompt:
        getExactColumn(opts?.videoPromptColumn) ||
        get(
          'videoprompt',
          'video_prompt',
          'reelprompt',
          'aivideo',
          'videodescription',
        ),
      link: get('link', 'url', 'href'),
      imageUrl:
        getExactColumn(opts?.imageUrlColumn) ||
        get('imageurl', 'image', 'photo', 'img'),
      title: get('title', 'heading', 'subject'),
    };
  }

  /** Format sheet rows as Slack text (headers + up to maxRows data rows). */
  private formatSheetRowsForSlack(
    values: string[][] | undefined,
    maxRows = 1,
  ): string {
    if (!values?.length) return '';
    const headers = (values[0] ?? []).map((h) => String(h ?? '').trim());
    const data = values
      .slice(1)
      .filter((r) => r.some((c) => String(c ?? '').trim()))
      .slice(0, Math.max(1, maxRows));
    if (!data.length) return 'Sheet has no data rows.';

    const lines: string[] = ['Google Sheet row:'];
    for (const row of data) {
      if (headers.length) {
        for (let i = 0; i < headers.length; i++) {
          const h = headers[i];
          if (!h) continue;
          const v = String(row[i] ?? '').trim();
          if (v) lines.push(`${h}: ${v}`);
        }
      } else {
        lines.push(row.map((c) => String(c ?? '').trim()).filter(Boolean).join(' | '));
      }
      lines.push('');
    }
    return lines.join('\n').trim();
  }

  private async runAppend(
    node: WorkflowNode,
    context: ExecutionContext,
    spreadsheetId: string,
    sheetName: string,
    dryRun: boolean,
  ): Promise<NodeResult> {
    const bulk = this.extractBulkRows(node, context);
    const rows = bulk.length
      ? bulk
      : [this.buildFullRow(node, context)];
    const empty = rows.every((r) => r.every((c) => !String(c ?? '').trim()));
    if (empty) {
      return {
        output: {
          ...context.data,
          googleSheets: {
            ok: false,
            operation: 'append',
            skipped: true,
            message:
              'Append: no row data found. Paste a pipe table in chat (Date | Start | …) or fill the sidebar columns.',
          },
        },
        error:
          'Append: no row data — paste rows in chat (Date | Start | End | …) or fill sidebar columns.',
      };
    }

    if (dryRun) {
      return {
        output: {
          ...context.data,
          googleSheets: {
            ok: true,
            dryRun: true,
            operation: 'append',
            spreadsheetId,
            sheetName,
            previewRows: rows,
            previewRow: rows[0],
            rowsToAppend: rows.length,
            clientEmail: this.sheets.getClientEmail(),
            hint: 'Dry Run ON — set Dry Run = false to write these rows',
          },
        },
      };
    }
    const rawRange =
      interpolateTemplate(
        String(node.data['range'] ?? ''),
        context.data,
      ).trim() || 'A:Z';
    const range = this.qualifyRange(sheetName, rawRange);
    const result = await this.sheets.appendRows(spreadsheetId, range, rows);
    return {
      output: {
        ...context.data,
        lastSheetRow: rows[rows.length - 1],
        googleSheets: {
          ok: true,
          operation: 'append',
          spreadsheetId,
          sheetName,
          range,
          rowsAppended: rows.length,
          updatedRange:
            (result as { updates?: { updatedRange?: string } }).updates
              ?.updatedRange ?? result.updatedRange,
          row: rows[0],
          rows,
        },
      },
    };
  }

  /**
   * Parse chat/AI paste like:
   * "2. Jul-15-2024 | 08:00 | 17:00 | 9 hours | T001 | Development"
   * into multiple sheet rows (skips header line).
   */
  private extractBulkRows(
    node: WorkflowNode,
    context: ExecutionContext,
  ): string[][] {
    const headers = this.parseHeaders(node.data['headersList']);
    const sources = [
      String(context.data['message'] ?? ''),
      String(context.data['aiResponse'] ?? ''),
      String(context.data['body'] ?? ''),
    ].filter((s) => s.trim().length > 10);

    for (const src of sources) {
      const parsed = this.parsePipeTableRows(src, headers);
      if (parsed.length) return parsed;
    }
    return [];
  }

  private parsePipeTableRows(
    text: string,
    headers: string[],
  ): string[][] {
    if (!text.includes('|')) return [];

    // Split "1. hdr | … 2. val | … 3. val | …" into chunks
    const chunks = text
      .split(/(?=(?:^|\s)\d+\.\s+)/)
      .map((c) => c.replace(/^\s*\d+\.\s*/, '').trim())
      .filter(Boolean);

    const lineCandidates =
      chunks.length >= 2
        ? chunks
        : text
            .split(/\n+/)
            .map((l) => l.replace(/^\s*\d+\.\s*/, '').trim())
            .filter((l) => l.includes('|'));

    const rows: string[][] = [];
    for (const line of lineCandidates) {
      if (!line.includes('|')) continue;
      const cells = line
        .split('|')
        .map((c) => c.replace(/\s+/g, ' ').trim());
      // trim trailing empties but keep column count
      while (cells.length && cells[cells.length - 1] === '') cells.pop();
      if (cells.length < 2) continue;
      if (this.isHeaderRow(cells)) continue;
      // Look like a real data row (date / ticket / time)
      const joined = cells.join(' ');
      if (
        !/\d{1,2}:\d{2}/.test(joined) &&
        !/\bT\d+\b/i.test(joined) &&
        !/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[- ]\d/i.test(
          joined,
        ) &&
        !/\d{4}/.test(joined)
      ) {
        continue;
      }
      if (headers.length > 0) {
        // Pad / trim to header width
        const padded = headers.map((_, i) => cells[i] ?? '');
        rows.push(padded);
      } else {
        rows.push(cells);
      }
    }
    return rows;
  }

  private isHeaderRow(cells: string[]): boolean {
    const joined = cells.join(' ').toLowerCase();
    const hits = ['date', 'ticket', 'duration', 'start', 'end', 'cluster'].filter(
      (h) => joined.includes(h),
    );
    return hits.length >= 2;
  }

  private async runUpdateRange(
    node: WorkflowNode,
    context: ExecutionContext,
    spreadsheetId: string,
    sheetName: string,
    dryRun: boolean,
  ): Promise<NodeResult> {
    const row = this.buildFullRow(node, context);
    const rawRange =
      interpolateTemplate(
        String(node.data['range'] ?? ''),
        context.data,
      ).trim() || 'A2:F2';
    const range = this.qualifyRange(sheetName, rawRange);
    if (dryRun) {
      return {
        output: {
          ...context.data,
          googleSheets: {
            ok: true,
            dryRun: true,
            operation: 'update',
            spreadsheetId,
            sheetName,
            range,
            previewRow: row,
            clientEmail: this.sheets.getClientEmail(),
          },
        },
      };
    }
    const result = await this.sheets.updateRows(spreadsheetId, range, [row]);
    return {
      output: {
        ...context.data,
        lastSheetRow: row,
        googleSheets: {
          ok: true,
          operation: 'update',
          spreadsheetId,
          sheetName,
          range,
          updatedRange: result.updatedRange,
          row,
        },
      },
    };
  }

  /**
   * n8n-like: find rows where lookupColumn == lookupValue,
   * then update only selected columns (2, 3, … or all filled).
   * matchAll=true → every matching Ticket/row; false → first only.
   */
  private async runUpdateMatching(
    node: WorkflowNode,
    context: ExecutionContext,
    spreadsheetId: string,
    sheetName: string,
    dryRun: boolean,
    forceAll: boolean,
    chatIntent?: {
      action: 'skip' | 'append' | 'update' | 'read';
      lookupValue?: string;
      matchAllRows?: boolean;
      matchFirst?: boolean;
      reason?: string;
    },
  ): Promise<NodeResult> {
    const headers = this.parseHeaders(node.data['headersList']);
    const lookupColumn = interpolateTemplate(
      String(node.data['lookupColumn'] ?? headers[0] ?? ''),
      context.data,
    ).trim();
    const rawLookup = String(node.data['lookupValue'] ?? '*').trim();
    // Never use full chat {{message}} as lookup filter — prefer chat-extracted id, else *
    const fromChat = chatIntent?.lookupValue?.trim();
    let lookupValue = fromChat
      ? fromChat
      : interpolateTemplate(rawLookup, context.data).trim();
    if (
      !fromChat &&
      (rawLookup.includes('{{message}}') ||
        lookupValue === String(context.data['message'] ?? '').trim())
    ) {
      lookupValue = '*';
    }
    const matchMode = String(node.data['matchMode'] ?? 'all_rows');
    const matchAllRows =
      forceAll ||
      chatIntent?.matchAllRows === true ||
      (!fromChat && matchMode === 'all_rows') ||
      lookupValue === '*' ||
      lookupValue === '';
    const matchAll =
      !chatIntent?.matchFirst &&
      (matchAllRows ||
        matchMode === 'all' ||
        matchMode === 'all_matching' ||
        !!fromChat);

    if (!lookupColumn) {
      return {
        output: context.data,
        error: 'Google Sheets update_matching: set Lookup column (e.g. Ticket)',
      };
    }

    const sheetData = await this.sheets.readRows(
      spreadsheetId,
      this.qualifyRange(sheetName, 'A1:ZZ'),
    );
    if (!sheetData.length) {
      return {
        output: context.data,
        error: 'Google Sheets: sheet is empty',
      };
    }

    const headerRow = (sheetData[0] ?? []).map((h) => String(h ?? '').trim());
    const effectiveHeaders = headers.length ? headers : headerRow;
    const lookupIdx = effectiveHeaders.findIndex(
      (h) => h.toLowerCase() === lookupColumn.toLowerCase(),
    );
    if (lookupIdx < 0) {
      return {
        output: context.data,
        error: `Lookup column "${lookupColumn}" not found. Headers: ${effectiveHeaders.join(', ')}`,
      };
    }

    const updates = this.resolveColumnUpdates(
      node,
      context,
      effectiveHeaders,
    );
    if (!updates.length) {
      return {
        output: context.data,
        error:
          'No columns to update — tick/fill columns you want to change (leave others empty)',
      };
    }

    const matchedRowNumbers: number[] = []; // 1-based sheet row numbers
    for (let i = 1; i < sheetData.length; i++) {
      const cell = String(sheetData[i]?.[lookupIdx] ?? '').trim();
      // all_rows / * → every non-empty Ticket (or lookup) cell
      // otherwise exact value match (case-insensitive)
      const match = matchAllRows
        ? cell.length > 0
        : cell.toLowerCase() === lookupValue.toLowerCase();
      if (!match) continue;
      matchedRowNumbers.push(i + 1); // sheet row (header is row 1)
      if (!matchAll) break;
    }

    if (!matchedRowNumbers.length) {
      return {
        output: {
          ...context.data,
          googleSheets: {
            ok: false,
            operation: 'update_matching',
            spreadsheetId,
            sheetName,
            lookupColumn,
            lookupValue,
            matchedRows: 0,
            message: `No rows matched ${lookupColumn}=${lookupValue || '(empty)'}`,
          },
        },
        error: `No rows matched ${lookupColumn} = "${lookupValue}"`,
      };
    }

    const batch: { range: string; values: string[][] }[] = [];
    for (const rowNum of matchedRowNumbers) {
      for (const u of updates) {
        const letter = this.sheets.columnIndexToLetter(u.colIndex);
        batch.push({
          range: this.qualifyRange(sheetName, `${letter}${rowNum}`),
          values: [[u.value]],
        });
      }
    }

    if (dryRun) {
      this.logger.log(
        `Google Sheets dry-run update_matching: ${matchedRowNumbers.length} row(s), ${updates.length} col(s)`,
      );
      return {
        output: {
          ...context.data,
          googleSheets: {
            ok: true,
            dryRun: true,
            operation: 'update_matching',
            spreadsheetId,
            sheetName,
            lookupColumn,
            lookupValue,
            matchAll,
            matchedRows: matchedRowNumbers.length,
            matchedRowNumbers,
            columnsUpdated: updates.map((u) => u.header),
            previewUpdates: updates,
            clientEmail: this.sheets.getClientEmail(),
            hint: 'Dry Run ON — set Dry Run = false to write',
          },
        },
      };
    }

    const result = await this.sheets.batchUpdateValues(spreadsheetId, batch);
    return {
      output: {
        ...context.data,
        googleSheets: {
          ok: true,
          operation: 'update_matching',
          spreadsheetId,
          sheetName,
          lookupColumn,
          lookupValue,
          matchAll,
          matchedRows: matchedRowNumbers.length,
          matchedRowNumbers,
          columnsUpdated: updates.map((u) => u.header),
          totalUpdatedCells: result.totalUpdatedCells,
        },
      },
    };
  }

  /** Delete rows matching Lookup column / value (panel Execute or chat). */
  private async runDeleteMatching(
    node: WorkflowNode,
    context: ExecutionContext,
    spreadsheetId: string,
    sheetName: string,
    dryRun: boolean,
  ): Promise<NodeResult> {
    const headers = this.parseHeaders(node.data['headersList']);
    const lookupColumn = interpolateTemplate(
      String(node.data['lookupColumn'] ?? headers[0] ?? ''),
      context.data,
    ).trim();
    const rawLookup = String(node.data['lookupValue'] ?? '*').trim();
    let lookupValue = interpolateTemplate(rawLookup, context.data).trim();
    if (rawLookup.includes('{{message}}')) lookupValue = '*';
    const matchMode = String(node.data['matchMode'] ?? 'first');
    const matchAllRows =
      matchMode === 'all_rows' || lookupValue === '*' || lookupValue === '';
    const matchAll =
      matchAllRows || matchMode === 'all' || matchMode === 'all_matching';

    if (!lookupColumn) {
      return {
        output: context.data,
        error: 'Delete: set Lookup column (e.g. Ticket)',
      };
    }

    const sheetData = await this.sheets.readRows(
      spreadsheetId,
      this.qualifyRange(sheetName, 'A1:ZZ'),
    );
    if (!sheetData.length) {
      return {
        output: context.data,
        error: 'Google Sheets: sheet is empty',
      };
    }

    const headerRow = (sheetData[0] ?? []).map((h) => String(h ?? '').trim());
    const effectiveHeaders = headers.length ? headers : headerRow;
    const lookupIdx = effectiveHeaders.findIndex(
      (h) => h.toLowerCase() === lookupColumn.toLowerCase(),
    );
    if (lookupIdx < 0) {
      return {
        output: context.data,
        error: `Lookup column "${lookupColumn}" not found`,
      };
    }

    const matchedRowNumbers: number[] = [];
    for (let i = 1; i < sheetData.length; i++) {
      const cell = String(sheetData[i]?.[lookupIdx] ?? '').trim();
      const match = matchAllRows
        ? cell.length > 0
        : cell.toLowerCase() === lookupValue.toLowerCase();
      if (!match) continue;
      matchedRowNumbers.push(i + 1);
      if (!matchAll) break;
    }

    if (!matchedRowNumbers.length) {
      return {
        output: {
          ...context.data,
          googleSheets: {
            ok: false,
            operation: 'delete_matching',
            matchedRows: 0,
            message: `No rows matched ${lookupColumn}=${lookupValue || '*'}`,
          },
        },
        error: `No rows to delete for ${lookupColumn} = "${lookupValue}"`,
      };
    }

    if (dryRun) {
      return {
        output: {
          ...context.data,
          googleSheets: {
            ok: true,
            dryRun: true,
            operation: 'delete_matching',
            spreadsheetId,
            sheetName,
            lookupColumn,
            lookupValue,
            matchedRows: matchedRowNumbers.length,
            matchedRowNumbers,
            hint: 'Dry Run ON — set Dry Run = false to delete',
          },
        },
      };
    }

    const sheetId = await this.sheets.getSheetId(spreadsheetId, sheetName);
    if (sheetId == null) {
      return {
        output: context.data,
        error: `Sheet tab "${sheetName}" not found for delete`,
      };
    }

    const result = await this.sheets.deleteRows(
      spreadsheetId,
      sheetId,
      matchedRowNumbers,
    );
    return {
      output: {
        ...context.data,
        googleSheets: {
          ok: true,
          operation: 'delete_matching',
          spreadsheetId,
          sheetName,
          lookupColumn,
          lookupValue,
          matchedRows: result.deleted,
          matchedRowNumbers,
        },
      },
    };
  }

  /**
   * Columns to write: selectedColumns list, OR any columnMap entry with a value
   * after interpolate (empty string = skip that column on filter-update).
   */
  private resolveColumnUpdates(
    node: WorkflowNode,
    context: ExecutionContext,
    headers: string[],
  ): { header: string; colIndex: number; value: string }[] {
    const map = this.parseColumnMap(node.data['columnMap']);
    const selected = this.parseHeaders(node.data['columnsToUpdate']);
    const out: { header: string; colIndex: number; value: string }[] = [];

    for (let i = 0; i < headers.length; i++) {
      const header = headers[i];
      if (selected.length && !selected.includes(header)) continue;
      if (!(header in map) && selected.length === 0) continue;
      if (!(header in map)) continue;
      const raw = String(map[header] ?? '');
      // Skip untouched columns unless explicitly selected with empty → clear cell
      if (!selected.length && !raw.trim()) continue;
      const value = interpolateTemplate(raw, context.data);
      if (!selected.length && !value.trim() && !raw.trim()) continue;
      out.push({ header, colIndex: i, value });
    }
    return out;
  }

  private buildFullRow(
    node: WorkflowNode,
    context: ExecutionContext,
  ): string[] {
    const headers = this.parseHeaders(node.data['headersList']);
    const map = this.parseColumnMap(node.data['columnMap']);
    if (headers.length && Object.keys(map).length) {
      return headers.map((h) =>
        interpolateTemplate(String(map[h] ?? ''), context.data),
      );
    }

    const rowValues = String(node.data['rowValues'] ?? '').trim();
    if (rowValues) {
      return rowValues
        .split('|')
        .map((part) => interpolateTemplate(part.trim(), context.data));
    }

    const cols = [
      String(node.data['colDate'] ?? '{{date}}'),
      String(node.data['colStart'] ?? '{{startTime}}'),
      String(node.data['colEnd'] ?? '{{endTime}}'),
      String(node.data['colDuration'] ?? '{{duration}}'),
      String(node.data['colTicket'] ?? '{{ticket}}'),
      String(node.data['colTask'] ?? '{{aiResponse}}{{task}}{{message}}'),
    ];
    return cols.map((c) => interpolateTemplate(c, context.data));
  }

  private parseHeaders(raw: unknown): string[] {
    if (Array.isArray(raw)) return raw.map(String);
    if (typeof raw === 'string' && raw.trim()) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) return parsed.map(String);
      } catch {
        return raw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      }
    }
    return [];
  }

  private parseColumnMap(raw: unknown): Record<string, string> {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return raw as Record<string, string>;
    }
    if (typeof raw === 'string' && raw.trim()) {
      try {
        return JSON.parse(raw) as Record<string, string>;
      } catch {
        return {};
      }
    }
    return {};
  }

  private extractSpreadsheetId(input: string): string {
    if (!input) return '';
    const m = input.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
    if (m?.[1]) return m[1];
    return input.replace(/[?#].*$/, '').trim();
  }

  private qualifyRange(sheetName: string, range: string): string {
    if (!range) return `'${sheetName.replace(/'/g, "''")}'!A:Z`;
    if (range.includes('!')) return range;
    return `'${sheetName.replace(/'/g, "''")}'!${range}`;
  }
}
