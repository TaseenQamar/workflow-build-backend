import { Injectable, Logger } from '@nestjs/common';
import { createHmac, randomBytes } from 'crypto';
import { interpolateTemplate } from '../../common/utils/interpolate';
import { SheetPostMarkService } from '../../integration/sheet-post-mark.service';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowNode,
} from '../../common/types/workflow.types';

/**
 * Post content to Facebook Page via Graph API.
 * Same daily sheet queue as LinkedIn: Schedule → Sheets → Facebook.
 * Caption column + ImagePrompt → AI public URL when ImageUrl empty.
 */
@Injectable()
export class FacebookHandler implements NodeHandler {
  readonly type = 'facebook' as const;
  private readonly logger = new Logger(FacebookHandler.name);

  constructor(private readonly sheetMark: SheetPostMarkService) {}

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const isScheduled =
      context.data['_scheduled'] === true ||
      context.data['triggerType'] === 'schedule';
    const fromAgentTool = String(node.data['fromAgentTool'] ?? '') === 'true';
    const skipSocial = context.data['_skipDownstreamSocial'] === true;
    const allowSocial = context.data['_allowSocialPost'] === true;
    // Chat → Agent → Facebook: post only when Agent allowed it (user asked) or schedule
    if (!isScheduled && !fromAgentTool && (skipSocial || !allowSocial)) {
      this.logger.log('Facebook skipped — chat did not request a post');
      return {
        output: {
          ...context.data,
          facebook: {
            skipped: true,
            reason: skipSocial ? 'agent_skip_social' : 'no_post_intent',
            hint: 'Say “Facebook pe post karo” / “post to Facebook” to post the next sheet row.',
          },
        },
      };
    }

    const pageId = interpolateTemplate(
      String(node.data['pageId'] ?? ''),
      context.data,
    ).trim();
    const accessToken = interpolateTemplate(
      String(node.data['accessToken'] ?? ''),
      context.data,
    ).trim();

    // Caption: Agent already loaded nextPost from Sheets — prefer that over a wrong column (e.g. Date)
    const captionColumn = interpolateTemplate(
      String(node.data['captionColumn'] ?? '').trim(),
      context.data,
    ).trim();
    let message = '';
    const agentCaption = this.sheetMark.resolveCaption(context);
    const hasSheetRowData =
      !!context.data['_sheetMark'] || !!context.data['nextPost'];
    if (hasSheetRowData && agentCaption) {
      message = agentCaption;
      this.logger.log(
        `Facebook caption from Agent/sheet row: ${message.slice(0, 80)}`,
      );
    } else if (captionColumn) {
      message = this.sheetMark.resolveSheetColumn(context, captionColumn);
      if (message) {
        context.data['message'] = message;
        this.logger.log(
          `Facebook caption from sheet column "${captionColumn}": ${message.slice(0, 80)}`,
        );
      }
    }
    if (!message) {
      message =
        interpolateTemplate(
          String(node.data['message'] ?? '{{message}}'),
      context.data,
        ).trim() || this.sheetMark.resolveCaption(context);
    }
    // Never post the cron instruction text as the Facebook caption
    if (
      /^scheduled\s+run/i.test(message) ||
      /call google_sheets/i.test(message) ||
      /do not wait for/i.test(message)
    ) {
      message = this.sheetMark.resolveCaption(context);
    }

    // Every-minute / schedule: append live stamp so posts stay unique
    const stamp = String(
      context.data['scheduledAtLocal'] ?? context.data['postStamp'] ?? '',
    ).trim();
    if (stamp && message && !message.includes(stamp)) {
      message = `${message}\n\n${stamp}`;
    } else if (stamp && !message) {
      message = stamp;
    }

    const link =
      interpolateTemplate(
        String(node.data['link'] ?? '{{link}}'),
        context.data,
      ).trim() || this.sheetMark.resolveLink(context);

    // Optional ImagePrompt / ImageUrl column overrides from sheet
    const imagePromptColumn = interpolateTemplate(
      String(node.data['imagePromptColumn'] ?? '').trim(),
      context.data,
    ).trim();
    const imageUrlColumn = interpolateTemplate(
      String(node.data['imageUrlColumn'] ?? '').trim(),
      context.data,
    ).trim();
    if (imagePromptColumn) {
      const fromCol = this.sheetMark.resolveSheetColumn(
        context,
        imagePromptColumn,
      );
      if (fromCol) {
        context.data['imagePrompt'] = fromCol;
        context.data['slackImagePrompt'] = fromCol;
      }
    }
    if (imageUrlColumn) {
      const fromCol = this.sheetMark.resolveSheetColumn(context, imageUrlColumn);
      if (/^https:\/\//i.test(fromCol)) {
        context.data['imageUrl'] = fromCol;
      }
    }

    const nodeImageUrl = interpolateTemplate(
      String(node.data['imageUrl'] ?? '{{imageUrl}}'),
      context.data,
    ).trim();
    const nodeImagePrompt = interpolateTemplate(
      String(node.data['imagePrompt'] ?? '{{imagePrompt}}'),
      context.data,
    ).trim();
    if (/^https:\/\//i.test(nodeImageUrl)) {
      context.data['imageUrl'] = nodeImageUrl;
    }
    if (nodeImagePrompt && !nodeImagePrompt.includes('{{')) {
      context.data['imagePrompt'] = nodeImagePrompt;
      context.data['slackImagePrompt'] = nodeImagePrompt;
    }

    const dryRun = String(node.data['dryRun'] ?? 'false') === 'true';
    const wantImage =
      !!this.sheetMark.getImagePrompt(context) ||
      /^https:\/\//i.test(this.sheetMark.getExistingImageUrl(context)) ||
      String(node.data['generateImage'] ?? context.data['generateImage'] ?? '')
        .toLowerCase() === 'true';

    // Facebook Graph needs a public HTTPS URL (generate via Pollinations/OpenAI if needed)
    const resolved = await this.sheetMark.resolvePublicImageUrl(context);
    let imageUrl = resolved.url;
    let imageGenerated = resolved.generated;
    let imageError = resolved.error;
    let imagePrompt = this.sheetMark.getImagePrompt(context);
    if (imageError) {
      this.logger.warn(`Facebook image: ${imageError}`);
    }
    if (imageUrl) {
      this.logger.log(
        `Facebook image ready: generated=${imageGenerated} url=${imageUrl.slice(0, 80)}`,
      );
    }

