import { IsString, MinLength } from 'class-validator';

export class SavePollinationsCredentialsDto {
  @IsString()
  @MinLength(8)
  apiKey!: string;
}
