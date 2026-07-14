import { IsIn } from 'class-validator';

export type AiProviderName = 'openai' | 'gemini';

export class SetAiProviderDto {
  @IsIn(['openai', 'gemini'])
  provider: AiProviderName;
}