    // Schedule/chat with ImagePrompt: don't silently fall back to text-only
    if (wantImage && !/^https:\/\//i.test(imageUrl)) {
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          facebook: {
            posted: false,
            reason: 'image_required',
            imageError: imageError || 'No public image URL from ImagePrompt/URL',
            imagePrompt,
          },
        },
        false,
        `Facebook image not generated: ${imageError || 'empty image (check ImagePrompt column + internet / OpenAI)'}`,
      );
    }

    if (!message && !imageUrl) {
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          facebook: {
            posted: false,
            reason: 'empty message and no image',
            imageError,
        },
        },
        false,
      );
    }

    if (dryRun || !pageId || !accessToken) {
      this.logger.log(
        `Facebook dry-run: text=${message.slice(0, 60)} image=${!!imageUrl}`,
      );
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          facebook: {
            posted: false,
            dryRun: true,
            preview: {
              pageId,
              message,
              link,
              captionColumn: captionColumn || undefined,
              hasImage: !!imageUrl,
              imageGenerated,
              imageUrl: imageUrl || undefined,
              imagePrompt,
            },
            hint:
              !pageId || !accessToken
                ? 'Add Facebook Page ID + Page Access Token on the node; set dryRun=false'
                : 'dryRun=true — set dryRun=false for live posts',
          },
        },
        false,
      );
    }

    try {
    if (imageUrl) {
      if (!/^https:\/\//i.test(imageUrl)) {
          return this.sheetMark.finish(
            context,
            {
              ...context.data,
              facebook: {
                posted: false,
                reason: 'image_required',
                imageError: 'imageUrl must be a public HTTPS URL',
                imagePrompt,
              },
            },
            false,
            'Facebook imageUrl must be a public HTTPS URL',
          );
      }

      const photoUrl = new URL(
        `https://graph.facebook.com/v21.0/${pageId}/photos`,
      );
      const photoBody = new URLSearchParams();
      photoBody.set('url', imageUrl);
      if (message) photoBody.set('caption', message);
        // Public on Page — otherwise only admins may see the post
        photoBody.set('published', 'true');
      photoBody.set('access_token', accessToken);

      const photoRes = await fetch(photoUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: photoBody,
      });
      const photoData = (await photoRes.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
        const photoBodyStr = JSON.stringify(photoData);
        const isDuplicate =
          !photoRes.ok &&
          (/duplicate/i.test(photoBodyStr) ||
            /already/i.test(String(photoData['error'] ?? '')));

        if (isDuplicate) {
          this.logger.warn(
            `Facebook duplicate photo — treating as success so sheet queue advances`,
          );
          return this.sheetMark.finish(
            context,
            {
              ...context.data,
              facebook: {
                posted: true,
                duplicate: true,
                type: 'photo',
                response: photoData,
                message,
                imagePosted: true,
                imageGenerated,
                imageUrl,
                imagePrompt,
                hint: 'Content already on Facebook — Post column marked success',
              },
              ...(imageUrl ? { imageUrl } : {}),
              ...(imagePrompt ? { imagePrompt } : {}),
            },
            true,
          );
        }

      if (!photoRes.ok) {
          return this.sheetMark.finish(
            context,
            {
              ...context.data,
              facebook: {
                posted: false,
                error: photoData,
                imagePosted: false,
                imageError,
                imageUrl,
                imagePrompt,
                hint: this.facebookTokenHint(photoData),
              },
            },
            false,
            this.formatFacebookApiError(photoRes.status, photoData),
          );
        }

        return this.sheetMark.finish(
          context,
          {
          ...context.data,
          facebook: {
            posted: true,
            type: 'photo',
            id: photoData['id'] ?? photoData['post_id'],
              pageId,
            message,
              imagePosted: true,
              imageGenerated,
            imageUrl,
              imagePrompt,
              imageError,
              publicUrl: `https://www.facebook.com/${pageId}`,
              hint: `Posted on Page ID ${pageId}. Share this same Page URL publicly (profile.php?id must match this ID).`,
          },
            ...(imageUrl ? { imageUrl } : {}),
            ...(imagePrompt ? { imagePrompt } : {}),
        },
          true,
        );
    }

    const url = new URL(`https://graph.facebook.com/v21.0/${pageId}/feed`);
    const body = new URLSearchParams();
    body.set('message', message);
      body.set('published', 'true');
    body.set('access_token', accessToken);
    if (link) body.set('link', link);

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const data = (await res.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
      const bodyStr = JSON.stringify(data);
      const isDuplicate =
        !res.ok &&
        (/duplicate/i.test(bodyStr) ||
          /already/i.test(String(data['error'] ?? '')));

      if (isDuplicate) {
        this.logger.warn(
          `Facebook duplicate feed — treating as success so sheet queue advances`,
        );
        return this.sheetMark.finish(
          context,
          {
            ...context.data,
            facebook: {
              posted: true,
              duplicate: true,
              type: 'feed',
              response: data,
              message,
              link: link || null,
              hint: 'Content already on Facebook — Post column marked success',
            },
          },
          true,
        );
      }

    if (!res.ok) {
        return this.sheetMark.finish(
          context,
          {
            ...context.data,
            facebook: {
              posted: false,
              error: data,
              message,
              hint: this.facebookTokenHint(data),
            },
          },
          false,
          this.formatFacebookApiError(res.status, data),
        );
      }

      return this.sheetMark.finish(
        context,
        {
        ...context.data,
        facebook: {
          posted: true,
          type: 'feed',
          id: data['id'],
          message,
          link: link || null,
            imagePosted: false,
          },
        },
        true,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return this.sheetMark.finish(
        context,
        { ...context.data, facebook: { posted: false, error: msg } },
        false,
        msg,
      );
    }
  }

  private facebookTokenHint(data: Record<string, unknown>): string | undefined {
    const err = data['error'] as Record<string, unknown> | undefined;
    const msg = String(err?.['message'] ?? data['message'] ?? '');
    const code = Number(err?.['code'] ?? 0);
    if (/publish_actions/i.test(msg)) {
      return (
        'Wrong token type: you pasted a User token. Need a Page Access Token from GET /me/accounts (not “Get User Access Token”).'
      );
    }
    if (
      code === 190 ||
      /session has expired|expired|invalid.*token|OAuthException/i.test(msg)
    ) {
      return 'Page Access Token expired — Graph API Explorer se naya long-lived Page token lo, Facebook node pe paste karke Save karo.';
    }
    if (code === 200 || /pages_manage_posts|permission/i.test(msg)) {
      return 'Page token needs pages_manage_posts + pages_read_engagement; use Page token from /me/accounts as Page admin.';
    }
    return undefined;
  }

  private formatFacebookApiError(
    status: number,
    data: Record<string, unknown>,
  ): string {
    const err = data['error'] as Record<string, unknown> | undefined;
    const msg = String(err?.['message'] ?? JSON.stringify(data));
    const code = Number(err?.['code'] ?? 0);
    if (/publish_actions/i.test(msg)) {
      return (
        `Facebook rejected the token: publish_actions is deprecated. ` +
        `You are using a USER token. Fix: Graph API Explorer → Get User Token (with pages_manage_posts + pages_read_engagement) → ` +
        `GET /me/accounts → copy the Page's access_token (NOT the user token) → paste on Facebook node → Save.`
      );
    }
    if (
      code === 190 ||
      /session has expired|expired|invalid.*token/i.test(msg)
    ) {
      return (
        `Facebook token expired (OAuth ${code || status}). ` +
        `Get a new Page Access Token: Graph API Explorer → User token → GET /me/accounts → copy that Page's access_token → paste on Facebook node → Save. ` +
        `Tip: exchange for a long-lived token so it lasts ~60 days.`
      );
    }
    if (
      code === 200 ||
      status === 403 ||
      /pages_manage_posts|pages_read_engagement|permission/i.test(msg)
    ) {
      return (
        `Facebook permission error (#200). Page token needs pages_manage_posts + pages_read_engagement, ` +
        `and your Facebook user must be a Page admin. Re-generate Page token with those permissions in Graph API Explorer, paste on the node, Save.`
      );
    }
    return `Facebook API ${status}: ${msg.slice(0, 400)}`;
  }

  private isCasualChatMessage(message: string): boolean {
    const text = String(message ?? '').trim();
    if (!text) return true;
    if (
      /^(hi|hii+|hello|hey+|yo|sup|salam|assalamu?\s*alaikum|asalam|ok+|okay|k|thanks|thank\s*you|thx|ty|bye|goodbye|good\s*morning|good\s*night|good\s*evening|hmm+|yes|no|yep|nope|haan|han|nahi|ji|theek|thik|acha|accha|great|cool|nice|wow|lol|haha)\s*[!.?؟]*$/i.test(
        text,
      )
    ) {
      return true;
    }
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
}

/**
 * Instagram Graph API — image + caption (Business/Creator account linked to FB Page).
 * Flow: Schedule/Chat → AI Agent (Sheets tool) → Instagram (main wire).
 */
@Injectable()
export class InstagramHandler implements NodeHandler {
  readonly type = 'instagram' as const;
  private readonly logger = new Logger(InstagramHandler.name);

  constructor(private readonly sheetMark: SheetPostMarkService) {}

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const isScheduled =
      context.data['_scheduled'] === true ||
      context.data['triggerType'] === 'schedule';
    const fromAgentTool = String(node.data['fromAgentTool'] ?? '') === 'true';
    const skipSocial = context.data['_skipDownstreamSocial'] === true;
    const allowSocial = context.data['_allowSocialPost'] === true;
    if (!isScheduled && !fromAgentTool && (skipSocial || !allowSocial)) {
      this.logger.log('Instagram skipped — chat did not request a post');
      return {
        output: {
          ...context.data,
          instagram: {
            skipped: true,
            reason: skipSocial ? 'agent_skip_social' : 'no_post_intent',
            hint: 'Say “Instagram pe post karo” / “post to Instagram” to post the next sheet row.',
          },
        },
      };
    }

    const igUserId = interpolateTemplate(
      String(node.data['igUserId'] ?? ''),
      context.data,
    ).trim();
    const accessToken = interpolateTemplate(
      String(node.data['accessToken'] ?? ''),
      context.data,
    ).trim();

    const captionColumn = interpolateTemplate(
      String(node.data['captionColumn'] ?? '').trim(),
      context.data,
    ).trim();
    let caption = '';
    // User-selected Description column wins (same as Facebook UX)
    if (captionColumn) {
      caption = this.sheetMark.resolveSheetColumn(context, captionColumn);
      if (caption) {
        context.data['message'] = caption;
        this.logger.log(
          `Instagram caption from sheet column "${captionColumn}": ${caption.slice(0, 80)}`,
        );
      }
    }
    if (!caption) {
      caption = this.sheetMark.resolveCaption(context);
    }
    if (!caption) {
      caption = interpolateTemplate(
        String(node.data['caption'] ?? '{{message}}'),
      context.data,
    ).trim();
    }

    const stamp = String(
      context.data['scheduledAtLocal'] ?? context.data['postStamp'] ?? '',
    ).trim();
    if (stamp && caption && !caption.includes(stamp)) {
      caption = `${caption}\n\n${stamp}`;
    } else if (stamp && !caption) {
      caption = stamp;
    }

    const imagePromptColumn = interpolateTemplate(
      String(node.data['imagePromptColumn'] ?? '').trim(),
      context.data,
    ).trim();
    const imageUrlColumn = interpolateTemplate(
      String(node.data['imageUrlColumn'] ?? '').trim(),
      context.data,
    ).trim();
    if (imagePromptColumn) {
      const fromCol = this.sheetMark.resolveSheetColumn(
        context,
        imagePromptColumn,
      );
      if (fromCol) {
        context.data['imagePrompt'] = fromCol;
        context.data['slackImagePrompt'] = fromCol;
      }
    }
    if (imageUrlColumn) {
      const fromCol = this.sheetMark.resolveSheetColumn(context, imageUrlColumn);
      if (/^https:\/\//i.test(fromCol)) {
        context.data['imageUrl'] = fromCol;
      }
    }

    const nodeImageUrl = interpolateTemplate(
      String(node.data['imageUrl'] ?? '{{imageUrl}}'),
      context.data,
    ).trim();
    const nodeImagePrompt = interpolateTemplate(
      String(node.data['imagePrompt'] ?? '{{imagePrompt}}'),
      context.data,
    ).trim();
    if (/^https:\/\//i.test(nodeImageUrl)) {
      context.data['imageUrl'] = nodeImageUrl;
    }
    if (nodeImagePrompt && !nodeImagePrompt.includes('{{')) {
      context.data['imagePrompt'] = nodeImagePrompt;
      context.data['slackImagePrompt'] = nodeImagePrompt;
    }

    const dryRun = String(node.data['dryRun'] ?? 'false') === 'true';
    const wantImage =
      !!this.sheetMark.getImagePrompt(context) ||
      /^https:\/\//i.test(this.sheetMark.getExistingImageUrl(context)) ||
      String(node.data['generateImage'] ?? context.data['generateImage'] ?? '')
        .toLowerCase() === 'true';

    const resolved = await this.sheetMark.resolvePublicImageUrl(context);
    let imageUrl = resolved.url;
    const imageGenerated = resolved.generated;
    const imageError = resolved.error;
    const imagePrompt = this.sheetMark.getImagePrompt(context);
    if (imageError) this.logger.warn(`Instagram image: ${imageError}`);
    if (imageUrl) {
      this.logger.log(
        `Instagram image ready: generated=${imageGenerated} url=${imageUrl.slice(0, 80)}`,
      );
    }

    if (wantImage && !/^https:\/\//i.test(imageUrl)) {
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          instagram: {
            posted: false,
            reason: 'image_required',
            imageError: imageError || 'No public image URL from ImagePrompt/URL',
            imagePrompt,
            hint: 'Instagram requires a public HTTPS image (ImagePrompt or ImageUrl column).',
          },
        },
        false,
        `Instagram image not generated: ${imageError || 'empty image'}`,
      );
    }

    if (!imageUrl) {
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          instagram: {
            posted: false,
            reason: 'image_required',
            hint: 'Instagram posts need an image — set ImagePrompt or ImageUrl on the sheet row.',
          },
        },
        false,
        'Instagram requires an image',
      );
    }

    if (dryRun || !igUserId || !accessToken) {
      this.logger.log(
        `Instagram dry-run: caption=${caption.slice(0, 60)} image=${!!imageUrl}`,
      );
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          instagram: {
            posted: false,
            dryRun: true,
            preview: { igUserId, caption, imageUrl, imageGenerated },
            hint:
              !igUserId || !accessToken
                ? 'Add Instagram Business User ID + Page Access Token; set dryRun=false'
                : 'dryRun=true — set dryRun=false for live posts',
          },
        },
        false,
      );
    }

    try {
    const createUrl = new URL(
      `https://graph.facebook.com/v21.0/${igUserId}/media`,
    );
      const createBody = new URLSearchParams();
      createBody.set('image_url', imageUrl);
      if (caption) createBody.set('caption', caption);
      createBody.set('access_token', accessToken);

      const createRes = await fetch(createUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: createBody,
      });
    const createData = (await createRes.json().catch(() => ({}))) as {
      id?: string;
      error?: unknown;
    };
    if (!createRes.ok || !createData.id) {
        return this.sheetMark.finish(
          context,
          {
            ...context.data,
            instagram: {
              posted: false,
              error: createData,
              igUserId,
              hint: this.instagramHint(createData),
            },
          },
          false,
          `Instagram container error: ${JSON.stringify(createData).slice(0, 280)}`,
        );
      }

      const creationId = createData.id;
      const ready = await this.waitForMediaContainer(
        creationId,
        accessToken,
      );
      if (!ready.ok) {
        return this.sheetMark.finish(
          context,
          {
            ...context.data,
            instagram: {
              posted: false,
              error: ready.error,
              creationId,
              igUserId,
              hint: ready.hint,
            },
          },
          false,
          `Instagram media not ready: ${ready.hint || JSON.stringify(ready.error)}`,
        );
      }

    const publishUrl = new URL(
      `https://graph.facebook.com/v21.0/${igUserId}/media_publish`,
    );
      const pubBody = new URLSearchParams();
      pubBody.set('creation_id', creationId);
      pubBody.set('access_token', accessToken);

      const pubRes = await fetch(publishUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: pubBody,
      });
    const pubData = (await pubRes.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    if (!pubRes.ok) {
        return this.sheetMark.finish(
          context,
          {
            ...context.data,
            instagram: {
              posted: false,
              error: pubData,
              creationId,
              igUserId,
              hint: this.instagramHint(pubData),
            },
          },
          false,
          `Instagram publish error: ${JSON.stringify(pubData).slice(0, 280)}`,
        );
      }

      this.logger.log(
        `Instagram posted igUserId=${igUserId} id=${String(pubData['id'] ?? '')}`,
      );
      return this.sheetMark.finish(
        context,
        {
        ...context.data,
          instagram: {
            posted: true,
            id: pubData['id'],
            igUserId,
            caption,
            imageUrl,
            imagePosted: true,
            imageGenerated,
            imagePrompt,
          },
          ...(imageUrl ? { imageUrl } : {}),
          ...(imagePrompt ? { imagePrompt } : {}),
        },
        true,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return this.sheetMark.finish(
        context,
        { ...context.data, instagram: { posted: false, error: msg } },
        false,
        msg,
      );
    }
  }

  private async waitForMediaContainer(
    creationId: string,
    accessToken: string,
  ): Promise<{ ok: boolean; error?: unknown; hint?: string }> {
    for (let i = 0; i < 12; i++) {
      const statusUrl = new URL(
        `https://graph.facebook.com/v21.0/${creationId}`,
      );
      statusUrl.searchParams.set('fields', 'status_code,status');
      statusUrl.searchParams.set('access_token', accessToken);
      const res = await fetch(statusUrl);
      const data = (await res.json().catch(() => ({}))) as {
        status_code?: string;
        status?: string;
        error?: unknown;
      };
      const code = String(data.status_code ?? '').toUpperCase();
      if (code === 'FINISHED' || code === 'PUBLISHED') {
        return { ok: true };
      }
      if (code === 'ERROR' || code === 'EXPIRED') {
        return {
          ok: false,
          error: data,
          hint: `Media container ${code}. Check image URL is public HTTPS JPG/PNG.`,
        };
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    return {
      ok: false,
      hint: 'Media container timed out (still processing). Try again or use a smaller public image URL.',
    };
  }

  private instagramHint(data: unknown): string | undefined {
    const raw = JSON.stringify(data ?? '');
    if (/OAuthException|Session has expired|Error validating access token/i.test(raw)) {
      return 'Token expired or invalid — use a Page Access Token linked to the IG Business account.';
    }
    if (/instagram_content_publish|permission/i.test(raw)) {
      return 'Need Instagram permissions: instagram_basic + instagram_content_publish on the Page token.';
    }
    if (/does not support|business|creator/i.test(raw)) {
      return 'Use Instagram Business/Creator account ID (not personal). Link IG to your Facebook Page first.';
    }
    if (/image_url|download|url/i.test(raw)) {
      return 'image_url must be a public HTTPS image Facebook can download (ImagePrompt generates one).';
    }
    return undefined;
  }
}

/**
 * LinkedIn UGC post (same sheet queue as Slack).
 * ImagePrompt / ImageUrl → generate or download → Assets API upload → IMAGE share.
 */
@Injectable()
export class LinkedInHandler implements NodeHandler {
  readonly type = 'linkedin' as const;
  private readonly logger = new Logger(LinkedInHandler.name);

  constructor(private readonly sheetMark: SheetPostMarkService) {}

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const isScheduled =
      context.data['_scheduled'] === true ||
      context.data['triggerType'] === 'schedule';
    const fromAgentTool = String(node.data['fromAgentTool'] ?? '') === 'true';
    const skipSocial = context.data['_skipDownstreamSocial'] === true;
    const allowSocial = context.data['_allowSocialPost'] === true;
    if (!isScheduled && !fromAgentTool && (skipSocial || !allowSocial)) {
      this.logger.log('LinkedIn skipped — chat did not request a post');
      return {
        output: {
          ...context.data,
          linkedin: {
            skipped: true,
            reason: skipSocial ? 'agent_skip_social' : 'no_post_intent',
            hint: 'Say “LinkedIn pe post karo” / “post to LinkedIn” to post.',
          },
        },
      };
    }

    const accessToken = interpolateTemplate(
      String(node.data['accessToken'] ?? ''),
      context.data,
    ).trim();
    const authorUrn = interpolateTemplate(
      String(node.data['authorUrn'] ?? ''),
      context.data,
    ).trim();

    // Caption: Agent sheet row first; column override only if no nextPost
    const captionColumn = interpolateTemplate(
      String(node.data['captionColumn'] ?? '').trim(),
      context.data,
    ).trim();
    let text = '';
    const agentCaption = this.sheetMark.resolveCaption(context);
    const hasSheetRowData =
      !!context.data['_sheetMark'] || !!context.data['nextPost'];
    if (hasSheetRowData && agentCaption) {
      text = agentCaption;
      this.logger.log(
        `LinkedIn caption from Agent/sheet row: ${text.slice(0, 80)}`,
      );
    } else if (captionColumn) {
      text = this.sheetMark.resolveSheetColumn(context, captionColumn);
      if (text) {
        context.data['message'] = text;
        this.logger.log(
          `LinkedIn caption from sheet column "${captionColumn}": ${text.slice(0, 80)}`,
        );
      }
    }
    if (!text) {
      text =
        interpolateTemplate(
          String(node.data['text'] ?? '{{message}}'),
          context.data,
        ).trim() || this.sheetMark.resolveCaption(context);
    }
    if (
      /^scheduled\s+run/i.test(text) ||
      /call google_sheets/i.test(text) ||
      /do not wait for/i.test(text)
    ) {
      text = this.sheetMark.resolveCaption(context);
    }

    // Every-minute / schedule: append live stamp so posts stay unique + show real time
    const stamp = String(
      context.data['scheduledAtLocal'] ?? context.data['postStamp'] ?? '',
    ).trim();
    if (stamp && text && !text.includes(stamp)) {
      text = `${text}\n\n${stamp}`;
    } else if (stamp && !text) {
      text = stamp;
    }

    // Optional ImagePrompt / ImageUrl column overrides from sheet
    const imagePromptColumn = interpolateTemplate(
      String(node.data['imagePromptColumn'] ?? '').trim(),
      context.data,
    ).trim();
    const imageUrlColumn = interpolateTemplate(
      String(node.data['imageUrlColumn'] ?? '').trim(),
      context.data,
    ).trim();
    if (imagePromptColumn) {
      const fromCol = this.sheetMark.resolveSheetColumn(
        context,
        imagePromptColumn,
      );
      if (fromCol) {
        context.data['imagePrompt'] = fromCol;
        context.data['slackImagePrompt'] = fromCol;
      }
    }
    if (imageUrlColumn) {
      const fromCol = this.sheetMark.resolveSheetColumn(context, imageUrlColumn);
      if (/^https:\/\//i.test(fromCol)) {
        context.data['imageUrl'] = fromCol;
      }
    }

    // Node template overrides (blank {{…}} ignored)
    const nodeImageUrl = interpolateTemplate(
      String(node.data['imageUrl'] ?? '{{imageUrl}}'),
      context.data,
    ).trim();
    const nodeImagePrompt = interpolateTemplate(
      String(node.data['imagePrompt'] ?? '{{imagePrompt}}'),
      context.data,
    ).trim();
    if (/^https:\/\//i.test(nodeImageUrl)) {
      context.data['imageUrl'] = nodeImageUrl;
    }
    if (nodeImagePrompt && !nodeImagePrompt.includes('{{')) {
      context.data['imagePrompt'] = nodeImagePrompt;
      context.data['slackImagePrompt'] = nodeImagePrompt;
    }

    const dryRun = String(node.data['dryRun'] ?? 'false') === 'true';
    const wantImage =
      !!this.sheetMark.getImagePrompt(context) ||
      /^https:\/\//i.test(this.sheetMark.getExistingImageUrl(context)) ||
      String(node.data['generateImage'] ?? context.data['generateImage'] ?? '')
        .toLowerCase() === 'true';

    const image = await this.sheetMark.resolveImageBinary(context);
    if (image.error) {
      this.logger.warn(`LinkedIn image: ${image.error}`);
    }
    if (image.generated || image.buffer.length) {
      this.logger.log(
        `LinkedIn image ready: ${image.buffer.length}b generated=${image.generated} prompt=${(image.prompt || '').slice(0, 60)}`,
      );
    }

    // Schedule/chat with ImagePrompt: don't silently fall back to text-only
    // (text-only then retry → LinkedIn DUPLICATE_POST loop)
    if (wantImage && !image.buffer.length) {
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          linkedin: {
            posted: false,
            reason: 'image_required',
            imageError: image.error || 'No image buffer from ImagePrompt/URL',
            imagePrompt: image.prompt || this.sheetMark.getImagePrompt(context),
          },
        },
        false,
        `LinkedIn image not generated: ${image.error || 'empty image (check ImagePrompt column + internet / OpenAI)'}`,
      );
    }

    if (!text && !image.buffer.length) {
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          linkedin: {
            posted: false,
            reason: 'empty text and no image',
            imageError: image.error,
          },
        },
        false,
      );
    }

    if (dryRun || !accessToken || !authorUrn) {
      this.logger.log(
        `LinkedIn dry-run: text=${text.slice(0, 60)} image=${image.buffer.length}b`,
      );
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          linkedin: {
            posted: false,
            dryRun: true,
            preview: {
              authorUrn,
              text,
              captionColumn: captionColumn || undefined,
              hasImage: image.buffer.length > 0,
              imageGenerated: image.generated,
              imageUrl: image.url || undefined,
              imagePrompt: image.prompt,
            },
            hint:
              !accessToken || !authorUrn
                ? 'Needs LinkedIn access token + author URN; set dryRun=false'
                : 'dryRun=true — set dryRun=false for live posts',
          },
        },
        false,
      );
    }

    try {
      let assetUrn = '';
      let imagePosted = false;
      let imageError: string | undefined = image.error;

      if (image.buffer.length) {
        try {
          assetUrn = await this.uploadImageAsset(
            accessToken,
            authorUrn,
            image.buffer,
            image.mimeType || 'image/png',
          );
          imagePosted = true;
          this.logger.log(`LinkedIn asset uploaded: ${assetUrn}`);
        } catch (uploadErr) {
          imageError =
            uploadErr instanceof Error ? uploadErr.message : String(uploadErr);
          this.logger.warn(`LinkedIn image upload failed: ${imageError}`);
          // Image was required / available — don't fall back to text-only
          return this.sheetMark.finish(
            context,
            {
              ...context.data,
              linkedin: { posted: false, imageError },
            },
            false,
            `LinkedIn image upload failed: ${imageError}`,
          );
        }
      }

      const shareContent: Record<string, unknown> = {
        shareCommentary: { text: text || image.prompt || ' ' },
        shareMediaCategory: assetUrn ? 'IMAGE' : 'NONE',
      };
      if (assetUrn) {
        shareContent['media'] = [
          {
            status: 'READY',
            description: {
              text: (text || image.prompt || 'Image').slice(0, 200),
            },
            media: assetUrn,
            title: { text: (image.prompt || 'Post').slice(0, 200) },
          },
        ];
    }

    const res = await fetch('https://api.linkedin.com/v2/ugcPosts', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'X-Restli-Protocol-Version': '2.0.0',
      },
      body: JSON.stringify({
        author: authorUrn,
        lifecycleState: 'PUBLISHED',
        specificContent: {
            'com.linkedin.ugc.ShareContent': shareContent,
        },
        visibility: {
          'com.linkedin.ugc.MemberNetworkVisibility': 'PUBLIC',
        },
      }),
    });

      const data = (await res.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const bodyStr = JSON.stringify(data);
      const isDuplicate =
        !res.ok &&
        (/DUPLICATE_POST/i.test(bodyStr) ||
          /duplicate/i.test(String(data['message'] ?? '')) ||
          /duplicate/i.test(String(data['code'] ?? '')));

      // Already live on LinkedIn — mark Post=success so schedule advances
      if (isDuplicate) {
        this.logger.warn(
          `LinkedIn DUPLICATE_POST — treating as success so sheet queue advances`,
        );
        return this.sheetMark.finish(
          context,
          {
            ...context.data,
            linkedin: {
              posted: true,
              duplicate: true,
              response: data,
              text,
              imagePosted,
              imageGenerated: image.generated,
              imageUrl: image.url || undefined,
              imagePrompt: image.prompt,
              assetUrn: assetUrn || undefined,
              hint: 'Content already posted on LinkedIn — Post column marked success',
            },
            ...(image.url ? { imageUrl: image.url } : {}),
            ...(image.prompt ? { imagePrompt: image.prompt } : {}),
          },
          true,
        );
      }

    if (!res.ok) {
        return this.sheetMark.finish(
          context,
          {
            ...context.data,
            linkedin: {
              posted: false,
              error: data,
              imagePosted,
              imageError,
              assetUrn: assetUrn || undefined,
            },
          },
          false,
          `LinkedIn API ${res.status}: ${bodyStr}`,
        );
      }

      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          linkedin: {
            posted: true,
            response: data,
            text,
            imagePosted,
            imageGenerated: image.generated,
            imageUrl: image.url || undefined,
            imagePrompt: image.prompt,
            imageError,
            assetUrn: assetUrn || undefined,
          },
          ...(image.url ? { imageUrl: image.url } : {}),
          ...(image.prompt ? { imagePrompt: image.prompt } : {}),
        },
        true,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return this.sheetMark.finish(
        context,
        { ...context.data, linkedin: { posted: false, error: msg } },
        false,
        msg,
      );
    }
  }

  /** Register + PUT binary → digitalmediaAsset URN for UGC IMAGE posts. */
  private async uploadImageAsset(
    accessToken: string,
    authorUrn: string,
    buffer: Buffer,
    mimeType: string,
  ): Promise<string> {
    const registerRes = await fetch(
      'https://api.linkedin.com/v2/assets?action=registerUpload',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          'X-Restli-Protocol-Version': '2.0.0',
        },
        body: JSON.stringify({
          registerUploadRequest: {
            recipes: ['urn:li:digitalmediaRecipe:feedshare-image'],
            owner: authorUrn,
            serviceRelationships: [
              {
                relationshipType: 'OWNER',
                identifier: 'urn:li:userGeneratedContent',
              },
            ],
          },
        }),
      },
    );

    const registerBody = (await registerRes.json().catch(() => ({}))) as {
      value?: {
        asset?: string;
        uploadMechanism?: Record<
          string,
          { uploadUrl?: string; headers?: Record<string, string> }
        >;
      };
      message?: string;
    };

    if (!registerRes.ok) {
      throw new Error(
        `registerUpload ${registerRes.status}: ${JSON.stringify(registerBody)}`,
      );
    }

    const value = registerBody.value;
    const asset = value?.asset?.trim();
    const uploadMeta =
      value?.uploadMechanism?.[
        'com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest'
      ];
    const uploadUrl = uploadMeta?.uploadUrl?.trim();
    if (!asset || !uploadUrl) {
      throw new Error(
        `registerUpload missing asset/uploadUrl: ${JSON.stringify(registerBody)}`,
      );
    }

    const uploadHeaders: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': mimeType || 'application/octet-stream',
      ...(uploadMeta?.headers || {}),
    };

    const uploadRes = await fetch(uploadUrl, {
      method: 'PUT',
      headers: uploadHeaders,
      body: new Uint8Array(buffer),
    });

    if (!uploadRes.ok) {
      const errText = await uploadRes.text().catch(() => '');
      throw new Error(
        `asset upload ${uploadRes.status}: ${errText.slice(0, 300)}`,
      );
    }

    return asset;
  }
}

