import { IsIn, IsOptional, IsString, IsNumber } from 'class-validator';
import { Type } from 'class-transformer';

export class SaveEmailCredentialsDto {
  @IsIn(['sendgrid', 'smtp'])
  mode!: 'sendgrid' | 'smtp';

  @IsOptional()
  @IsString()
  sendgridApiKey?: string;

  @IsOptional()
  @IsString()
  smtpHost?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  smtpPort?: number;

  @IsOptional()
  @IsString()
  smtpUser?: string;

  @IsOptional()
  @IsString()
  smtpPass?: string;

  @IsOptional()
  @IsString()
  fromEmail?: string;

  @IsOptional()
  @IsString()
  fromName?: string;
}
