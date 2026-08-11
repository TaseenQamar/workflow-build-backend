import { Injectable, Logger } from '@nestjs/common';
import { SlackProvider } from '../../integration/providers/slack.provider';
import { OpenAiProvider } from '../../integration/providers/openai.provider';
import { SheetPostMarkService } from '../../integration/sheet-post-mark.service';
import { interpolateTemplate } from '../../common/utils/interpolate';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowNode,
} from '../../common/types/workflow.types';

@Injectable()
export class SlackHandler implements NodeHandler {
  readonly type = 'slack' as const;
  private readonly logger = new Logger(SlackHandler.name);

  constructor(
    private readonly slack: SlackProvider,
    private readonly openai: OpenAiProvider,
    private readonly sheetMark: SheetPostMarkService,
  ) {}

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const sheetSummary = String(
      context.data['sheetSummary'] ??
        context.data['sheetUpdateMessage'] ??
        '',
    );
    const spreadsheetUrl = String(context.data['spreadsheetUrl'] ?? '');
    const spreadsheetTitle = String(context.data['spreadsheetTitle'] ?? '');
    const userMessage = String(
      context.data['message'] ?? context.data['body'] ?? '',
    );
    const aiResponse = String(context.data['aiResponse'] ?? '');

    const defaultMessage =
      String(context.data['slackNotifyBody'] ?? '') ||
      [
        'Cluster Valley — automation update',
        spreadsheetTitle ? `Sheet: ${spreadsheetTitle}` : '',
        sheetSummary ? `Result: ${sheetSummary}` : '',
        spreadsheetUrl ? `Open: ${spreadsheetUrl}` : '',
        userMessage ? `User: ${userMessage}` : '',
        aiResponse ? `AI: ${aiResponse.slice(0, 400)}` : '',
      ]
        .filter(Boolean)
        .join('\n');

    const messageTemplate = String(
      node.data['message'] ??
        context.data['slackMessage'] ??
        (defaultMessage || 'Workflow notification'),
    );
    const message = interpolateTemplate(messageTemplate, {
      ...context.data,
      sheetSummary,
      emailNotifyBody: String(context.data['emailNotifyBody'] ?? defaultMessage),
      slackNotifyBody: defaultMessage,
    }).trim();

    const finalMessage = (() => {
      let msg =
        !message || message === 'Hello!' || message === 'Workflow notification'
          ? defaultMessage
          : message;
      const stamp = String(
        context.data['scheduledAtLocal'] ?? context.data['postStamp'] ?? '',
      ).trim();
      if (stamp && msg && !msg.includes(stamp)) {
        msg = `${msg}\n\n${stamp}`;
      }
      return msg;
    })();

    const channel = interpolateTemplate(
      String(node.data['channel'] ?? context.data['slackChannel'] ?? ''),
      context.data,
    ).trim();

    const imagePrompt = this.resolveImagePrompt(node, context, userMessage);
    const wantImage = this.shouldGenerateImage(node, imagePrompt, context);