/**
 * WhatsApp Cloud API (Meta) — text and/or image to a recipient.
 * Flow: Schedule/Chat → AI Agent (Sheets tool) → WhatsApp (main wire).
 */
@Injectable()
export class WhatsAppHandler implements NodeHandler {
  readonly type = 'whatsapp' as const;
  private readonly logger = new Logger(WhatsAppHandler.name);

  constructor(private readonly sheetMark: SheetPostMarkService) {}

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const isScheduled =
      context.data['_scheduled'] === true ||
      context.data['triggerType'] === 'schedule';
    const fromAgentTool = String(node.data['fromAgentTool'] ?? '') === 'true';
    const skipSocial = context.data['_skipDownstreamSocial'] === true;
    const allowSocial = context.data['_allowSocialPost'] === true;
    if (!isScheduled && !fromAgentTool && (skipSocial || !allowSocial)) {
      this.logger.log('WhatsApp skipped — chat did not request a post');
      return {
        output: {
          ...context.data,
          whatsapp: {
            skipped: true,
            reason: skipSocial ? 'agent_skip_social' : 'no_post_intent',
            hint: 'Say “WhatsApp pe bhejo” / “send on WhatsApp” to send the next sheet row.',
          },
        },
      };
    }

    const phoneNumberId = interpolateTemplate(
      String(node.data['phoneNumberId'] ?? ''),
      context.data,
    ).trim();
    const accessToken = interpolateTemplate(
      String(node.data['accessToken'] ?? ''),
      context.data,
    ).trim();
    const toRaw = interpolateTemplate(
      String(node.data['to'] ?? context.data['whatsappTo'] ?? ''),
      context.data,
    ).trim();
    const to = this.normalizePhone(toRaw);

