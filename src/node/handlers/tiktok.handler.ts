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
    } else if (captionColumn) {
      message = this.sheetMark.resolveSheetColumn(context, captionColumn);
      if (message) context.data['message'] = message;
    }
    if (!message) message = this.sheetMark.resolveCaption(context);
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
      String(node.data['imageUrl'] ?? '{{imageUrl}}'),
      context.data,
    ).trim();
    if (/^https:\/\//i.test(nodeImageUrl)) context.data['imageUrl'] = nodeImageUrl;
    const nodeImagePrompt = interpolateTemplate(
      String(node.data['imagePrompt'] ?? '{{imagePrompt}}'),
      context.data,
    ).trim();
    if (nodeImagePrompt && !nodeImagePrompt.includes('{{')) {
      context.data['imagePrompt'] = nodeImagePrompt;
      context.data['slackImagePrompt'] = nodeImagePrompt;
    }
    const nodeVideoUrl = interpolateTemplate(
      String(node.data['videoUrl'] ?? '{{videoUrl}}'),
      context.data,
    ).trim();
    if (/^https:\/\//i.test(nodeVideoUrl)) context.data['videoUrl'] = nodeVideoUrl;
    const nodeVideoPrompt = interpolateTemplate(
      String(node.data['videoPrompt'] ?? '{{videoPrompt}}'),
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
    const videoUrl = String(context.data['videoUrl'] ?? '').trim();
    let videoPrompt = String(context.data['videoPrompt'] ?? '').trim();
    // Prefer sheet nextPost.videoPrompt when column mapping missed it
    const next = context.data['nextPost'] as
      | { videoPrompt?: string; imagePrompt?: string; message?: string }
      | undefined;
    if (!videoPrompt) {
      videoPrompt = String(next?.videoPrompt ?? '').trim();
    }
    if (!videoPrompt) {
      videoPrompt = this.sheetMark.resolveSheetColumn(context, 'videoPrompt');
    }
    let imagePrompt = this.sheetMark.getImagePrompt(context);
    const existingImage = this.sheetMark.getExistingImageUrl(context);
    const combinedBrief = [videoPrompt, chatText, message, imagePrompt]
      .filter(Boolean)
      .join('\n');
    const brief = this.parseVideoBrief(combinedBrief);
    const mediaPrompt =
      brief.visualPrompt ||
      videoPrompt ||
      imagePrompt ||
      message ||
      this.promptFromChat(chatText) ||
      'Vertical 9:16 cinematic motivational short video for TikTok, vibrant lighting, high quality, smooth motion';
    if (!videoPrompt) videoPrompt = mediaPrompt;
    if (!imagePrompt) imagePrompt = mediaPrompt;
    const narration = this.buildNarration(brief);
    context.data['videoPrompt'] = videoPrompt;
    context.data['imagePrompt'] = imagePrompt;
    context.data['slackImagePrompt'] = imagePrompt;
    context.data['_tiktokNarration'] = narration;
    context.data['_tiktokDuration'] = brief.durationSec;
    context.data['_tiktokLanguage'] = brief.language;
    if (!message) {
      message =
        brief.language === 'ur'
          ? 'Motivation — Cluster Valley AI'
          : 'Motivation — Cluster Valley AI';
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

      const video = await this.resolveVideoBuffer(context, {
        videoUrl,
        videoPrompt: mediaPrompt,
        imageUrl,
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

  private async resolveVideoBuffer(
    context: ExecutionContext,
    input: {
      videoUrl: string;
      videoPrompt: string;
      imageUrl: string;
      imagePrompt: string;
      narration?: string;
      durationSec?: number;
      language?: string;
    },
  ): Promise<{ buffer: Buffer; source: string; error?: string }> {
    const duration = Math.max(4, Math.min(Number(input.durationSec) || 7, 12));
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

    if (input.videoPrompt) {
      const generated = await this.openai.generateVideo(input.videoPrompt, {
        aspectRatio: '9:16',
        duration,
        audio: true,
        imageUrl: /^https:\/\//i.test(input.imageUrl)
          ? input.imageUrl
          : undefined,
      });
      if (generated.buffer?.length) {
        return {
          buffer: generated.buffer,
          source: generated.provider || 'ai_video',
        };
      }
      if (generated.error) {
        this.logger.warn(`TikTok AI video: ${generated.error}`);
      }
    }

    let imageBuf: Buffer | null = null;
    if (/^https:\/\//i.test(input.imageUrl)) {
      try {
        imageBuf = await this.downloadBinary(input.imageUrl);
      } catch {
        imageBuf = null;
      }
    }
    if (!imageBuf?.length && input.imagePrompt) {
      const img = await this.openai.generateImage(input.imagePrompt);
      if (img.buffer?.length) imageBuf = img.buffer;
      else if (img.error) {
        this.logger.warn(`TikTok image gen for video: ${img.error}`);
      }
    }
    if (imageBuf?.length) {
      try {
        // Never fall back to raw sheet/videoPrompt text — that reads like instructions
        const narration =
          String(input.narration ?? '').trim() ||
          this.buildNarration({
            language: (input.language as 'en' | 'ur' | 'hi' | 'ar') || 'en',
            durationSec: duration,
            topic: 'motivation',
          });
        const mp4 = await this.imageToVerticalMp4(
          imageBuf,
          duration,
          narration,
          input.language || 'en',
        );
        return { buffer: mp4, source: 'image_to_video_motion_voice' };
      } catch (err) {
        const msg =
          err instanceof Error
            ? err.message
            : 'ffmpeg image→video conversion failed';
        this.logger.warn(`TikTok image→video: ${msg}`);
        return {
          buffer: Buffer.alloc(0),
          source: 'image_to_video',
          error: /ENOENT|ffmpeg/i.test(msg)
            ? 'ffmpeg is not installed on the backend (needed for image→video). Photo fallback will be used.'
            : msg,
        };
      }
    }

    return {
      buffer: Buffer.alloc(0),
      source: 'none',
      error: input.videoPrompt
        ? 'AI video failed and no image could be generated for fallback'
        : 'No VideoUrl, AI video, or ImagePrompt available',
    };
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

  /** Still image → 9:16 MP4 with Ken Burns zoom + spoken narration (macOS say / espeak / soft pad). */
  private async imageToVerticalMp4(
    image: Buffer,
    seconds: number,
    narration?: string,
    language = 'en',
  ): Promise<Buffer> {
    const dir = await mkdtemp(join(tmpdir(), 'tt-media-'));
    const inPath = join(dir, 'in.jpg');
    const outPath = join(dir, 'out.mp4');
    const voiceAiff = join(dir, 'voice.aiff');
    const voiceWav = join(dir, 'voice.wav');
    const dur = Math.max(4, Math.min(seconds, 12));
    await writeFile(inPath, image);

    const spoken = this.narrationScript(narration);
    const voice = this.pickSayVoice(language);
    let hasVoice = false;
    try {
      await execFileAsync('say', ['-v', voice, '-o', voiceAiff, spoken], {
        timeout: 45_000,
      });
      hasVoice = true;
    } catch {
      try {
        await execFileAsync('say', ['-o', voiceAiff, spoken], {
          timeout: 45_000,
        });
        hasVoice = true;
      } catch {
        try {
          await execFileAsync(
            'espeak',
            ['-w', voiceWav, spoken],
            { timeout: 45_000 },
          );
          hasVoice = true;
        } catch {
          hasVoice = false;
        }
      }
    }

    const voiceFile = hasVoice
      ? (await this.fileExists(voiceAiff))
        ? voiceAiff
        : voiceWav
      : '';

    // Ken Burns: slow zoom so the clip feels like a reel, not a frozen photo
    const vf =
      `scale=900:1600:force_original_aspect_ratio=increase,` +
      `crop=720:1280,` +
      `zoompan=z='min(1.0+0.0012*on,1.25)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=720x1280:fps=30,` +
      `format=yuv420p`;

    try {
      if (voiceFile) {
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-loop',
            '1',
            '-i',
            inPath,
            '-i',
            voiceFile,
            '-vf',
            vf,
            '-t',
            String(dur),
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
            '-shortest',
            '-movflags',
            '+faststart',
            outPath,
          ],
          { timeout: 120_000 },
        );
      } else {
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-loop',
            '1',
            '-i',
            inPath,
            '-f',
            'lavfi',
            '-i',
            `sine=frequency=220:sample_rate=44100:duration=${dur}`,
            '-f',
            'lavfi',
            '-i',
            `sine=frequency=330:sample_rate=44100:duration=${dur}`,
            '-filter_complex',
            `[0:v]${vf}[v];[1:a][2:a]amix=inputs=2:duration=longest,volume=0.08,afade=t=in:st=0:d=0.8,afade=t=out:st=${Math.max(1, dur - 1)}:d=0.8[a]`,
            '-map',
            '[v]',
            '-map',
            '[a]',
            '-t',
            String(dur),
            '-c:v',
            'libx264',
            '-pix_fmt',
            'yuv420p',
            '-c:a',
            'aac',
            '-movflags',
            '+faststart',
            outPath,
          ],
          { timeout: 120_000 },
        );
      }
      return await readFile(outPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `ffmpeg is required to turn AI images into TikTok videos (${msg}). Install ffmpeg, or provide a VideoUrl / AI video.`,
      );
    } finally {
      await Promise.all(
        [inPath, outPath, voiceAiff, voiceWav].map((p) =>
          unlink(p).catch(() => undefined),
        ),
      );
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

    let durationSec = 7;
    const durMatch =
      text.match(/\b(\d{1,2})\s*(s|sec|secs|second|seconds)\b/i) ||
      text.match(/\b(\d{1,2})\s*s\b/i);
    if (durMatch) {
      durationSec = Math.max(4, Math.min(Number(durMatch[1]) || 7, 12));
    } else if (/\b10\s*s\b|10s\b/i.test(text)) {
      durationSec = 10;
    }

    const topic = text
      .replace(/\b(in|language)\s*(english|urdu|hindi|arabic|roman\s*urdu)\b/gi, ' ')
      .replace(/\b\d{1,2}\s*(s|sec|secs|second|seconds)\b/gi, ' ')
      .replace(
        /\b(create|generate|make|banao|bana|please|pls|could you|can you|post|tiktok|video|reel|ai)\b/gi,
        ' ',
      )
      .replace(/\s+/g, ' ')
      .trim() || 'motivation success mindset';

    const visualPrompt = `Vertical 9:16 cinematic TikTok reel about ${topic}, motivational energy, dramatic lighting, high quality, smooth motion, no text overlay`;

    return { language, durationSec, topic, visualPrompt };
  }

  private buildNarration(brief: {
    language: 'en' | 'ur' | 'hi' | 'ar';
    durationSec: number;
    topic: string;
  }): string {
    // Spoken audio = ONE short motivation line only (never sheet prompt / brand / instructions)
    const en = [
      'Your only limit is the one you set for yourself.',
      'Small steps every day become big results.',
      'Discipline beats motivation when motivation fades.',
      'Start before you feel ready.',
      'Progress is better than perfection.',
      'You do not have to be extreme, just consistent.',
      'The hard days are building a stronger you.',
      'Show up today. Future you will thank you.',
      'Doubt kills more dreams than failure ever will.',
      'Keep going. Quiet progress still counts.',
      'One focused hour can change your whole week.',
      'Be proud of how far you have already come.',
      'Your comeback starts with one decision.',
      'Stop waiting for perfect. Begin with possible.',
      'Energy follows action. Move first.',
      'You are closer than you think. Do not quit.',
      'Win the morning, and you win the day.',
      'Courage is doing it scared.',
      'Make today count in one honest effort.',
      'Believe it, then build it.',
    ];
    const ur = [
      'Apni mehnat par yakeen rakho.',
      'Chhote qadam bhi bari kamyabi banate hain.',
      'Himmat rakho, raasta khud banega.',
      'Aaj ka ek faisla kal badal sakta hai.',
      'Thakna normal hai, rukna zaroori nahi.',
      'Koshish jaari rakho, natija aayega.',
      'Apne aap se wada karo: main rukunga nahi.',
      'Mushkil waqt hi asal taqat banata hai.',
      'Sapne dekhna kaafi nahi, amal zaroori hai.',
      'Har subah naya mauqa hai. Istemal karo.',
      'Kamzor feel hona theek hai, haar maanna nahi.',
      'Khud par invest karo, koi aur nahi karega.',
      'Aage badho, peeche mat dekho.',
      'Sabr aur mehnat sab jeet late hain.',
      'Tum kar sakte ho. Bas shuru karo.',
    ];
    const hi = [
      'अपनी मेहनत पर भरोसा रखो।',
      'छोटे कदम भी बड़ी सफलता बनाते हैं।',
      'हिम्मत रखो, रास्ता खुद बनेगा।',
      'आज का एक फैसला कल बदल सकता है।',
      'कोशिश जारी रखो, नतीजा आएगा।',
      'रुको मत। आगे बढ़ो।',
      'सपने देखने से काम नहीं, अमल जरूरी है।',
      'हर सुबह नया मौका है। इस्तेमाल करो।',
      'तुम कर सकते हो। बस शुरू करो।',
      'मेहनत कभी बेकार नहीं जाती।',
    ];
    const ar = [
      'ثق بجهدك.',
      'الخطوات الصغيرة تصنع نتائج كبيرة.',
      'لا تتوقف. استمر.',
      'ابدأ اليوم ولو كان صعباً.',
      'أنت أقوى مما تظن.',
    ];

    const pool =
      brief.language === 'ur'
        ? ur
        : brief.language === 'hi'
          ? hi
          : brief.language === 'ar'
            ? ar
            : en;
    const idx = Math.floor(Math.random() * pool.length);
    return pool[idx] ?? en[0];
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
    // Keep exactly the motivation line — do not expand or append branding
    const t = String(raw ?? '')
      .replace(/https?:\/\/\S+/gi, ' ')
      .replace(/\bcluster\s*valley\s*ai\b/gi, ' ')
      .replace(/\b(create|generate|make|motivate\s+video|video\s+\d+\s*s?|tiktok|reel)\b/gi, ' ')
      .replace(/[#*_`]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!t || t.length < 8) {
      return 'Your only limit is the one you set for yourself.';
    }
    // If it still looks like a sheet instruction, replace with a clean line
    if (
      /create|generate|prompt|excel|sheet|column|post on|10s|seconds/i.test(t)
    ) {
      return 'Small steps every day become big results.';
    }
    return t.length > 140 ? `${t.slice(0, 137)}…` : t;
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
      return 'Vertical 9:16 cinematic motivational short video, vibrant, high quality, social media reel, smooth motion';
    }
    return '';
  }

  private tiktokHint(raw: string): string | undefined {
    if (/unaudited_client_can_only_post_to_private|SELF_ONLY/i.test(raw)) {
      return 'Unaudited TikTok apps can only post privately (SELF_ONLY). Submit the app for audit to post publicly.';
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
