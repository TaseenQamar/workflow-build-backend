import { IsIn } from 'class-validator';
import { AI_PROVIDER_NAMES } from '../llm-provider.catalog';

export class SetAiProviderDto {
  @IsIn(AI_PROVIDER_NAMES)
  provider!: (typeof AI_PROVIDER_NAMES)[number];
}