    const captionColumn = interpolateTemplate(
      String(node.data['captionColumn'] ?? '').trim(),
      context.data,
    ).trim();
    let message = '';
    const agentCaption = this.sheetMark.resolveCaption(context);
    const hasSheetRowData =
      !!context.data['_sheetMark'] || !!context.data['nextPost'];
    if (hasSheetRowData && agentCaption) {
      message = agentCaption;
      this.logger.log(
        `WhatsApp text from Agent/sheet row: ${message.slice(0, 80)}`,
      );
    } else if (captionColumn) {
      message = this.sheetMark.resolveSheetColumn(context, captionColumn);
      if (message) {
        context.data['message'] = message;
        this.logger.log(
          `WhatsApp text from sheet column "${captionColumn}": ${message.slice(0, 80)}`,
        );
      }
    }
    if (!message) {
      message = this.sheetMark.resolveCaption(context);
    }
    if (!message) {
      message = interpolateTemplate(
        String(node.data['message'] ?? '{{message}}'),
        context.data,
      ).trim();
    }

    const stamp = String(
      context.data['scheduledAtLocal'] ?? context.data['postStamp'] ?? '',
    ).trim();
    if (stamp && message && !message.includes(stamp)) {
      message = `${message}\n\n${stamp}`;
    } else if (stamp && !message) {
      message = stamp;
    }

