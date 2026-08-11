import { Injectable, Logger } from '@nestjs/common';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { mkdtemp, readFile, unlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { interpolateTemplate } from '../../common/utils/interpolate';
import { SheetPostMarkService } from '../../integration/sheet-post-mark.service';
import { OpenAiProvider } from '../../integration/providers/openai.provider';
import {
  ExecutionContext,
  NodeHandler,
  NodeResult,
  WorkflowNode,
} from '../../common/types/workflow.types';

const execFileAsync = promisify(execFile);

/**
 * TikTok Content Posting API — photo carousel + short video (Reels-style).
 * Photos: PULL_FROM_URL (public JPEG/WebP). Videos: FILE_UPLOAD (AI video or image→MP4).
 */
@Injectable()
export class TikTokHandler implements NodeHandler {
  readonly type = 'tiktok' as const;
  private readonly logger = new Logger(TikTokHandler.name);

  constructor(
    private readonly sheetMark: SheetPostMarkService,
    private readonly openai: OpenAiProvider,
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
      this.logger.log('TikTok skipped — chat did not request a post');
      return {
        output: {
          ...context.data,
          tiktok: {
            skipped: true,
            reason: skipSocial ? 'agent_skip_social' : 'no_post_intent',
            hint: 'Say “TikTok pe post karo” / “post on TikTok” to post the next sheet row.',
          },
        },
      };
    }

    const accessToken = interpolateTemplate(
      String(node.data['accessToken'] ?? ''),
      context.data,
    ).trim();
    const contentType = String(node.data['contentType'] ?? 'auto')
      .trim()
      .toLowerCase();
    const privacyPref = String(
      node.data['privacyLevel'] ?? 'SELF_ONLY',
    ).trim();
    const postMode = String(node.data['postMode'] ?? 'DIRECT_POST')
      .trim()
      .toUpperCase();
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
    // Sheet is optional: only pull caption from sheet when a row was actually loaded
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
        String(node.data['message'] ?? node.data['text'] ?? ''),
        context.data,
      ).trim();
    }
    if (!message || /\{\{[\w.]+\}\}/.test(message)) {
      message = String(context.data['message'] ?? '').trim();
    }
    if (/\{\{[\w.]+\}\}/.test(message)) message = '';

    const chatTextEarly = String(
      context.data['_chatUserMessage'] ??
        context.data['userMessage'] ??
        context.data['chatInput'] ??
        '',
    ).trim();
    if (!message && chatTextEarly) {
      message = chatTextEarly;
    }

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

    const chatText = chatTextEarly;
    const videoUrl = String(context.data['videoUrl'] ?? '').trim();
    let videoPrompt = String(context.data['videoPrompt'] ?? '').trim();
    if (videoPrompt.includes('{{')) videoPrompt = '';
    // Prefer sheet nextPost.videoPrompt when column mapping missed it
    const next = context.data['nextPost'] as
      | { videoPrompt?: string; imagePrompt?: string; message?: string }
      | undefined;
    if (!videoPrompt && hasSheetRowData) {
      videoPrompt = String(next?.videoPrompt ?? '').trim();
    }
    if (!videoPrompt && hasSheetRowData) {
      videoPrompt = this.sheetMark.resolveSheetColumn(context, 'videoPrompt');
    }
    if (!videoPrompt && chatText) {
      videoPrompt = chatText;
    }
    let imagePrompt = this.sheetMark.getImagePrompt(context);
    const existingImage = this.sheetMark.getExistingImageUrl(context);
    const combinedBrief = [videoPrompt, chatText, message, imagePrompt]
      .filter(Boolean)
      .join('\n');
    const brief = this.parseVideoBrief(combinedBrief);
    const nodeDurRaw = Number(node.data['durationSec']);
    const chatSpecifiedDuration = /\b(\d{1,2})\s*(s|sec|secs|second|seconds)\b/i.test(
      combinedBrief,
    );
    if (
      !chatSpecifiedDuration &&
      Number.isFinite(nodeDurRaw) &&
      nodeDurRaw >= 10
    ) {
      brief.durationSec = Math.max(10, Math.min(Math.round(nodeDurRaw), 30));
    } else {
      brief.durationSec = Math.max(10, Math.min(brief.durationSec, 30));
    }
    const mediaPrompt =
      brief.visualPrompt ||
      videoPrompt ||
      imagePrompt ||
      message ||
      this.promptFromChat(chatText) ||
      'Vertical 9:16 cinematic short video for TikTok, vibrant lighting, high quality, smooth motion';
    if (!videoPrompt) videoPrompt = mediaPrompt;
    if (!imagePrompt) imagePrompt = mediaPrompt;
    const narration = this.buildNarration(brief, {
      message,
      videoPrompt,
      chatText,
      imagePrompt,
    });
    context.data['videoPrompt'] = videoPrompt;
    context.data['imagePrompt'] = imagePrompt;
    context.data['slackImagePrompt'] = imagePrompt;
    context.data['_tiktokNarration'] = narration;
    context.data['_tiktokDuration'] = brief.durationSec;
    context.data['_tiktokLanguage'] = brief.language;
    if (!message) {
      message = narration.slice(0, 90) || 'Short — Cluster Valley AI';
    }

    const dryRun = String(node.data['dryRun'] ?? 'false') === 'true';

    const wantVideo =
      contentType === 'video' ||
      /^https:\/\//i.test(videoUrl) ||
      !!videoPrompt ||
      (contentType === 'auto' && !existingImage && !imagePrompt && !!message);
    const wantPhoto =
      contentType === 'photo' || (!wantVideo && contentType !== 'video');

    // Seed image prompt before resolve so Pollinations/OpenAI can generate a public URL
    if (!this.sheetMark.getImagePrompt(context)) {
      context.data['imagePrompt'] = imagePrompt;
      context.data['slackImagePrompt'] = imagePrompt;
    }
    const resolvedImage = await this.sheetMark.resolvePublicImageUrl(context);
    const imageUrl = resolvedImage.url;
    const imageGenerated = resolvedImage.generated;
    if (resolvedImage.error) {
      this.logger.warn(`TikTok image: ${resolvedImage.error}`);
    }

    if (dryRun || !accessToken) {
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          tiktok: {
            posted: false,
            dryRun: true,
            preview: {
              message: message.slice(0, 220),
              contentType: wantVideo ? 'video' : 'photo',
              hasImage: /^https:\/\//i.test(imageUrl),
              hasVideoUrl: /^https:\/\//i.test(videoUrl),
              hasVideoPrompt: !!videoPrompt,
              imageUrl: imageUrl || undefined,
              videoUrl: videoUrl || undefined,
              privacyLevel: privacyPref,
            },
            hint: !accessToken
              ? 'Add TikTok Access Token from developers.tiktok.com (OAuth video.publish). Set dryRun=false.'
              : 'dryRun=true — set dryRun=false for a live TikTok post',
          },
        },
        false,
      );
    }

    try {
      const creator = await this.queryCreator(accessToken);
      const privacy = this.pickPrivacy(
        privacyPref,
        creator.privacy_level_options,
      );

      if (wantPhoto && !wantVideo && /^https:\/\//i.test(imageUrl)) {
        try {
          const photo = await this.postPhoto(
            accessToken,
            message,
            imageUrl,
            privacy,
            postMode === 'MEDIA_UPLOAD' ? 'MEDIA_UPLOAD' : 'DIRECT_POST',
          );
          this.logger.log(
            `TikTok photo publish_id=${photo.publishId} status=${photo.status}`,
          );
          return this.sheetMark.finish(
            context,
            {
              ...context.data,
              tiktok: {
                posted: photo.status === 'PUBLISH_COMPLETE' || !!photo.publishId,
                kind: 'photo',
                publishId: photo.publishId,
                status: photo.status,
                imageUrl,
                imageGenerated,
                imagePrompt: imagePrompt || undefined,
                privacyLevel: privacy,
                title: message.slice(0, 90),
              },
              ...(imageUrl ? { imageUrl } : {}),
            },
            photo.status !== 'FAILED',
            photo.status === 'FAILED' ? photo.failReason : undefined,
          );
        } catch (photoErr) {
          this.logger.warn(
            `TikTok photo post failed — falling back to video: ${
              photoErr instanceof Error ? photoErr.message : String(photoErr)
            }`,
          );
        }
      }

      // Never seed AI video from a freshly generated still (that becomes I2V / “image slide”).
      // Only use a user-supplied ImageUrl as start frame.
      const userSeedImage =
        !imageGenerated && /^https:\/\//i.test(existingImage)
          ? existingImage
          : '';
      const video = await this.resolveVideoBuffer(context, {
        videoUrl,
        videoPrompt: mediaPrompt,
        imageUrl,
        seedImageUrl: userSeedImage,
        imagePrompt: mediaPrompt,
        narration,
        durationSec: brief.durationSec,
        language: brief.language,
      });
      if (!video.buffer.length) {
        // No ffmpeg / AI video — still post a photo so the chat flow succeeds
        let photoUrl = imageUrl;
        if (!/^https:\/\//i.test(photoUrl)) {
          const img = await this.openai.generateImage(mediaPrompt);
          photoUrl = String(img.url ?? '').trim();
        }
        if (/^https:\/\//i.test(photoUrl)) {
          try {
            const photo = await this.postPhoto(
              accessToken,
              message,
              photoUrl,
              privacy,
              postMode === 'MEDIA_UPLOAD' ? 'MEDIA_UPLOAD' : 'DIRECT_POST',
            );
            this.logger.warn(
              `TikTok video unavailable (${video.error || 'unknown'}) — posted photo instead`,
            );
            return this.sheetMark.finish(
              context,
              {
                ...context.data,
                imageUrl: photoUrl,
                tiktok: {
                  posted:
                    photo.status === 'PUBLISH_COMPLETE' || !!photo.publishId,
                  kind: 'photo',
                  fallbackFromVideo: true,
                  publishId: photo.publishId,
                  status: photo.status,
                  imageUrl: photoUrl,
                  imageGenerated: true,
                  imagePrompt: mediaPrompt,
                  videoError: video.error,
                  privacyLevel: privacy,
                  title: message.slice(0, 90),
                  hint:
                    'AI video / ffmpeg unavailable on this server — posted a photo instead. Install ffmpeg for image→video.',
                },
              },
              photo.status !== 'FAILED',
              photo.status === 'FAILED' ? photo.failReason : undefined,
            );
          } catch (photoErr) {
            const pe =
              photoErr instanceof Error ? photoErr.message : String(photoErr);
            return this.sheetMark.finish(
              context,
              {
                ...context.data,
                tiktok: {
                  posted: false,
                  reason: 'media_required',
                  error: video.error || pe,
                  photoError: pe,
                  hint: 'Video failed and photo fallback also failed. Check token scopes and image URL.',
                },
              },
              false,
              video.error || pe,
            );
          }
        }
        return this.sheetMark.finish(
          context,
          {
            ...context.data,
            tiktok: {
              posted: false,
              reason: 'media_required',
              error: video.error || 'No video or image to post',
              hint:
                'Install ffmpeg on the backend host, or set a sheet VideoUrl (https mp4). AI video needs Pollinations; otherwise we need image generation + ffmpeg.',
            },
          },
          false,
          video.error || 'TikTok needs a photo or video',
        );
      }

      const uploaded = await this.postVideo(
        accessToken,
        message,
        video.buffer,
        privacy,
      );
      this.logger.log(
        `TikTok video publish_id=${uploaded.publishId} status=${uploaded.status} source=${video.source}`,
      );
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          tiktok: {
            posted:
              uploaded.status === 'PUBLISH_COMPLETE' || !!uploaded.publishId,
            kind: 'video',
            publishId: uploaded.publishId,
            status: uploaded.status,
            videoSource: video.source,
            imageUrl: imageUrl || undefined,
            imageGenerated,
            imagePrompt: imagePrompt || undefined,
            videoPrompt: videoPrompt || undefined,
            privacyLevel: privacy,
            title: message.slice(0, 2200),
            failReason: uploaded.failReason,
          },
        },
        uploaded.status !== 'FAILED',
        uploaded.status === 'FAILED' ? uploaded.failReason : undefined,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return this.sheetMark.finish(
        context,
        {
          ...context.data,
          tiktok: {
            posted: false,
            error: msg,
            hint: this.tiktokHint(msg),
          },
        },
        false,
        msg,
      );
    }
  }

  private applyColumn(
    node: WorkflowNode,
    context: ExecutionContext,
    columnKey: string,
    ...targets: string[]
  ): void {
    const col = interpolateTemplate(
      String(node.data[columnKey] ?? '').trim(),
      context.data,
    ).trim();
    if (!col) return;
    const value = this.sheetMark.resolveSheetColumn(context, col);
    if (!value) return;
    for (const t of targets) context.data[t] = value;
  }

  private applyHttpsColumn(
    node: WorkflowNode,
    context: ExecutionContext,
    columnKey: string,
    target: string,
  ): void {
    const col = interpolateTemplate(
      String(node.data[columnKey] ?? '').trim(),
      context.data,
    ).trim();
    if (!col) return;
    const value = this.sheetMark.resolveSheetColumn(context, col);
    if (/^https:\/\//i.test(value)) context.data[target] = value;
  }

  private async queryCreator(accessToken: string): Promise<{
    privacy_level_options: string[];
    creator_username?: string;
  }> {
    const res = await fetch(
      'https://open.tiktokapis.com/v2/post/publish/creator_info/query/',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
        },
      },
    );
    const data = (await res.json().catch(() => ({}))) as {
      error?: { code?: string; message?: string };
      data?: {
        privacy_level_options?: string[];
        creator_username?: string;
      };
    };
    if (!res.ok || (data.error?.code && data.error.code !== 'ok')) {
      throw new Error(
        data.error?.message ||
          `creator_info query failed HTTP ${res.status}`,
      );
    }
    const options = data.data?.privacy_level_options ?? [];
    return {
      privacy_level_options: options.length ? options : ['SELF_ONLY'],
      creator_username: data.data?.creator_username,
    };
  }

  private pickPrivacy(preferred: string, allowed: string[]): string {
    const list = allowed.length ? allowed : ['SELF_ONLY'];
    if (list.includes(preferred)) return preferred;
    if (list.includes('SELF_ONLY')) return 'SELF_ONLY';
    return list[0];
  }

  private async postPhoto(
    accessToken: string,
    caption: string,
    imageUrl: string,
    privacy: string,
    postMode: 'DIRECT_POST' | 'MEDIA_UPLOAD',
  ): Promise<{ publishId: string; status: string; failReason?: string }> {
    const res = await fetch(
      'https://open.tiktokapis.com/v2/post/publish/content/init/',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
        },
        body: JSON.stringify({
          post_info: {
            title: caption.slice(0, 90),
            description: caption.slice(0, 4000),
            privacy_level: privacy,
            disable_comment: false,
            auto_add_music: true,
          },
          source_info: {
            source: 'PULL_FROM_URL',
            photo_cover_index: 0,
            photo_images: [imageUrl],
          },
          post_mode: postMode,
          media_type: 'PHOTO',
        }),
      },
    );
    const data = (await res.json().catch(() => ({}))) as {
      error?: { code?: string; message?: string };
      data?: { publish_id?: string };
    };
    if (!res.ok || (data.error && data.error.code && data.error.code !== 'ok')) {
      throw new Error(
        data.error?.message ||
          `TikTok photo init failed: HTTP ${res.status} ${JSON.stringify(data).slice(0, 240)}`,
      );
    }
    const publishId = String(data.data?.publish_id ?? '').trim();
    if (!publishId) {
      throw new Error('TikTok photo init returned no publish_id');
    }
    return this.pollStatus(accessToken, publishId);
  }

  private async postVideo(
    accessToken: string,
    caption: string,
    buffer: Buffer,
    privacy: string,
  ): Promise<{ publishId: string; status: string; failReason?: string }> {
    const videoSize = buffer.length;
    const chunkSize = videoSize;
    const initRes = await fetch(
      'https://open.tiktokapis.com/v2/post/publish/video/init/',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
        },
        body: JSON.stringify({
          post_info: {
            title: caption.slice(0, 2200),
            privacy_level: privacy,
            disable_duet: false,
            disable_comment: false,
            disable_stitch: false,
            video_cover_timestamp_ms: 1000,
          },
          source_info: {
            source: 'FILE_UPLOAD',
            video_size: videoSize,
            chunk_size: chunkSize,
            total_chunk_count: 1,
          },
        }),
      },
    );
    const initData = (await initRes.json().catch(() => ({}))) as {
      error?: { code?: string; message?: string };
      data?: { publish_id?: string; upload_url?: string };
    };
    if (
      !initRes.ok ||
      (initData.error?.code && initData.error.code !== 'ok')
    ) {
      throw new Error(
        initData.error?.message ||
          `TikTok video init failed: HTTP ${initRes.status} ${JSON.stringify(initData).slice(0, 240)}`,
      );
    }
    const publishId = String(initData.data?.publish_id ?? '').trim();
    const uploadUrl = String(initData.data?.upload_url ?? '').trim();
    if (!publishId || !uploadUrl) {
      throw new Error('TikTok video init missing publish_id or upload_url');
    }

    const put = await fetch(uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': 'video/mp4',
        'Content-Length': String(videoSize),
        'Content-Range': `bytes 0-${videoSize - 1}/${videoSize}`,
      },
      body: new Uint8Array(buffer),
    });
    if (!put.ok) {
      const txt = await put.text().catch(() => '');
      throw new Error(
        `TikTok video upload failed: HTTP ${put.status} ${txt.slice(0, 200)}`,
      );
    }
    return this.pollStatus(accessToken, publishId);
  }

  private async pollStatus(
    accessToken: string,
    publishId: string,
  ): Promise<{ publishId: string; status: string; failReason?: string }> {
    let last = 'PROCESSING_UPLOAD';
    let failReason: string | undefined;
    for (let i = 0; i < 24; i++) {
      await new Promise((r) => setTimeout(r, i === 0 ? 2000 : 3000));
      const res = await fetch(
        'https://open.tiktokapis.com/v2/post/publish/status/fetch/',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json; charset=UTF-8',
          },
          body: JSON.stringify({ publish_id: publishId }),
        },
      );
      const data = (await res.json().catch(() => ({}))) as {
        data?: {
          status?: string;
          fail_reason?: string;
        };
      };
      last = String(data.data?.status ?? last);
      failReason = data.data?.fail_reason || failReason;
      if (
        last === 'PUBLISH_COMPLETE' ||
        last === 'FAILED' ||
        last === 'SEND_TO_USER_INBOX'
      ) {
        break;
      }
    }
    return { publishId, status: last, failReason };
  }

  /** Shared short-form MP4 builder (TikTok + YouTube Shorts). */
  async prepareShortFormVideo(
    context: ExecutionContext,
    input: {
      videoUrl: string;
      videoPrompt: string;
      imageUrl: string;
      /** User-supplied start frame only — never AI-generated stills */
      seedImageUrl?: string;
      imagePrompt: string;
      narration?: string;
      durationSec?: number;
      language?: string;
    },
  ): Promise<{ buffer: Buffer; source: string; error?: string }> {
    return this.resolveVideoBuffer(context, input);
  }

  private async resolveVideoBuffer(
    context: ExecutionContext,
    input: {
      videoUrl: string;
      videoPrompt: string;
      imageUrl: string;
      seedImageUrl?: string;
      imagePrompt: string;
      narration?: string;
      durationSec?: number;
      language?: string;
    },
  ): Promise<{ buffer: Buffer; source: string; error?: string }> {
    // TikTok reels: always at least 10 seconds
    const duration = Math.max(10, Math.min(Number(input.durationSec) || 10, 30));
    if (/^https:\/\//i.test(input.videoUrl)) {
      try {
        const downloaded = await this.downloadBinary(input.videoUrl);
        if (downloaded.length) {
          return { buffer: downloaded, source: 'video_url' };
        }
      } catch (err) {
        this.logger.warn(
          `TikTok video URL download failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    const narration =
      String(input.narration ?? '').trim() ||
      this.buildNarration({
        language: (input.language as 'en' | 'ur' | 'hi' | 'ar') || 'en',
        durationSec: duration,
        topic: 'motivation',
      });

    if (input.videoPrompt) {
      const toolOverride = String(
        (context.data['_videoTool'] as string) ||
          (context.data['videoTool'] as string) ||
          '',
      ).trim();
      const modelOverride = String(
        (context.data['_videoModel'] as string) ||
          (context.data['videoModel'] as string) ||
          '',
      ).trim();
      const seed =
        String(input.seedImageUrl ?? '').trim() ||
        // Only treat imageUrl as seed when caller explicitly marked it via seedImageUrl
        '';
      const aiPrompt = this.buildAiVideoPrompt({
        visual: input.videoPrompt,
        narration,
        durationSec: duration,
      });
      const generated = await this.openai.generateVideo(aiPrompt, {
        aspectRatio: '9:16',
        duration,
        audio: true,
        imageUrl: /^https:\/\//i.test(seed) ? seed : undefined,
        tool: toolOverride || undefined,
        model: modelOverride || undefined,
      });
      if (generated.buffer?.length) {
        context.data['_videoSource'] = generated.provider || 'ai_video';
        context.data['_videoNarration'] = narration;
        return {
          buffer: generated.buffer,
          source: generated.provider || 'ai_video',
        };
      }
      if (generated.error) {
        this.logger.warn(`TikTok AI video: ${generated.error}`);
        context.data['_videoAiError'] = generated.error;
        // No pollen / payment — fail fast (long image fallback was causing "Stream ended without result")
        if (
          /balance is 0|insufficient balance|payment_required|402|pollen/i.test(
            generated.error,
          )
        ) {
          return {
            buffer: Buffer.alloc(0),
            source: 'ai_video_payment',
            error: generated.error,
          };
        }
      }
    }

    try {
      const mp4 = await this.buildMultiSceneReel({
        prompt: input.imagePrompt || input.videoPrompt || 'cartoon reel',
        seedImageUrl: /^https:\/\//i.test(String(input.seedImageUrl ?? ''))
          ? String(input.seedImageUrl)
          : '',
        durationSec: duration,
        narration,
        language: input.language || 'en',
      });
      if (mp4.length) {
        context.data['_videoSource'] = 'multi_scene_reel_10s';
        context.data['_videoNarration'] = narration;
        const aiErr = String(context.data['_videoAiError'] ?? '').trim();
        return {
          buffer: mp4,
          source: 'multi_scene_reel_10s',
          error: aiErr
            ? `Fell back to image reel — AI video: ${aiErr}`
            : undefined,
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`TikTok multi-scene reel: ${msg}`);
      return {
        buffer: Buffer.alloc(0),
        source: 'multi_scene_reel',
        error: /ENOENT|ffmpeg/i.test(msg)
          ? 'ffmpeg is not installed on the backend (needed for reels).'
          : msg,
      };
    }

    return {
      buffer: Buffer.alloc(0),
      source: 'none',
      error: input.videoPrompt
        ? String(context.data['_videoAiError'] ?? '') ||
          'AI video failed and multi-scene reel could not be built'
        : 'No VideoUrl, AI video, or ImagePrompt available',
    };
  }

  /**
   * CapCut-style brief: visuals + exact spoken line for models with audio (wan/veo).
   */
  private buildAiVideoPrompt(opts: {
    visual: string;
    narration: string;
    durationSec: number;
  }): string {
    const visual = String(opts.visual || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 280);
    const line = String(opts.narration || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 220);
    const dur = Math.max(4, Math.min(opts.durationSec || 10, 30));
    const speech = line
      ? `A clear narrator speaks exactly these words and nothing else: "${line}". If a person appears, their mouth moves naturally with the speech.`
      : 'Include natural ambient sound and a matching voiceover.';
    return [
      `Vertical 9:16 cinematic short video, ${dur} seconds, smooth real motion (not a slideshow).`,
      visual ? `Scene: ${visual}.` : '',
      speech,
      'No text overlays, no subtitles burned in, no watermarks, high quality.',
    ]
      .filter(Boolean)
      .join(' ');
  }

  /**
   * Real-feeling 10s+ reel without Pollinations video key:
   * 3 AI cartoon/scene frames + zoom + crossfade + voice padded to full duration.
   */
  private async buildMultiSceneReel(opts: {
    prompt: string;
    seedImageUrl?: string;
    durationSec: number;
    narration: string;
    language: string;
  }): Promise<Buffer> {
    const dur = Math.max(10, Math.min(opts.durationSec, 30));
    const fps = 30;
    const sceneCount = 3;
    const framesPerScene = Math.round((dur * fps) / sceneCount);
    const sceneDur = framesPerScene / fps;
    const base = opts.prompt.trim() || 'cartoon cinematic vertical reel';
    const scenePrompts = [
      `${base}, wide establishing shot, vibrant cartoon style, 9:16`,
      `${base}, medium action shot, dynamic cartoon style, 9:16`,
      `${base}, close-up emotional beat, colorful cartoon style, 9:16`,
    ];

    const frames: Buffer[] = [];
    if (opts.seedImageUrl) {
      try {
        const seed = await this.downloadBinary(opts.seedImageUrl);
        if (seed.length) frames.push(seed);
      } catch {
        /* ignore */
      }
    }
    for (const sp of scenePrompts) {
      if (frames.length >= sceneCount) break;
      const img = await this.openai.generateImage(sp);
      if (img.buffer?.length) frames.push(img.buffer);
    }
    while (frames.length < sceneCount && frames.length > 0) {
      frames.push(frames[frames.length - 1]!);
    }
    if (!frames.length) {
      throw new Error('Could not generate scene images for the reel');
    }

    const dir = await mkdtemp(join(tmpdir(), 'tt-reel-'));
    const outPath = join(dir, 'out.mp4');
    const voiceAiff = join(dir, 'voice.aiff');
    const voiceWav = join(dir, 'voice.wav');
    const framePaths: string[] = [];
    try {
      for (let i = 0; i < frames.length; i++) {
        const p = join(dir, `f${i}.jpg`);
        await writeFile(p, frames[i]!);
        framePaths.push(p);
      }

      const spoken = this.narrationScript(opts.narration);
      const voice = this.pickSayVoice(opts.language);
      let voiceFile = '';
      try {
        await execFileAsync('say', ['-v', voice, '-o', voiceAiff, spoken], {
          timeout: 45_000,
        });
        voiceFile = voiceAiff;
      } catch {
        try {
          await execFileAsync('say', ['-o', voiceAiff, spoken], {
            timeout: 45_000,
          });
          voiceFile = voiceAiff;
        } catch {
          try {
            await execFileAsync('espeak', ['-w', voiceWav, spoken], {
              timeout: 45_000,
            });
            voiceFile = voiceWav;
          } catch {
            voiceFile = '';
          }
        }
      }

      const n = framePaths.length;
      const args: string[] = ['-y'];
      // Single still per scene; zoompan `d` forces exact frame count (full scene length)
      for (const fp of framePaths) {
        args.push('-i', fp);
      }
      if (voiceFile) {
        args.push('-i', voiceFile);
      } else {
        args.push(
          '-f',
          'lavfi',
          '-i',
          `anullsrc=channel_layout=stereo:sample_rate=44100:duration=${dur}`,
        );
      }

      // Ken Burns per scene + fade, concat, then pad audio to full reel length (no -shortest)
      const vLabels: string[] = [];
      const parts: string[] = [];
      for (let i = 0; i < n; i++) {
        const fadeOutStart = Math.max(0.2, sceneDur - 0.45);
        const fadeIn = i === 0 ? '' : `fade=t=in:st=0:d=0.35,`;
        const fadeOut =
          i === n - 1 ? '' : `fade=t=out:st=${fadeOutStart}:d=0.35,`;
        parts.push(
          `[${i}:v]scale=800:1422:force_original_aspect_ratio=increase,crop=800:1422,` +
            `zoompan=z='min(1.0+0.0012*on,1.18)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${framesPerScene}:s=720x1280:fps=${fps},` +
            `${fadeIn}${fadeOut}format=yuv420p[v${i}]`,
        );
        vLabels.push(`[v${i}]`);
      }
      const audioIdx = n;
      const totalDur = (framesPerScene * n) / fps;
      parts.push(`${vLabels.join('')}concat=n=${n}:v=1:a=0[v]`);
      parts.push(
        `[${audioIdx}:a]apad=whole_dur=${totalDur},afade=t=in:st=0:d=0.25,afade=t=out:st=${Math.max(1, totalDur - 0.7)}:d=0.6,aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[a]`,
      );

      args.push(
        '-filter_complex',
        parts.join(';'),
        '-map',
        '[v]',
        '-map',
        '[a]',
        '-t',
        String(totalDur),
        '-r',
        String(fps),
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-ac',
        '2',
        '-ar',
        '44100',
        '-movflags',
        '+faststart',
        outPath,
      );

      await execFileAsync('ffmpeg', args, { timeout: 180_000 });
      const buf = await readFile(outPath);
      if (!buf.length) throw new Error('ffmpeg produced empty reel');
      return buf;
    } finally {
      const cleanup = [...framePaths, outPath, voiceAiff, voiceWav];
      await Promise.all(cleanup.map((p) => unlink(p).catch(() => undefined)));
    }
  }

  private async downloadBinary(url: string): Promise<Buffer> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120_000);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const ab = await res.arrayBuffer();
      if (!ab.byteLength) throw new Error('empty download');
      return Buffer.from(ab);
    } finally {
      clearTimeout(timer);
    }
  }

  private parseVideoBrief(raw: string): {
    language: 'en' | 'ur' | 'hi' | 'ar';
    durationSec: number;
    topic: string;
    visualPrompt: string;
  } {
    const text = String(raw ?? '').trim();
    const lower = text.toLowerCase();

    let language: 'en' | 'ur' | 'hi' | 'ar' = 'en';
    if (
      /\b(urdu|roman\s*urdu|اردو)\b/i.test(text) ||
      /[\u0600-\u06FF]/.test(text)
    ) {
      language = 'ur';
    } else if (/\b(hindi|हिंदी|हिन्दी)\b/i.test(text)) {
      language = 'hi';
    } else if (/\b(arabic|عربي)\b/i.test(text)) {
      language = 'ar';
    } else if (/\b(english|eng)\b/i.test(text)) {
      language = 'en';
    }

    let durationSec = 10;
    const durMatch =
      text.match(/\b(\d{1,2})\s*(s|sec|secs|second|seconds)\b/i) ||
      text.match(/\b(\d{1,2})\s*s\b/i);
    if (durMatch) {
      durationSec = Math.max(10, Math.min(Number(durMatch[1]) || 10, 30));
    } else if (/\b10\s*s\b|10s\b/i.test(text)) {
      durationSec = 10;
    }
    // Clamp: min 10s, max 30s for creativity reels
    durationSec = Math.max(10, Math.min(durationSec, 30));

    const topic = text
      .replace(/\b(in|language)\s*(english|urdu|hindi|arabic|roman\s*urdu)\b/gi, ' ')
      .replace(/\b\d{1,2}\s*(s|sec|secs|second|seconds)\b/gi, ' ')
      .replace(
        /\b(create|generate|make|banao|bana|please|pls|could you|can you|post|tiktok|video|reel|ai)\b/gi,
        ' ',
      )
      .replace(/\s+/g, ' ')
      .trim() || 'motivation success mindset';

    const isCartoon = /\b(cartoon|anime|toon|pixar|3d\s*cartoon)\b/i.test(text);
    const visualPrompt = isCartoon
      ? `Vertical 9:16 colorful cartoon animated look about ${topic}, cute characters, bold outlines, vibrant background, no text overlay`
      : `Vertical 9:16 cinematic short video about ${topic}, dramatic lighting, high quality, smooth motion, no text overlay`;

    return { language, durationSec, topic, visualPrompt };
  }

  /**
   * Voice = user's content when available (Message / VideoPrompt / chat topic).
   * Never invent random motivational lines when the user gave a subject.
   */
  private buildNarration(
    brief: {
      language: 'en' | 'ur' | 'hi' | 'ar';
      durationSec: number;
      topic: string;
    },
    sources?: {
      message?: string;
      videoPrompt?: string;
      chatText?: string;
      imagePrompt?: string;
    },
  ): string {
    const candidates = [
      sources?.message,
      this.extractSpeakableContent(sources?.videoPrompt || ''),
      this.extractSpeakableContent(sources?.chatText || ''),
      this.extractSpeakableContent(sources?.imagePrompt || ''),
      brief.topic && brief.topic !== 'motivation success mindset'
        ? brief.topic
        : '',
    ]
      .map((s) => String(s ?? '').trim())
      .filter((s) => s && !this.isPlaceholderSheetMessage(s));

    for (const raw of candidates) {
      const spoken = this.narrationScript(raw);
      if (
        spoken &&
        !this.isGenericFallbackLine(spoken) &&
        !this.isPlaceholderSheetMessage(spoken)
      ) {
        return spoken;
      }
    }

    // Last resort: speak the topic plainly (still content-based), not a random quote
    const topic = String(brief.topic || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (topic && topic !== 'motivation success mindset' && topic.length >= 6) {
      return topic.length > 280 ? `${topic.slice(0, 277)}…` : topic;
    }
    return 'Share your story today.';
  }

  /** Sheet / node placeholders that must never be spoken as the reel voice. */
  private isPlaceholderSheetMessage(t: string): boolean {
    return /cluster\s*valley\s*ai\s*automation\s*message|this is cluster valley|automation message|motivation short\s*[—-]|share your story today/i.test(
      t,
    );
  }

  /** Strip “generate video / post on TikTok” wrappers; keep the real subject text. */
  private extractSpeakableContent(raw: string): string {
    let t = String(raw ?? '').trim();
    if (!t) return '';
    t = t
      .replace(/https?:\/\/\S+/gi, ' ')
      .replace(
        /\b(create|generate|make|banao|bana|please|pls|could you|can you)\b/gi,
        ' ',
      )
      .replace(
        /\b(a\s+)?(\d{1,2}\s*(s|sec|secs|second|seconds)\s+)?(cartoon\s+)?(motivational\s+)?(ai\s+)?(video|reel|short)\b/gi,
        ' ',
      )
      .replace(
        /\b(and\s+)?post(\s+it)?\s+(in|on|to)?\s*(the\s+)?(tiktok|youtube|shorts).*$/i,
        ' ',
      )
      .replace(/\b(in|language)\s*(english|urdu|hindi|arabic|roman\s*urdu)\b/gi, ' ')
      .replace(/\b\d{1,2}\s*(s|sec|secs|second|seconds)\b/gi, ' ')
      .replace(/\b(tiktok|youtube|shorts|cluster\s*valley\s*ai)\b/gi, ' ')
      .replace(/[#*_`]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    // Drop pure instruction leftovers
    if (
      !t ||
      t.length < 8 ||
      /^(prompt|excel|sheet|column|message|video\s*url)$/i.test(t)
    ) {
      return '';
    }
    return t;
  }

  private isGenericFallbackLine(t: string): boolean {
    return /your only limit is the one you set|small steps every day become big results|start before you feel ready|progress is better than perfection|apni mehnat par yakeen|chhote qadam bhi bari/i.test(
      t,
    );
  }

  private pickSayVoice(language: string): string {
    switch (language) {
      case 'ur':
      case 'hi':
        return 'Lekha';
      case 'ar':
        return 'Samantha';
      default:
        return 'Samantha';
    }
  }

  private narrationScript(raw?: string): string {
    // Prefer user content; strip only URLs / brand / leftover instruction words
    let t = this.extractSpeakableContent(String(raw ?? ''));
    if (!t) {
      t = String(raw ?? '')
        .replace(/https?:\/\/\S+/gi, ' ')
        .replace(/\bcluster\s*valley\s*ai\b/gi, ' ')
        .replace(/[#*_`]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    }
    if (!t || t.length < 8 || this.isPlaceholderSheetMessage(t)) {
      return '';
    }
    // Pure meta-instructions with no subject left → empty (caller tries next candidate)
    if (
      /^(create|generate|prompt|excel|sheet|column|post on|video prompt|image prompt)\b/i.test(
        t,
      ) &&
      t.split(/\s+/).length < 6
    ) {
      return '';
    }
    return t.length > 280 ? `${t.slice(0, 277)}…` : t;
  }

  private async fileExists(path: string): Promise<boolean> {
    try {
      await readFile(path);
      return true;
    } catch {
      return false;
    }
  }

  private promptFromChat(raw: string): string {
    const t = raw.trim();
    if (!t) return '';
    const cleaned = t
      .replace(/^(could you|can you|please|pls|kindly)\s+/i, '')
      .replace(/\b(generated|generate|create|make|banao|bana)\b/gi, ' ')
      .replace(/\ban?\s+ai\s+video\b/gi, ' ')
      .replace(/\band\s+post(?:\s+it)?\s+(in|on|to)?\s*(the\s+)?tiktok.*$/i, '')
      .replace(/\bpost(?:\s+it)?\s+(in|on|to)?\s*(the\s+)?tiktok.*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (
      cleaned.length > 8 &&
      !/^(in|on|to)?\s*(the\s+)?tiktok\s+account$/i.test(cleaned)
    ) {
      return `Vertical 9:16 cinematic short video: ${cleaned}`;
    }
    if (/ai\s+video|video|reel|tiktok|motivat/i.test(t)) {
      return 'Vertical 9:16 cinematic short video, vibrant, high quality, social media reel, smooth motion';
    }
    return '';
  }

  private tiktokHint(raw: string): string | undefined {
    if (
      /unaudited_client_can_only_post_to_private|private_accounts|content-sharing-guidelines|integration guidelines/i.test(
        raw,
      )
    ) {
      return (
        'Unaudited/Sandbox app: (1) Privacy on the node = SELF_ONLY. ' +
        '(2) TikTok ACCOUNT must be Private (Profile → Menu → Settings → Privacy → Private account ON). ' +
        '(3) Use a Sandbox target user. Public account + API post is blocked until TikTok audits the app.'
      );
    }
    if (/spam|too many posts|minimize spam/i.test(raw)) {
      return 'TikTok OpenAPI post limit hit for this creator in 24h — wait and try later, or post from the mobile app.';
    }
    if (/scope_not_authorized|video.publish|video.upload/i.test(raw)) {
      return 'Token missing video.publish (or video.upload). Re-authorize the TikTok user with that scope.';
    }
    if (/401|access_token|expired/i.test(raw)) {
      return 'Access token invalid/expired — run TikTok OAuth again and paste the new token.';
    }
    if (/POLLINATIONS_API_KEY|pollinations/i.test(raw)) {
      return 'Add POLLINATIONS_API_KEY in backend .env for real AI video with motion + voice. Without it we make a zoom reel from an AI image + narration.';
    }
    if (/ffmpeg/i.test(raw)) {
      return 'Install ffmpeg on the backend host, or supply a ready MP4 VideoUrl / Pollinations video key.';
    }
    return undefined;
  }
}
