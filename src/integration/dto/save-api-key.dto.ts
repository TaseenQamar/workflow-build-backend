import { IsEnum, IsString, MinLength } from 'class-validator';
import { IntegrationType } from '@prisma/client';

export class SaveApiKeyDto {
  @IsEnum(IntegrationType)
  type: IntegrationType;

  @IsString()
  @MinLength(8)
  apiKey: string;
}
