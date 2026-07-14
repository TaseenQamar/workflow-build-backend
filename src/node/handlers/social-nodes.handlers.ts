import { Injectable, Logger } from '@nestjs/common';
import { interpolateTemplate } from '../../common/utils/interpolate';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowNode,
} from '../../common/types/workflow.types';

/**
 * Post content to Facebook Page via Graph API.
 * Needs: pageId + page access token (from Meta Developer / Page settings).
 */
@Injectable()
export class FacebookHandler implements NodeHandler {
  readonly type = 'facebook' as const;
  private readonly logger = new Logger(FacebookHandler.name);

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
      String(
        node.data['message'] ??
          '{{nextPost.message}}{{message}}{{aiResponse}}',
      ),
      context.data,
    ).trim();
    const link = interpolateTemplate(
      String(node.data['link'] ?? '{{nextPost.link}}'),
      context.data,
    ).trim();
    const dryRun = String(node.data['dryRun'] ?? 'false') === 'true';

    if (!message) {
      return {
        output: {
          ...context.data,
          facebook: { posted: false, reason: 'empty message' },
        },
      };
    }

    if (dryRun || !pageId || !accessToken) {
      this.logger.log(
        `Facebook dry-run / missing credentials — message preview: ${message.slice(0, 80)}`,
      );
      return {
        output: {
          ...context.data,
          facebook: {
            posted: false,
            dryRun: true,
            preview: { pageId, message, link },
            hint: !pageId || !accessToken
              ? 'Add Facebook Page ID + Page Access Token in node properties (Meta Developers)'
              : 'dryRun=true — no live post sent',
          },
        },
      };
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
      return {
        output: context.data,
        error: `Facebook API error ${res.status}: ${JSON.stringify(data)}`,
      };
    }

    return {
      output: {
        ...context.data,
        facebook: {
          posted: true,
          id: data['id'],
          message,
          link: link || null,
        },
      },
    };
  }
}

/**
 * Instagram Graph API — publish image+caption to IG Business linked to FB Page.
 * Requires imageUrl (public HTTPS).
 */
@Injectable()
export class InstagramHandler implements NodeHandler {
  readonly type = 'instagram' as const;
  private readonly logger = new Logger(InstagramHandler.name);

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
    const caption = interpolateTemplate(
      String(
        node.data['caption'] ??
          '{{nextPost.message}}{{message}}{{aiResponse}}',
      ),
      context.data,
    ).trim();
    const imageUrl = interpolateTemplate(
      String(node.data['imageUrl'] ?? '{{nextPost.imageUrl}}'),
      context.data,
    ).trim();
    const dryRun = String(node.data['dryRun'] ?? 'false') === 'true';

    if (dryRun || !igUserId || !accessToken || !imageUrl) {
      this.logger.log(`Instagram dry-run preview: ${caption.slice(0, 80)}`);
      return {
        output: {
          ...context.data,
          instagram: {
            posted: false,
            dryRun: true,
            preview: { igUserId, caption, imageUrl },
            hint: 'Needs IG Business User ID, Page token, and public imageUrl',
          },
        },
      };
    }

    // 1) Create media container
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
      return {
        output: context.data,
        error: `Instagram container error: ${JSON.stringify(createData)}`,
      };
    }

    // 2) Publish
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
      return {
        output: context.data,
        error: `Instagram publish error: ${JSON.stringify(pubData)}`,
      };
    }

    return {
      output: {
        ...context.data,
        instagram: { posted: true, id: pubData['id'], caption, imageUrl },
      },
    };
  }
}

/**
 * LinkedIn UGC post (simplified) via LinkedIn API.
 */
@Injectable()
export class LinkedInHandler implements NodeHandler {
  readonly type = 'linkedin' as const;
  private readonly logger = new Logger(LinkedInHandler.name);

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
    ).trim(); // e.g. urn:li:person:xxx or urn:li:organization:xxx
    const text = interpolateTemplate(
      String(
        node.data['text'] ??
          '{{nextPost.message}}{{message}}{{aiResponse}}',
      ),
      context.data,
    ).trim();
    const dryRun = String(node.data['dryRun'] ?? 'false') === 'true';

    if (dryRun || !accessToken || !authorUrn || !text) {
      this.logger.log(`LinkedIn dry-run preview: ${text.slice(0, 80)}`);
      return {
        output: {
          ...context.data,
          linkedin: {
            posted: false,
            dryRun: true,
            preview: { authorUrn, text },
            hint: 'Needs LinkedIn access token + author URN',
          },
        },
      };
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
      return {
        output: context.data,
        error: `LinkedIn API error ${res.status}: ${JSON.stringify(data)}`,
      };
    }

    return {
      output: {
        ...context.data,
        linkedin: { posted: true, response: data, text },
      },
    };
  }
}
