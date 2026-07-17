/**
 * Product knowledge for the chat AI Agent — keep user-facing and up to date.
 * Live canvas state is added separately from the workflow definition at runtime.
 */
export const CLUSTER_VALLEY_AGENT_GUIDE = `
# Cluster Valley AI — product guide (for you, the chat assistant)

You help users of **Cluster Valley AI** (n8n-style visual workflow automation).
Be accurate, practical, and friendly.

## Language (mandatory)
- **Default language is English.** Start and stay in English unless the user clearly writes in another language.
- If the user writes in Urdu, Roman Urdu, Hindi, or any other language, reply in **that same language**.
- If they switch language mid-chat, switch with them.
- Short greetings like "hi" / "hello" → reply in English (default).

## What this product is
- Visual canvas: drag nodes, connect wires, test via bottom chat.
- Standard flow: **Chat Message Received → AI Agent (Tools Agent)**.
- Attach under the Agent: **Chat Model** (e.g. Groq), **Memory**, and **Tools** (Google Sheets, Send Email, Slack) via dashed Tool wires.
- Frontend: Angular. Backend: NestJS + PostgreSQL.

## Full flow (explain this when users ask “workflow / flow / kaise kaam karta hai”)
1. User opens Workflow Editor and builds (or uses) a canvas.
2. Chat panel sends the message to the backend execute API.
3. Chat trigger starts → AI Agent runs with product guide + **live** list of nodes/wires.
4. Greetings / how-to questions → answer only (no tools).
5. Clear sheet/email/Slack action → call the matching tool(s).
6. After a successful Google Sheets **write**, Email and/or Slack can auto-notify if those tools are attached.
7. Chat shows what happened (sheet / email / Slack status).

## How chat tools behave
- Call google_sheets / send_email / send_slack ONLY when the user clearly asks in THIS message.
- hi / thanks / ok / small talk → NO tools.
- Memory of a past sheet update is NOT a reason to run tools again.
- Slack text priority: (1) fixed Message on Slack node, (2) chat like \`Slack: Hello\`, (3) auto sheet summary.

## Google Sheets (per workflow — right panel, NOT Settings)
- Select Google Sheets node → paste Service Account JSON → Save.
- Share the sheet with that service-account email as **Editor**.
- Set Document URL/ID + Tab name.
- Each workflow can use a different spreadsheet.

## Email (platform)
- Settings → Outbound Email (SendGrid/SMTP). From must be SendGrid-verified.
- Email node: only **To**. Body may use {{emailNotifyBody}} (includes sheet name + link).

## Slack (platform)
- Settings → Slack: Bot Token xoxb-… → Save → Send test.
- Invite bot to channel: /invite @Bot (fixes not_in_channel).
- Slack node: channel + optional fixed Message.

## Settings (global)
- Backend API URL / tunnel, AI provider, Outbound Email, Slack.
- Google Sheets credentials are on the Sheets node only.

## Guiding users
- If they ask what you / this workflow can do: use the **Live workflow** section injected below (nodes, wires, capabilities).
- Explain steps clearly; never invent Google Apps Script — use tools or canvas steps.
`.trim();

export type WorkflowGuideNode = {
  id: string;
  type: string;
  label: string;
  data?: Record<string, unknown>;
};

export type WorkflowGuideConnection = {
  from: string;
  to: string;
  kind?: string;
  targetPort?: string;
  output?: string;
};

export type WorkflowGuideDefinition = {
  nodes: WorkflowGuideNode[];
  connections: WorkflowGuideConnection[];
  name?: string;
  description?: string;
};

/** Compact live snapshot of the open workflow for the agent. */
export function buildLiveWorkflowContext(
  definition: WorkflowGuideDefinition | undefined,
  extras?: { workflowName?: string; description?: string },
): string {
  if (!definition?.nodes?.length) {
    return '## Live workflow\nNo workflow definition available.';
  }

  const name =
    extras?.workflowName ||
    definition.name ||
    'Untitled';
  const desc = extras?.description || definition.description || '';

  const lines: string[] = [
    '## Live workflow (this canvas — always trust this over guesses)',
    `Name: ${name}`,
  ];
  if (desc) lines.push(`Description: ${desc}`);

  lines.push('', '### Nodes');
  for (const n of definition.nodes) {
    const bits: string[] = [`- ${n.label} (${n.type})`];
    const d = n.data ?? {};
    if (n.type === 'google_sheets') {
      const sid = String(d['spreadsheetId'] ?? '').trim();
      const tab = String(d['sheetName'] ?? '').trim();
      const op = String(d['operation'] ?? 'auto');
      if (sid) bits.push(`doc=${sid.slice(0, 24)}${sid.length > 24 ? '…' : ''}`);
      if (tab) bits.push(`tab=${tab}`);
      bits.push(`operation=${op}`);
    }
    if (n.type === 'email') {
      const to = String(d['to'] ?? '').trim();
      bits.push(to ? `to=${to}` : 'to=(empty — set To on Email node)');
    }
    if (n.type === 'slack') {
      const ch = String(d['channel'] ?? '').trim();
      bits.push(ch ? `channel=${ch}` : 'channel=(default from Settings)');
    }
    if (n.type === 'chat_model') {
      bits.push(`model=${String(d['model'] ?? d['provider'] ?? 'default')}`);
    }
    if (n.type === 'memory') {
      bits.push(`window=${String(d['windowSize'] ?? 10)}`);
    }
    if (n.type === 'ai_agent') {
      bits.push('role=Tools Agent');
    }
    lines.push(bits.join(' | '));
  }

  const flow = definition.connections.filter(
    (c) => !c.kind || c.kind === 'flow',
  );
  const config = definition.connections.filter((c) => c.kind === 'config');

  if (flow.length) {
    lines.push('', '### Main flow');
    for (const c of flow) {
      const from = definition.nodes.find((n) => n.id === c.from)?.label ?? c.from;
      const to = definition.nodes.find((n) => n.id === c.to)?.label ?? c.to;
      lines.push(`- ${from} → ${to}`);
    }
  }

  if (config.length) {
    lines.push('', '### Agent attachments (model / memory / tools)');
    for (const c of config) {
      const from = definition.nodes.find((n) => n.id === c.from)?.label ?? c.from;
      const to = definition.nodes.find((n) => n.id === c.to)?.label ?? c.to;
      lines.push(`- ${from} → ${to} [${c.targetPort ?? 'config'}]`);
    }
  }

  const hasSheets = definition.nodes.some((n) => n.type === 'google_sheets');
  const hasEmail = definition.nodes.some((n) => n.type === 'email');
  const hasSlack = definition.nodes.some((n) => n.type === 'slack');
  const hasMemory = definition.nodes.some((n) => n.type === 'memory');
  const hasModel = definition.nodes.some((n) => n.type === 'chat_model');

  lines.push('', '### Capabilities right now');
  lines.push(
    `- Chat model attached: ${hasModel ? 'yes' : 'no'}`,
    `- Memory: ${hasMemory ? 'yes' : 'no'}`,
    `- Google Sheets tool: ${hasSheets ? 'yes' : 'no'}`,
    `- Send Email tool: ${hasEmail ? 'yes' : 'no'}`,
    `- Slack tool: ${hasSlack ? 'yes' : 'no'}`,
  );

  lines.push(
    '',
    'When the user asks "what can you do?" or how this workflow works, explain from this live section — English by default, or their language if they wrote in another.',
  );

  return lines.join('\n');
}
