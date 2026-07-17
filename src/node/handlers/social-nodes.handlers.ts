import { Injectable, Logger } from '@nestjs/common';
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
 * Same daily sheet queue as Slack: Schedule → Sheets → Facebook.
 * ImagePrompt → AI public URL when ImageUrl empty.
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
    const pageId = interpolateTemplate(
      String(node.data['pageId'] ?? ''),
      context.data,
    ).trim();
    const accessToken = interpolateTemplate(
      String(node.data['accessToken'] ?? ''),
      context.data,
    ).trim();
    const message = interpolateTemplate(
      String(node.data['message'] ?? '{{message}}'),
      context.data,
    ).trim() || this.sheetMark.resolveCaption(context);
    const link =
      interpolateTemplate(
        String(node.data['link'] ?? '{{link}}'),
        context.data,
      ).trim() || this.sheetMark.resolveLink(context);

    let imageUrl = interpolateTemplate(
      String(node.data['imageUrl'] ?? '{{imageUrl}}'),
      context.data,
    ).trim();
    if (!/^https:\/\//i.test(imageUrl)) {
      const resolved = await this.sheetMark.resolvePublicImageUrl(context);
      imageUrl = resolved.url;
      if (resolved.error) {
        this.logger.warn(`Facebook image: ${resolved.error}`);
      }
    }

    const dryRun = String(node.data['dryRun'] ?? 'false') === 'true';

    if (!message && !imageUrl) {
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          facebook: { posted: false, reason: 'empty message and no image' },
        },
        false,
      );
    }

    if (dryRun || !pageId || !accessToken) {
      this.logger.log(
        `Facebook dry-run / missing credentials — ${message.slice(0, 80)}`,
      );
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          facebook: {
            posted: false,
            dryRun: true,
            preview: { pageId, message, link, imageUrl },
            hint:
              !pageId || !accessToken
                ? 'Add Facebook Page ID + Page Access Token on the node'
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
            { ...context.data, facebook: { posted: false } },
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

        if (!photoRes.ok) {
          return this.sheetMark.finish(
            context,
            { ...context.data, facebook: { posted: false, error: photoData } },
            false,
            `Facebook photo API ${photoRes.status}: ${JSON.stringify(photoData)}`,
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
              message,
              imageUrl,
            },
          },
          true,
        );
      }

      const url = new URL(`https://graph.facebook.com/v21.0/${pageId}/feed`);
      const body = new URLSearchParams();
      body.set('message', message);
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

      if (!res.ok) {
        return this.sheetMark.finish(
          context,
          { ...context.data, facebook: { posted: false, error: data } },
          false,
          `Facebook API ${res.status}: ${JSON.stringify(data)}`,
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
}

/**
 * Instagram Graph API — image + caption. Uses sheet ImageUrl or AI ImagePrompt.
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
    const igUserId = interpolateTemplate(
      String(node.data['igUserId'] ?? ''),
      context.data,
    ).trim();
    const accessToken = interpolateTemplate(
      String(node.data['accessToken'] ?? ''),
      context.data,
    ).trim();
    const caption =
      interpolateTemplate(
        String(node.data['caption'] ?? '{{message}}'),
        context.data,
      ).trim() || this.sheetMark.resolveCaption(context);

    let imageUrl = interpolateTemplate(
      String(node.data['imageUrl'] ?? '{{imageUrl}}'),
      context.data,
    ).trim();
    if (!/^https:\/\//i.test(imageUrl)) {
      const resolved = await this.sheetMark.resolvePublicImageUrl(context);
      imageUrl = resolved.url;
      if (resolved.error) this.logger.warn(`Instagram image: ${resolved.error}`);
    }

    const dryRun = String(node.data['dryRun'] ?? 'false') === 'true';

    if (dryRun || !igUserId || !accessToken || !imageUrl) {
      this.logger.log(`Instagram dry-run / missing: ${caption.slice(0, 80)}`);
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          instagram: {
            posted: false,
            dryRun: true,
            preview: { igUserId, caption, imageUrl },
            hint: 'Needs IG User ID, Page token, and image (ImageUrl or ImagePrompt column)',
          },
        },
        false,
      );
    }

    try {
      const createUrl = new URL(
        `https://graph.facebook.com/v21.0/${igUserId}/media`,
      );
      createUrl.searchParams.set('image_url', imageUrl);
      createUrl.searchParams.set('caption', caption);
      createUrl.searchParams.set('access_token', accessToken);

      const createRes = await fetch(createUrl, { method: 'POST' });
      const createData = (await createRes.json().catch(() => ({}))) as {
        id?: string;
        error?: unknown;
      };
      if (!createRes.ok || !createData.id) {
        return this.sheetMark.finish(
          context,
          { ...context.data, instagram: { posted: false, error: createData } },
          false,
          `Instagram container error: ${JSON.stringify(createData)}`,
        );
      }

      const publishUrl = new URL(
        `https://graph.facebook.com/v21.0/${igUserId}/media_publish`,
      );
      publishUrl.searchParams.set('creation_id', createData.id);
      publishUrl.searchParams.set('access_token', accessToken);

      const pubRes = await fetch(publishUrl, { method: 'POST' });
      const pubData = (await pubRes.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      if (!pubRes.ok) {
        return this.sheetMark.finish(
          context,
          { ...context.data, instagram: { posted: false, error: pubData } },
          false,
          `Instagram publish error: ${JSON.stringify(pubData)}`,
        );
      }

      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          instagram: { posted: true, id: pubData['id'], caption, imageUrl },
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
}

/**
 * LinkedIn UGC text post (same sheet queue as Slack).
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
    const accessToken = interpolateTemplate(
      String(node.data['accessToken'] ?? ''),
      context.data,
    ).trim();
    const authorUrn = interpolateTemplate(
      String(node.data['authorUrn'] ?? ''),
      context.data,
    ).trim();
    const text =
      interpolateTemplate(
        String(node.data['text'] ?? '{{message}}'),
        context.data,
      ).trim() || this.sheetMark.resolveCaption(context);
    const dryRun = String(node.data['dryRun'] ?? 'false') === 'true';

    if (dryRun || !accessToken || !authorUrn || !text) {
      this.logger.log(`LinkedIn dry-run: ${text.slice(0, 80)}`);
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          linkedin: {
            posted: false,
            dryRun: true,
            preview: { authorUrn, text },
            hint: 'Needs LinkedIn access token + author URN; set dryRun=false',
          },
        },
        false,
      );
    }

    try {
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
            'com.linkedin.ugc.ShareContent': {
              shareCommentary: { text },
              shareMediaCategory: 'NONE',
            },
          },
          visibility: {
            'com.linkedin.ugc.MemberNetworkVisibility': 'PUBLIC',
          },
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        return this.sheetMark.finish(
          context,
          { ...context.data, linkedin: { posted: false, error: data } },
          false,
          `LinkedIn API ${res.status}: ${JSON.stringify(data)}`,
        );
      }

      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          linkedin: { posted: true, response: data, text },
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
}