    const imagePromptColumn = interpolateTemplate(
      String(node.data['imagePromptColumn'] ?? '').trim(),
      context.data,
    ).trim();
    const imageUrlColumn = interpolateTemplate(
      String(node.data['imageUrlColumn'] ?? '').trim(),
      context.data,
    ).trim();
    if (imagePromptColumn) {
      const fromCol = this.sheetMark.resolveSheetColumn(
        context,
        imagePromptColumn,
      );
      if (fromCol) {
        context.data['imagePrompt'] = fromCol;
        context.data['slackImagePrompt'] = fromCol;
      }
    }
    if (imageUrlColumn) {
      const fromCol = this.sheetMark.resolveSheetColumn(context, imageUrlColumn);
      if (/^https:\/\//i.test(fromCol)) {
        context.data['imageUrl'] = fromCol;
      }
    }

    const nodeImageUrl = interpolateTemplate(
      String(node.data['imageUrl'] ?? '{{imageUrl}}'),
      context.data,
    ).trim();
    if (/^https:\/\//i.test(nodeImageUrl)) {
      context.data['imageUrl'] = nodeImageUrl;
    }
    const nodeImagePrompt = interpolateTemplate(
      String(node.data['imagePrompt'] ?? '{{imagePrompt}}'),
      context.data,
    ).trim();
    if (nodeImagePrompt && !nodeImagePrompt.includes('{{')) {
      context.data['imagePrompt'] = nodeImagePrompt;
      context.data['slackImagePrompt'] = nodeImagePrompt;
    }

