/** Supported AI providers — Gemini is native; others use OpenAI-compatible chat/completions. */
export type AiProviderName =
  | 'openai'
  | 'gemini'
  | 'groq'
  | 'openrouter'
  | 'ollama'
  | 'custom';

export const AI_PROVIDER_NAMES: AiProviderName[] = [
  'openai',
  'gemini',
  'groq',
  'openrouter',
  'ollama',
  'custom',
];

export function isAiProviderName(value: unknown): value is AiProviderName {
  return (
    typeof value === 'string' &&
    (AI_PROVIDER_NAMES as string[]).includes(value)
  );
}

export interface LlmProviderPreset {
  id: AiProviderName;
  label: string;
  kind: 'gemini' | 'openai-compatible';
  free: boolean;
  needsKey: boolean;
  defaultBaseUrl: string;
  defaultModel: string;
  models: string[];
  hint: string;
}

export const LLM_PROVIDER_PRESETS: LlmProviderPreset[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    kind: 'openai-compatible',
    free: false,
    needsKey: true,
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    models: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini', 'o4-mini'],
    hint: 'Official OpenAI API (paid)',
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    kind: 'gemini',
    free: true,
    needsKey: true,
    defaultBaseUrl: '',
    defaultModel: 'gemini-2.0-flash',
    models: ['gemini-2.0-flash', 'gemini-2.0-flash-lite', 'gemini-1.5-flash'],
    hint: 'Google AI Studio free tier',
  },
  {
    id: 'groq',
    label: 'Groq',
    kind: 'openai-compatible',
    free: true,
    needsKey: true,
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.1-8b-instant',
    models: [
      'llama-3.1-8b-instant',
      'llama-3.3-70b-versatile',
      'openai/gpt-oss-20b',
      'openai/gpt-oss-120b',
    ],
    hint: 'Fast free-tier OpenAI-compatible API — console.groq.com',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    kind: 'openai-compatible',
    free: true,
    needsKey: true,
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'meta-llama/llama-3.2-3b-instruct:free',
    models: [
      'meta-llama/llama-3.2-3b-instruct:free',
      'google/gemma-2-9b-it:free',
      'mistralai/mistral-7b-instruct:free',
      'qwen/qwen-2.5-7b-instruct:free',
    ],
    hint: 'Many free models — openrouter.ai (use :free model ids)',
  },
  {
    id: 'ollama',
    label: 'Ollama (Local)',
    kind: 'openai-compatible',
    free: true,
    needsKey: false,
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'llama3.2',
    models: ['llama3.2', 'llama3.1', 'mistral', 'phi3', 'gemma2'],
    hint: '100% free local models — install Ollama and pull a model',
  },
  {
    id: 'custom',
    label: 'Custom API URL',
    kind: 'openai-compatible',
    free: true,
    needsKey: false,
    defaultBaseUrl: '',
    defaultModel: '',
    models: [],
    hint: 'Any OpenAI-compatible endpoint (Together, Fireworks, LM Studio, vLLM, etc.)',
  },
];

export function getProviderPreset(id: AiProviderName): LlmProviderPreset {
  return (
    LLM_PROVIDER_PRESETS.find((p) => p.id === id) ?? LLM_PROVIDER_PRESETS[0]
  );
}

/** Normalize base URL so we can append `/chat/completions`. */
export function normalizeOpenAiBaseUrl(baseUrl: string): string {
  let url = baseUrl.trim().replace(/\/+$/, '');
  if (!url) return 'https://api.openai.com/v1';
  if (url.endsWith('/chat/completions')) {
    url = url.slice(0, -'/chat/completions'.length).replace(/\/+$/, '');
  }
  if (!url.endsWith('/v1') && !/\/v\d+$/.test(url)) {
    url = `${url}/v1`;
  }
  return url;
}
