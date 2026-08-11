/** Video generation tools for TikTok / YouTube Shorts. */

export type VideoToolName =
  | 'local'
  | 'pollinations'
  | 'replicate'
  | 'fal';

export const VIDEO_TOOL_NAMES: VideoToolName[] = [
  'local',
  'pollinations',
  'replicate',
  'fal',
];

export function isVideoToolName(value: unknown): value is VideoToolName {
  return (
    typeof value === 'string' &&
    (VIDEO_TOOL_NAMES as string[]).includes(value)
  );
}

export interface VideoToolPreset {
  id: VideoToolName;
  label: string;
  free: boolean;
  needsKey: boolean;
  loginUrl: string;
  keysUrl: string;
  defaultModel: string;
  models: string[];
  hint: string;
}

export const VIDEO_TOOL_PRESETS: VideoToolPreset[] = [
  {
    id: 'pollinations',
    label: 'Pollinations (motion video)',
    free: false,
    needsKey: true,
    loginUrl: 'https://enter.pollinations.ai',
    keysUrl: 'https://enter.pollinations.ai/keys',
    defaultModel: 'wan-fast',
    models: ['wan-fast', 'p-video', 'wan', 'veo', 'nova-reel', 'seedance-2.0'],
    hint:
      'Real motion (~0.05 pollen / short clip with wan-fast). Balance 0 = fail. Earn Quests or buy $1 at enter.pollinations.ai — no unlimited free T2V API exists.',
  },
  {
    id: 'local',
    label: 'Local FFmpeg reel',
    free: true,
    needsKey: false,
    loginUrl: '',
    keysUrl: '',
    defaultModel: 'multi-scene',
    models: ['multi-scene'],
    hint: 'Free — AI images + zoom/fade + TTS. Not real AI motion.',
  },
  {
    id: 'replicate',
    label: 'Replicate',
    free: false,
    needsKey: true,
    loginUrl: 'https://replicate.com/signin',
    keysUrl: 'https://replicate.com/account/api-tokens',
    defaultModel: 'wan-video/wan-2.1-1.3b',
    models: [
      'wan-video/wan-2.1-1.3b',
      'minimax/video-01',
      'lucataco/animate-diff',
    ],
    hint: 'Pay-as-you-go — replicate.com (login → API token)',
  },
  {
    id: 'fal',
    label: 'fal.ai',
    free: false,
    needsKey: true,
    loginUrl: 'https://fal.ai/login',
    keysUrl: 'https://fal.ai/dashboard/keys',
    defaultModel: 'fal-ai/minimax/video-01-live',
    models: [
      'fal-ai/minimax/video-01-live',
      'fal-ai/wan/v2.1/t2v',
      'fal-ai/kling-video/v1.6/standard/text-to-video',
    ],
    hint: 'Credit-based — fal.ai (login → API key)',
  },
];

export function getVideoToolPreset(id: VideoToolName): VideoToolPreset {
  return (
    VIDEO_TOOL_PRESETS.find((p) => p.id === id) ?? VIDEO_TOOL_PRESETS[0]!
  );
}