    const dryRun = String(node.data['dryRun'] ?? 'false') === 'true';
    const templateName = interpolateTemplate(
      String(node.data['templateName'] ?? '').trim(),
      context.data,
    ).trim();
    const templateLanguage =
      interpolateTemplate(
        String(node.data['templateLanguage'] ?? 'en_US').trim(),
        context.data,
      ).trim() || 'en_US';

    const wantImage =
      !!this.sheetMark.getImagePrompt(context) ||
      /^https:\/\//i.test(this.sheetMark.getExistingImageUrl(context)) ||
      String(node.data['generateImage'] ?? context.data['generateImage'] ?? '')
        .toLowerCase() === 'true';

    const resolved = await this.sheetMark.resolvePublicImageUrl(context);
    const imageUrl = resolved.url;
    const imageGenerated = resolved.generated;
    const imageError = resolved.error;
    const imagePrompt = this.sheetMark.getImagePrompt(context);
    if (imageError) this.logger.warn(`WhatsApp image: ${imageError}`);

    if (wantImage && !/^https:\/\//i.test(imageUrl) && !templateName) {
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          whatsapp: {
            posted: false,
            reason: 'image_required',
            imageError: imageError || 'No public image URL',
            imagePrompt,
          },
        },
        false,
        `WhatsApp image not ready: ${imageError || 'empty'}`,
      );
    }

    if (!message && !imageUrl && !templateName) {
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          whatsapp: {
            posted: false,
            reason: 'empty message and no image',
          },
        },
        false,
      );
    }

    if (dryRun || !phoneNumberId || !accessToken || !to) {
      this.logger.log(
        `WhatsApp dry-run: to=${to} text=${message.slice(0, 60)} image=${!!imageUrl}`,
      );
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          whatsapp: {
            posted: false,
            dryRun: true,
            preview: {
              phoneNumberId,
              to,
              message,
              hasImage: !!imageUrl,
              imageUrl: imageUrl || undefined,
              templateName: templateName || undefined,
            },
            hint:
              !phoneNumberId || !accessToken || !to
                ? 'Add Phone Number ID + Access Token + recipient To (country code, e.g. 92300…); set dryRun=false'
                : 'dryRun=true — set dryRun=false for live send',
          },
        },
        false,
      );
    }

    try {
      let payload: Record<string, unknown>;
      if (templateName) {
        payload = {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to,
          type: 'template',
          template: {
            name: templateName,
            language: { code: templateLanguage },
          },
        };
      } else if (/^https:\/\//i.test(imageUrl)) {
        payload = {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to,
          type: 'image',
          image: {
            link: imageUrl,
            ...(message ? { caption: message.slice(0, 1024) } : {}),
          },
        };
      } else {
        payload = {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to,
          type: 'text',
          text: { preview_url: false, body: message.slice(0, 4096) },
        };
      }

      const url = `https://graph.facebook.com/v21.0/${phoneNumberId}/messages`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      const data = (await res.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      if (!res.ok) {
        return this.sheetMark.finish(
          context,
          {
            ...context.data,
            whatsapp: {
              posted: false,
              error: data,
              to,
              phoneNumberId,
              hint: this.whatsappHint(data),
            },
          },
          false,
          `WhatsApp send failed: ${JSON.stringify(data).slice(0, 280)}`,
        );
      }

      const messages = data['messages'] as Array<{ id?: string }> | undefined;
      const msgId = messages?.[0]?.id ?? data['id'];
      this.logger.log(
        `WhatsApp sent to=${to} id=${String(msgId ?? '')} type=${String(payload['type'])}`,
      );
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          whatsapp: {
            posted: true,
            sent: true,
            id: msgId,
            to,
            phoneNumberId,
            message,
            imageUrl: imageUrl || undefined,
            imagePosted: !!imageUrl && !templateName,
            imageGenerated,
            imagePrompt,
            type: payload['type'],
          },
          ...(imageUrl ? { imageUrl } : {}),
          ...(imagePrompt ? { imagePrompt } : {}),
        },
        true,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return this.sheetMark.finish(
        context,
        { ...context.data, whatsapp: { posted: false, error: msg } },
        false,
        msg,
      );
    }
  }

  private normalizePhone(raw: string): string {
    const digits = String(raw ?? '').replace(/\D/g, '');
    return digits;
  }

  private whatsappHint(data: unknown): string | undefined {
    const raw = JSON.stringify(data ?? '');
    if (/OAuthException|Session has expired|access token/i.test(raw)) {
      return 'Token invalid/expired — use WhatsApp Cloud API token from Meta Developer → WhatsApp → API Setup.';
    }
    if (/template|131047|132000|132001/i.test(raw)) {
      return 'Outside 24h window you must use an approved WhatsApp message template (set Template Name on the node).';
    }
    if (/recipient|131026|not a valid/i.test(raw)) {
      return 'Recipient To must be full number with country code, digits only (e.g. 923001234567).';
    }
    if (/phone.?number.?id|100/i.test(raw)) {
      return 'Check Phone Number ID from Meta WhatsApp → API Setup.';
    }
    return undefined;
  }
}

