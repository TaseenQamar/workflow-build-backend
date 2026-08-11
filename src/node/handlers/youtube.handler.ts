import { Injectable, Logger } from '@nestjs/common';
import { interpolateTemplate } from '../../common/utils/interpolate';
import { SheetPostMarkService } from '../../integration/sheet-post-mark.service';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowNode,
} from '../../common/types/workflow.types';
import { TikTokHandler } from './tiktok.handler';

/**
 * YouTube Data API v3 — upload Shorts (vertical ≤60s MP4).
 * Auth: user OAuth access token (youtube.upload). Prefer refreshToken + clientId/secret.
 */
@Injectable()
export class YoutubeHandler implements NodeHandler {
  readonly type = 'youtube' as const;
  private readonly logger = new Logger(YoutubeHandler.name);

  constructor(
    private readonly sheetMark: SheetPostMarkService,
    private readonly shortVideo: TikTokHandler,
  ) {}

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
      this.logger.log('YouTube skipped — chat did not request a post');
      return {
        output: {
          ...context.data,
          youtube: {
            skipped: true,
            reason: skipSocial ? 'agent_skip_social' : 'no_post_intent',
            hint: 'Say “YouTube pe post karo” / “post on YouTube Shorts” to upload.',
          },
        },
      };
    }

    const privacyStatus = this.normalizePrivacy(
      String(node.data['privacyStatus'] ?? 'private').trim(),
    );
    const madeForKids =
      String(node.data['madeForKids'] ?? 'false').toLowerCase() === 'true';
    const videoTool = String(node.data['videoTool'] ?? '')
      .trim()
      .toLowerCase();
    const videoModel = String(node.data['videoModel'] ?? '').trim();
    if (videoTool && videoTool !== 'default' && videoTool !== 'settings') {
      context.data['videoTool'] = videoTool;
    }
    if (videoModel) context.data['videoModel'] = videoModel;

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
    } else if (hasSheetRowData && captionColumn) {
      message = this.sheetMark.resolveSheetColumn(context, captionColumn);
      if (message) context.data['message'] = message;
    }
    if (!message && hasSheetRowData) {
      message = this.sheetMark.resolveCaption(context);
    }
    if (!message) {
      message = interpolateTemplate(
        String(
          node.data['message'] ??
            node.data['title'] ??
            node.data['text'] ??
            '',
        ),
        context.data,
      ).trim();
    }
    if (!message || /\{\{[\w.]+\}\}/.test(message)) {
      message = String(context.data['message'] ?? '').trim();
    }
    if (/\{\{[\w.]+\}\}/.test(message)) message = '';

    const stamp = String(
      context.data['scheduledAtLocal'] ?? context.data['postStamp'] ?? '',
    ).trim();
    if (stamp && message && !message.includes(stamp)) {
      message = `${message}\n\n${stamp}`;
    } else if (stamp && !message) {
      message = stamp;
    }

    this.applyColumn(
      node,
      context,
      'imagePromptColumn',
      'imagePrompt',
      'slackImagePrompt',
    );
    this.applyHttpsColumn(node, context, 'imageUrlColumn', 'imageUrl');
    this.applyColumn(node, context, 'videoPromptColumn', 'videoPrompt');
    this.applyHttpsColumn(node, context, 'videoUrlColumn', 'videoUrl');

    const nodeImageUrl = interpolateTemplate(
      String(node.data['imageUrl'] ?? ''),
      context.data,
    ).trim();
    if (/^https:\/\//i.test(nodeImageUrl)) context.data['imageUrl'] = nodeImageUrl;
    const nodeImagePrompt = interpolateTemplate(
      String(node.data['imagePrompt'] ?? ''),
      context.data,
    ).trim();
    if (nodeImagePrompt && !nodeImagePrompt.includes('{{')) {
      context.data['imagePrompt'] = nodeImagePrompt;
      context.data['slackImagePrompt'] = nodeImagePrompt;
    }
    const nodeVideoUrl = interpolateTemplate(
      String(node.data['videoUrl'] ?? ''),
      context.data,
    ).trim();
    if (/^https:\/\//i.test(nodeVideoUrl)) context.data['videoUrl'] = nodeVideoUrl;
    const nodeVideoPrompt = interpolateTemplate(
      String(node.data['videoPrompt'] ?? ''),
      context.data,
    ).trim();
    if (nodeVideoPrompt && !nodeVideoPrompt.includes('{{')) {
      context.data['videoPrompt'] = nodeVideoPrompt;
    }

    const chatText = String(
      context.data['_chatUserMessage'] ??
        context.data['userMessage'] ??
        context.data['chatInput'] ??
        '',
    ).trim();
    if (!message && chatText) message = chatText;
    const videoUrl = String(context.data['videoUrl'] ?? '').trim();
    let videoPrompt = String(context.data['videoPrompt'] ?? '').trim();
    if (videoPrompt.includes('{{')) videoPrompt = '';
    const next = context.data['nextPost'] as
      | { videoPrompt?: string; imagePrompt?: string; message?: string }
      | undefined;
    if (!videoPrompt && hasSheetRowData) {
      videoPrompt = String(next?.videoPrompt ?? '').trim();
    }
    if (!videoPrompt && hasSheetRowData) {
      videoPrompt = this.sheetMark.resolveSheetColumn(context, 'videoPrompt');
    }
    if (!videoPrompt && chatText) videoPrompt = chatText;
    let imagePrompt = this.sheetMark.getImagePrompt(context);
    const existingImage = this.sheetMark.getExistingImageUrl(context);
    const mediaPrompt =
      videoPrompt ||
      imagePrompt ||
      message ||
      chatText ||
      'Vertical 9:16 cinematic YouTube Short, vibrant lighting, high quality, smooth motion';
    if (!videoPrompt) videoPrompt = mediaPrompt;
    if (!imagePrompt) imagePrompt = mediaPrompt;
    const narration =
      String(context.data['_tiktokNarration'] ?? '').trim() ||
      [message, videoPrompt, chatText, imagePrompt]
        .map((s) => String(s ?? '').trim())
        .find(
          (s) =>
            s.length >= 8 &&
            !/cluster\s*valley\s*ai\s*automation|motivation short/i.test(s),
        ) ||
      mediaPrompt;
    context.data['videoPrompt'] = videoPrompt;
    context.data['imagePrompt'] = imagePrompt;
    context.data['slackImagePrompt'] = imagePrompt;
    context.data['_tiktokNarration'] = narration;
    if (!message) {
      message = narration.slice(0, 90) || 'Short — Cluster Valley AI';
    }

    const dryRun = String(node.data['dryRun'] ?? 'false') === 'true';
    const accessToken = await this.resolveAccessToken(node, context);

    if (!this.sheetMark.getImagePrompt(context)) {
      context.data['imagePrompt'] = imagePrompt;
      context.data['slackImagePrompt'] = imagePrompt;
    }
    const resolvedImage = await this.sheetMark.resolvePublicImageUrl(context);
    const imageUrl = resolvedImage.url;
    const imageGenerated = resolvedImage.generated;
    if (resolvedImage.error) {
      this.logger.warn(`YouTube image: ${resolvedImage.error}`);
    }

    if (dryRun || !accessToken) {
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          youtube: {
            posted: false,
            dryRun: true,
            preview: {
              title: this.buildTitle(message).slice(0, 100),
              privacyStatus,
              hasImage: /^https:\/\//i.test(imageUrl),
              hasVideoUrl: /^https:\/\//i.test(videoUrl),
              hasVideoPrompt: !!videoPrompt,
            },
            hint: !accessToken
              ? 'Add YouTube OAuth Access Token (scope youtube.upload). Prefer Refresh Token + Client ID/Secret so tokens auto-renew. Set dryRun=false.'
              : 'dryRun=true — set dryRun=false for a live YouTube upload',
          },
        },
        true,
      );
    }

    try {
      const nodeDur = Number(node.data['durationSec']);
      const durationSec = Math.max(
        10,
        Math.min(Number.isFinite(nodeDur) && nodeDur >= 10 ? nodeDur : 10, 30),
      );
      const userSeedImage =
        !imageGenerated && /^https:\/\//i.test(existingImage)
          ? existingImage
          : '';
      const video = await this.shortVideo.prepareShortFormVideo(context, {
        videoUrl,
        videoPrompt: mediaPrompt,
        imageUrl,
        seedImageUrl: userSeedImage,
        imagePrompt: mediaPrompt,
        narration,
        durationSec,
        language: 'en',
      });
      if (!video.buffer?.length) {
        throw new Error(
          video.error ||
            'Could not build a Shorts MP4 (need VideoUrl, VideoPrompt, or ImagePrompt)',
        );
      }

      const title = this.buildTitle(message);
      const description = this.buildDescription(message);
      const uploaded = await this.uploadResumable({
        accessToken,
        buffer: video.buffer,
        title,
        description,
        privacyStatus,
        madeForKids,
      });

      this.logger.log(
        `YouTube uploaded videoId=${uploaded.videoId} source=${video.source} privacy=${privacyStatus}`,
      );

      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          youtube: {
            posted: true,
            videoId: uploaded.videoId,
            url: uploaded.videoId
              ? `https://youtu.be/${uploaded.videoId}`
              : undefined,
            shortsUrl: uploaded.videoId
              ? `https://youtube.com/shorts/${uploaded.videoId}`
              : undefined,
            privacyStatus,
            source: video.source,
            title,
          },
        },
        true,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`YouTube upload failed: ${msg}`);
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          youtube: {
            posted: false,
            error: msg.slice(0, 400),
            hint: this.youtubeHint(msg),
          },
        },
        false,
        msg.slice(0, 200),
      );
    }
  }

  private async resolveAccessToken(
    node: WorkflowNode,
    context: ExecutionContext,
  ): Promise<string> {
    let accessToken = interpolateTemplate(
      String(node.data['accessToken'] ?? ''),
      context.data,
    ).trim();
    const refreshToken = interpolateTemplate(
      String(node.data['refreshToken'] ?? ''),
      context.data,
    ).trim();
    const clientId = interpolateTemplate(
      String(node.data['clientId'] ?? process.env['GOOGLE_OAUTH_CLIENT_ID'] ?? ''),
      context.data,
    ).trim();
    const clientSecret = interpolateTemplate(
      String(
        node.data['clientSecret'] ??
          process.env['GOOGLE_OAUTH_CLIENT_SECRET'] ??
          '',
      ),
      context.data,
    ).trim();

    if (refreshToken && clientId && clientSecret) {
      try {
        const refreshed = await this.refreshGoogleToken(
          refreshToken,
          clientId,
          clientSecret,
        );
        if (refreshed) {
          accessToken = refreshed;
          context.data['_youtubeAccessToken'] = refreshed;
        }
      } catch (err) {
        this.logger.warn(
          `YouTube token refresh failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    return accessToken;
  }

  private async refreshGoogleToken(
    refreshToken: string,
    clientId: string,
    clientSecret: string,
  ): Promise<string> {
    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    });
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const data = (await res.json()) as {
      access_token?: string;
      error?: string;
      error_description?: string;
    };
    if (!res.ok || !data.access_token) {
      throw new Error(
        data.error_description ||
          data.error ||
          `Google token refresh HTTP ${res.status}`,
      );
    }
    return data.access_token;
  }

  private async uploadResumable(opts: {
    accessToken: string;
    buffer: Buffer;
    title: string;
    description: string;
    privacyStatus: 'private' | 'unlisted' | 'public';
    madeForKids: boolean;
  }): Promise<{ videoId: string }> {
    const meta = {
      snippet: {
        title: opts.title.slice(0, 100),
        description: opts.description.slice(0, 4900),
        categoryId: '22',
        tags: ['Shorts', 'motivation', 'ClusterValleyAI'],
      },
      status: {
        privacyStatus: opts.privacyStatus,
        selfDeclaredMadeForKids: opts.madeForKids,
      },
    };

    const initUrl =
      'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status';
    const initRes = await fetch(initUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${opts.accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Length': String(opts.buffer.length),
        'X-Upload-Content-Type': 'video/mp4',
      },
      body: JSON.stringify(meta),
    });
    if (!initRes.ok) {
      const txt = await initRes.text().catch(() => '');
      throw new Error(
        `YouTube init failed: HTTP ${initRes.status} ${txt.slice(0, 280)}`,
      );
    }
    const uploadUrl = initRes.headers.get('location');
    if (!uploadUrl) {
      throw new Error('YouTube init missing Location upload URL');
    }

    const putRes = await fetch(uploadUrl, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${opts.accessToken}`,
        'Content-Type': 'video/mp4',
        'Content-Length': String(opts.buffer.length),
      },
      body: new Uint8Array(opts.buffer),
    });
    const putData = (await putRes.json().catch(() => ({}))) as {
      id?: string;
      error?: { message?: string };
    };
    if (!putRes.ok || !putData.id) {
      throw new Error(
        putData.error?.message ||
          `YouTube upload failed: HTTP ${putRes.status} ${JSON.stringify(putData).slice(0, 280)}`,
      );
    }
    return { videoId: putData.id };
  }

  private buildTitle(message: string): string {
    let t = message
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) || 'Motivation Short';
    t = t.replace(/#Shorts/gi, '').trim();
    if (t.length > 85) t = `${t.slice(0, 82)}…`;
    return `${t} #Shorts`;
  }

  private buildDescription(message: string): string {
    const body = message.trim() || 'Automated Short from Cluster Valley AI';
    return /#Shorts/i.test(body) ? body : `${body}\n\n#Shorts`;
  }

  private normalizePrivacy(raw: string): 'private' | 'unlisted' | 'public' {
    const v = raw.toLowerCase();
    if (v === 'public') return 'public';
    if (v === 'unlisted') return 'unlisted';
    return 'private';
  }

  private applyColumn(
    node: WorkflowNode,
    context: ExecutionContext,
    columnKey: string,
    ...destKeys: string[]
  ): void {
    const col = interpolateTemplate(
      String(node.data[columnKey] ?? '').trim(),
      context.data,
    ).trim();
    if (!col) return;
    const val = this.sheetMark.resolveSheetColumn(context, col);
    if (!val) return;
    for (const k of destKeys) context.data[k] = val;
  }

  private applyHttpsColumn(
    node: WorkflowNode,
    context: ExecutionContext,
    columnKey: string,
    destKey: string,
  ): void {
    const col = interpolateTemplate(
      String(node.data[columnKey] ?? '').trim(),
      context.data,
    ).trim();
    if (!col) return;
    const val = this.sheetMark.resolveSheetColumn(context, col).trim();
    if (/^https:\/\//i.test(val)) context.data[destKey] = val;
  }

  private youtubeHint(raw: string): string | undefined {
    const t = raw.toLowerCase();
    if (t.includes('invalid_grant') || t.includes('invalid credentials')) {
      return 'OAuth token invalid — re-authorize with youtube.upload scope and paste new Access + Refresh tokens.';
    }
    if (t.includes('accessNotConfigured') || t.includes('youtube.googleapis.com')) {
      return 'Enable YouTube Data API v3 in Google Cloud Console for this OAuth project.';
    }
    if (t.includes('quotaExceeded') || t.includes('uploadLimitExceeded')) {
      return 'YouTube daily upload quota hit — try again tomorrow or use another channel.';
    }
    if (t.includes('forbidden') || t.includes('insufficient')) {
      return 'Token missing youtube.upload scope, or the Google app is in Testing and this Google account is not an added test user.';
    }
    return undefined;
  }
}
