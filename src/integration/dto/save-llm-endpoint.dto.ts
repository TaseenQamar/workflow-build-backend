import { IsIn, IsOptional, IsString } from 'class-validator';
import { AI_PROVIDER_NAMES } from '../llm-provider.catalog';

export class SaveLlmEndpointDto {
  @IsIn(AI_PROVIDER_NAMES)
  provider!: (typeof AI_PROVIDER_NAMES)[number];

  @IsOptional()
  @IsString()
  apiKey?: string;

  @IsOptional()
  @IsString()
  baseUrl?: string;

  @IsOptional()
  @IsString()
  defaultModel?: string;
}