/**
 * X (Twitter) API v2 — post tweet (+ optional image via media/upload v1.1).
 * Auth: OAuth 1.0a (API Key/Secret + Access Token/Secret) from developer.x.com.
 * Flow: Schedule/Chat → AI Agent (Sheets tool) → Twitter (main wire).
 */
@Injectable()
export class TwitterHandler implements NodeHandler {
  readonly type = 'twitter' as const;
  private readonly logger = new Logger(TwitterHandler.name);

  constructor(private readonly sheetMark: SheetPostMarkService) {}

  async execute(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<NodeResult> {
    const isScheduled =
      context.data['_scheduled'] === true ||
      context.data['triggerType'] === 'schedule';
    const fromAgentTool = String(node.data['fromAgentTool'] ?? '') === 'true';
    const skipSocial = context.data['_skipDownstreamSocial'] === true;
    const allowSocial = context.data['_allowSocialPost'] === true;
    if (!isScheduled && !fromAgentTool && (skipSocial || !allowSocial)) {
      this.logger.log('Twitter skipped — chat did not request a post');
    return {
      output: {
        ...context.data,
          twitter: {
            skipped: true,
            reason: skipSocial ? 'agent_skip_social' : 'no_post_intent',
            hint: 'Say “Twitter pe post karo” / “post on X” to post the next sheet row.',
          },
        },
      };
    }

    const apiKey = interpolateTemplate(
      String(node.data['apiKey'] ?? node.data['consumerKey'] ?? ''),
      context.data,
    ).trim();
    const apiSecret = interpolateTemplate(
      String(node.data['apiSecret'] ?? node.data['consumerSecret'] ?? ''),
      context.data,
    ).trim();
    const accessToken = interpolateTemplate(
      String(node.data['accessToken'] ?? ''),
      context.data,
    ).trim();
    const accessTokenSecret = interpolateTemplate(
      String(node.data['accessTokenSecret'] ?? ''),
      context.data,
    ).trim();

    const captionColumn = interpolateTemplate(
      String(node.data['captionColumn'] ?? '').trim(),
      context.data,
    ).trim();
    let message = '';
    const agentCaption = this.sheetMark.resolveCaption(context);
    const hasSheetRowData =
      !!context.data['_sheetMark'] || !!context.data['nextPost'];
    if (hasSheetRowData && agentCaption) {
      message = agentCaption;
      this.logger.log(
        `Twitter text from Agent/sheet row: ${message.slice(0, 80)}`,
      );
    } else if (captionColumn) {
      message = this.sheetMark.resolveSheetColumn(context, captionColumn);
      if (message) {
        context.data['message'] = message;
        this.logger.log(
          `Twitter text from sheet column "${captionColumn}": ${message.slice(0, 80)}`,
        );
      }
    }
    if (!message) {
      message = this.sheetMark.resolveCaption(context);
    }
    if (!message) {
      message = interpolateTemplate(
        String(node.data['message'] ?? node.data['text'] ?? '{{message}}'),
        context.data,
      ).trim();
    }

    const stamp = String(
      context.data['scheduledAtLocal'] ?? context.data['postStamp'] ?? '',
    ).trim();
    if (stamp && message && !message.includes(stamp)) {
      message = `${message}\n\n${stamp}`;
    } else if (stamp && !message) {
      message = stamp;
    }

    // X free/basic often 280 chars — keep tweetable length
    if (message.length > 280) {
      this.logger.warn(
        `Twitter text ${message.length} chars — truncating to 280`,
      );
      message = message.slice(0, 277) + '…';
    }

    const imagePromptColumn = interpolateTemplate(
      String(node.data['imagePromptColumn'] ?? '').trim(),
      context.data,
    ).trim();
    const imageUrlColumn = interpolateTemplate(
      String(node.data['imageUrlColumn'] ?? '').trim(),
      context.data,
    ).trim();
    if (imagePromptColumn) {
      const fromCol = this.sheetMark.resolveSheetColumn(
        context,
        imagePromptColumn,
      );
      if (fromCol) {
        context.data['imagePrompt'] = fromCol;
        context.data['slackImagePrompt'] = fromCol;
      }
    }
    if (imageUrlColumn) {
      const fromCol = this.sheetMark.resolveSheetColumn(context, imageUrlColumn);
      if (/^https:\/\//i.test(fromCol)) {
        context.data['imageUrl'] = fromCol;
      }
    }

    const nodeImageUrl = interpolateTemplate(
      String(node.data['imageUrl'] ?? '{{imageUrl}}'),
      context.data,
    ).trim();
    if (/^https:\/\//i.test(nodeImageUrl)) {
      context.data['imageUrl'] = nodeImageUrl;
    }
    const nodeImagePrompt = interpolateTemplate(
      String(node.data['imagePrompt'] ?? '{{imagePrompt}}'),
      context.data,
    ).trim();
    if (nodeImagePrompt && !nodeImagePrompt.includes('{{')) {
      context.data['imagePrompt'] = nodeImagePrompt;
      context.data['slackImagePrompt'] = nodeImagePrompt;
    }

    const dryRun = String(node.data['dryRun'] ?? 'false') === 'true';
    const wantImage =
      !!this.sheetMark.getImagePrompt(context) ||
      /^https:\/\//i.test(this.sheetMark.getExistingImageUrl(context)) ||
      String(node.data['generateImage'] ?? context.data['generateImage'] ?? '')
        .toLowerCase() === 'true';

    const resolved = await this.sheetMark.resolvePublicImageUrl(context);
    const imageUrl = resolved.url;
    const imageGenerated = resolved.generated;
    const imageError = resolved.error;
    const imagePrompt = this.sheetMark.getImagePrompt(context);
    if (imageError) this.logger.warn(`Twitter image: ${imageError}`);

    if (wantImage && !/^https:\/\//i.test(imageUrl)) {
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          twitter: {
            posted: false,
            reason: 'image_required',
            imageError: imageError || 'No public image URL',
            imagePrompt,
          },
        },
        false,
        `Twitter image not ready: ${imageError || 'empty'}`,
      );
    }