    try {
      if (wantImage && imagePrompt) {
        const generated = await this.openai.generateImage(imagePrompt);
        if (generated.demoMode || generated.error || !generated.buffer.length) {
          const textResult = await this.slack.sendMessage(
            [
              finalMessage || defaultMessage,
              '',
              `⚠️ Image not generated: ${generated.error || 'demo / missing key'}`,
              `Prompt was: ${imagePrompt.slice(0, 200)}`,
            ]
              .filter(Boolean)
              .join('\n'),
            channel || undefined,
          );
          return this.finish(context, {
            ...context.data,
            slack: {
              ...textResult,
              bodyPreview: finalMessage.slice(0, 200),
              imagePrompt,
              imagePosted: false,
              imageError: generated.error,
            },
            sheetSummary,
            imagePrompt,
          }, textResult.sent === true && !textResult.demoMode);
        }

        const caption = (finalMessage || defaultMessage || imagePrompt).slice(
          0,
          500,
        );

        if (generated.url?.startsWith('http')) {
          try {
            const posted = await this.slack.sendImageUrl({
              imageUrl: generated.url,
              channel: channel || undefined,
              caption,
              altText: imagePrompt.slice(0, 200),
            });
            return this.finish(context, {
              ...context.data,
              slack: {
                ...posted,
                bodyPreview: caption.slice(0, 200),
                imagePrompt,
                revisedPrompt: generated.revisedPrompt,
                imageProvider: generated.provider,
              },
              sheetSummary,
              imagePrompt,
              generatedImage: {
                ok: true,
                prompt: imagePrompt,
                provider: generated.provider,
                via: 'image_url',
              },
            }, posted.sent === true && !posted.demoMode);
          } catch (urlErr) {
            this.logger.warn(
              `Slack image URL failed: ${
                urlErr instanceof Error ? urlErr.message : String(urlErr)
              }`,
            );
          }
        }

        try {
          const upload = await this.slack.uploadFile({
            buffer: generated.buffer,
            filename: `cluster-valley-${Date.now()}.${
              generated.mimeType.includes('jpeg') ||
              generated.mimeType.includes('jpg')
                ? 'jpg'
                : 'png'
            }`,
            channel: channel || undefined,
            title: 'Cluster Valley AI image',
            initialComment: caption,
          });
          return this.finish(context, {
            ...context.data,
            slack: {
              ...upload,
              bodyPreview: caption.slice(0, 200),
              imagePrompt,
              revisedPrompt: generated.revisedPrompt,
              imageProvider: generated.provider,
            },
            sheetSummary,
            imagePrompt,
            generatedImage: {
              ok: upload.imagePosted === true || upload.sent === true,
              prompt: imagePrompt,
              fileId: upload.fileId,
              provider: generated.provider,
              via: 'upload',
            },
          }, upload.sent === true && !upload.demoMode);
        } catch (uploadErr) {
          const umsg =
            uploadErr instanceof Error ? uploadErr.message : String(uploadErr);
          if (generated.url?.startsWith('http')) {
            const textResult = await this.slack.sendMessage(
              `${caption}\n\n🖼️ Image: ${generated.url}`,
              channel || undefined,
            );
            return this.finish(context, {
              ...context.data,
              slack: {
                ...textResult,
                bodyPreview: caption.slice(0, 200),
                imagePrompt,
                imageError: umsg,
                imageLink: generated.url,
              },
              sheetSummary,
              imagePrompt,
            }, textResult.sent === true && !textResult.demoMode);
          }
          throw uploadErr;
        }
      }

      const result = await this.slack.sendMessage(
        finalMessage || defaultMessage,
        channel || undefined,
      );
      return this.finish(context, {
        ...context.data,
        slack: { ...result, bodyPreview: finalMessage.slice(0, 200) },
        sheetSummary,
      }, result.sent === true && !result.demoMode);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return this.finish(
        context,
        {
          ...context.data,
          slack: {
            sent: false,
            channel: channel || '(default)',
            message: finalMessage,
            error: msg,
            imagePrompt: imagePrompt || undefined,
            hint:
              'Check Settings → Slack (chat:write + files:write) and invite the bot.',
          },
          sheetSummary,
        },
        false,
      );
    }
  }

  private async finish(
    context: ExecutionContext,
    output: Record<string, unknown>,
    slackOk: boolean,
  ): Promise<NodeResult> {
    return this.sheetMark.finish(context, output, slackOk);
  }

  private shouldGenerateImage(
    node: WorkflowNode,
    imagePrompt: string,
    context: ExecutionContext,
  ): boolean {
    if (!imagePrompt.trim()) return false;
    const flag = String(
      node.data['generateImage'] ?? context.data['generateImage'] ?? '',
    )
      .trim()
      .toLowerCase();
    if (flag === 'true' || flag === 'yes' || flag === '1' || flag === 'on') {
      return true;
    }
    if (context.data['slackImagePrompt'] || context.data['_wantSlackImage']) {
      return true;
    }
    return false;
  }

  private resolveImagePrompt(
    node: WorkflowNode,
    context: ExecutionContext,
    userMessage: string,
  ): string {
    const fromArg = String(
      context.data['slackImagePrompt'] ??
        node.data['imagePrompt'] ??
        context.data['imagePrompt'] ??
        '',
    ).trim();
    if (fromArg) {
      return interpolateTemplate(fromArg, context.data).trim();
    }

    const fromChat = this.extractImagePromptFromChat(userMessage);
    if (fromChat) return fromChat;

    const flag = String(node.data['generateImage'] ?? '')
      .trim()
      .toLowerCase();
    if (
      (flag === 'true' || flag === 'yes' || context.data['_wantSlackImage']) &&
      userMessage.trim().length >= 8 &&
      !/^(hi|hello|hey|thanks|ok|bye)\b/i.test(userMessage.trim())
    ) {
      return userMessage.trim().slice(0, 1000);
    }

    return '';
  }

  private extractImagePromptFromChat(message: string): string | null {
    const text = String(message ?? '').trim();
    if (!text) return null;
    const patterns = [
      /(?:generate|create|make|draw)\s+(?:an?\s+)?(?:image|picture|pic|art)\s+(?:of\s+|for\s+|:)?\s*(.+)$/i,
      /(?:image|picture|pic)\s*(?:prompt)?\s*[:\-–]\s*(.+)$/i,
      /(?:image|tasveer|photo)\s+(?:banao|bana|generate)\s*[:\-–]?\s*(.+)$/i,
      /slack\s+(?:pe|par)?\s+(?:image|tasveer)\s*[:\-–]?\s*(.+)$/i,
    ];
    for (const re of patterns) {
      const m = text.match(re);
      if (m?.[1]?.trim() && m[1].trim().length >= 3) {
        return m[1].trim().replace(/["']/g, '').slice(0, 1000);
      }
    }
    return null;
  }
}
