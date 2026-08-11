import { IsOptional, IsString, MinLength } from 'class-validator';

export class SaveVideoToolDto {
  @IsString()
  provider!: string;

  @IsOptional()
  @IsString()
  @MinLength(8)
  apiKey?: string;

  @IsOptional()
  @IsString()
  model?: string;

  /** When true, set this provider as the active video tool */
  @IsOptional()
  setActive?: boolean | string;
}

export class SetVideoToolDto {
  @IsString()
  provider!: string;

  @IsOptional()
  @IsString()
  model?: string;
}
