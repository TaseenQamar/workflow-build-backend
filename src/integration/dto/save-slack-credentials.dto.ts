import { IsOptional, IsString, MinLength } from 'class-validator';

export class SaveSlackCredentialsDto {
  @IsString()
  @MinLength(10)
  botToken!: string;

  @IsOptional()
  @IsString()
  defaultChannel?: string;
}