    if (!message && !imageUrl) {
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          twitter: { posted: false, reason: 'empty message and no image' },
        },
        false,
      );
    }

    const hasOauth1 = !!(apiKey && apiSecret && accessToken && accessTokenSecret);
    if (dryRun || !hasOauth1) {
      this.logger.log(
        `Twitter dry-run: text=${message.slice(0, 60)} image=${!!imageUrl}`,
      );
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          twitter: {
            posted: false,
            dryRun: true,
            preview: {
              message,
              hasImage: !!imageUrl,
              imageUrl: imageUrl || undefined,
            },
            hint: !hasOauth1
              ? 'Add API Key + API Secret + Access Token + Access Token Secret from developer.x.com (OAuth 1.0a); set dryRun=false'
              : 'dryRun=true — set dryRun=false for live tweet',
          },
        },
        false,
      );
    }

    try {
      let mediaId: string | undefined;
      let mediaUploadError: string | undefined;
      if (/^https:\/\//i.test(imageUrl)) {
        try {
          mediaId = await this.uploadMedia(
            imageUrl,
            apiKey,
            apiSecret,
            accessToken,
            accessTokenSecret,
          );
        } catch (mediaErr) {
          mediaUploadError =
            mediaErr instanceof Error ? mediaErr.message : String(mediaErr);
          this.logger.warn(
            `Twitter media upload soft-fail — posting text only: ${mediaUploadError}`,
          );
          if (!message.trim()) {
            return this.sheetMark.finish(
              context,
              {
                ...context.data,
                twitter: {
                  posted: false,
                  reason: 'image_upload_failed',
                  imageError: mediaUploadError,
                  hint: 'Media upload failed and no tweet text. Fix OAuth Read+Write keys or image URL.',
                },
              },
              false,
              mediaUploadError,
            );
          }
        }
      }

      const body: Record<string, unknown> = {
        text: message || (mediaId ? ' ' : ''),
      };
      if (mediaId) {
        body['media'] = { media_ids: [mediaId] };
      }

      const url = 'https://api.twitter.com/2/tweets';
      const auth = this.oauth1Header(
        'POST',
        url,
        {},
        apiKey,
        apiSecret,
        accessToken,
        accessTokenSecret,
      );
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: auth,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
      const rawText = await res.text().catch(() => '');
      let data: Record<string, unknown> = {};
      try {
        data = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
      } catch {
        data = { raw: rawText.slice(0, 300) };
      }
      if (!res.ok) {
        return this.sheetMark.finish(
          context,
          {
            ...context.data,
            twitter: {
              posted: false,
              error: data,
              httpStatus: res.status,
              imageError: mediaUploadError,
              hint: this.twitterHint(data) ?? this.twitterHint(rawText),
            },
          },
          false,
          `Twitter post failed: HTTP ${res.status} ${
            JSON.stringify(data).length > 2
              ? JSON.stringify(data).slice(0, 280)
              : rawText.slice(0, 280) || '(empty)'
          }`,
        );
      }

      const tweetData = data['data'] as { id?: string; text?: string } | undefined;
      const tweetId = tweetData?.id;
      this.logger.log(`Twitter posted id=${String(tweetId ?? '')}`);
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          twitter: {
            posted: true,
            id: tweetId,
            text: tweetData?.text ?? message,
            url: tweetId ? `https://x.com/i/web/status/${tweetId}` : undefined,
            imageUrl: imageUrl || undefined,
            imagePosted: !!mediaId,
            imageGenerated,
            imagePrompt,
            mediaId,
            ...(mediaUploadError
              ? {
                  imageError: mediaUploadError,
                  hint: 'Tweet posted as text only — media upload failed',
                }
              : {}),
          },
          ...(imageUrl ? { imageUrl } : {}),
          ...(imagePrompt ? { imagePrompt } : {}),
        },
        true,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return this.sheetMark.finish(
        context,
        { ...context.data, twitter: { posted: false, error: msg } },
        false,
        msg,
      );
    }
  }

  private async uploadMedia(
    imageUrl: string,
    apiKey: string,
    apiSecret: string,
    accessToken: string,
    accessTokenSecret: string,
  ): Promise<string> {
    const imgRes = await fetch(imageUrl);
    if (!imgRes.ok) {
      throw new Error(`Failed to download image: HTTP ${imgRes.status}`);
    }
    const buffer = Buffer.from(await imgRes.arrayBuffer());
    if (!buffer.length) {
      throw new Error('Downloaded image is empty');
    }
    // Simple upload limit ~5MB
    if (buffer.length > 5 * 1024 * 1024) {
      throw new Error(
        `Image too large for X simple upload (${Math.round(buffer.length / 1024)}KB). Use under 5MB.`,
      );
    }

    const uploadUrl = 'https://upload.twitter.com/1.1/media/upload.json';
    // media_data (base64) + x-www-form-urlencoded — Node FormData/multipart
    // often returns empty errors on upload.twitter.com
    const mediaData = buffer.toString('base64');
    // OAuth: do NOT sign media_data (Twitter media upload rule)
    const auth = this.oauth1Header(
      'POST',
      uploadUrl,
      {},
      apiKey,
      apiSecret,
      accessToken,
      accessTokenSecret,
    );
    const body = `media_data=${encodeURIComponent(mediaData)}`;

    const res = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        Authorization: auth,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': String(Buffer.byteLength(body)),
      },
      body,
    });
    const rawText = await res.text().catch(() => '');
    let data: Record<string, unknown> = {};
    try {
      data = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
    } catch {
      data = { raw: rawText.slice(0, 300) };
    }

    if (!res.ok) {
      const detail =
        JSON.stringify(data).length > 2
          ? JSON.stringify(data).slice(0, 280)
          : rawText.slice(0, 280) || '(empty body)';
      throw new Error(
        `Twitter media upload failed: HTTP ${res.status} ${detail}`,
      );
    }

    const mediaId = String(
      data['media_id_string'] ?? data['media_id'] ?? '',
    ).trim();
    if (!mediaId) {
      throw new Error(
        `Twitter media upload missing media_id: HTTP ${res.status} ${rawText.slice(0, 280) || '{}'}`,
      );
    }
    this.logger.log(
      `Twitter media uploaded id=${mediaId} bytes=${buffer.length}`,
    );
    return mediaId;
  }

  private oauth1Header(
    method: string,
    url: string,
    extraParams: Record<string, string>,
    consumerKey: string,
    consumerSecret: string,
    token: string,
    tokenSecret: string,
  ): string {
    const oauth: Record<string, string> = {
      oauth_consumer_key: consumerKey,
      oauth_nonce: randomBytes(16).toString('hex'),
      oauth_signature_method: 'HMAC-SHA1',
      oauth_timestamp: Math.floor(Date.now() / 1000).toString(),
      oauth_token: token,
      oauth_version: '1.0',
    };
    const all: Record<string, string> = { ...extraParams, ...oauth };
    const paramString = Object.keys(all)
      .sort()
      .map(
        (k) =>
          `${this.percentEncode(k)}=${this.percentEncode(String(all[k]))}`,
      )
      .join('&');
    const base = `${method.toUpperCase()}&${this.percentEncode(url)}&${this.percentEncode(paramString)}`;
    const signingKey = `${this.percentEncode(consumerSecret)}&${this.percentEncode(tokenSecret)}`;
    oauth['oauth_signature'] = createHmac('sha1', signingKey)
      .update(base)
      .digest('base64');
    return (
      'OAuth ' +
      Object.keys(oauth)
        .sort()
        .map(
          (k) =>
            `${this.percentEncode(k)}="${this.percentEncode(oauth[k])}"`,
        )
        .join(', ')
    );
  }

  private percentEncode(value: string): string {
    return encodeURIComponent(value).replace(
      /[!'()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
  }

  private twitterHint(data: unknown): string | undefined {
    const raw = JSON.stringify(data ?? '');
    if (/401|Unauthorized|Could not authenticate|Invalid or expired/i.test(raw)) {
      return 'OAuth credentials invalid — regenerate Access Token + Secret on developer.x.com (Read and Write app permissions).';
    }
    if (/403|forbidden|client-not-enrolled|usage-capped|453/i.test(raw)) {
      return 'X API access/plan issue — need elevated/pay access with write permission, or app not enrolled for tweets.write.';
    }
    if (/duplicate|187/i.test(raw)) {
      return 'Duplicate tweet — X blocked identical text recently.';
    }
    if (/media|422/i.test(raw)) {
      return 'Media upload/attach failed — image must be public HTTPS URL (jpg/png).';
    }
    return undefined;
  }
}
