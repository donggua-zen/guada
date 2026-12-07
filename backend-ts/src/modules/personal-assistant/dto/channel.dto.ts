import { IsIn, IsOptional, IsString, Length, MaxLength } from 'class-validator';

export class WechatVerificationDto {
  @IsString()
  @Length(4, 8)
  code!: string;
}

export class FeishuRegisterStartDto {
  @IsOptional()
  @IsIn(['feishu', 'lark'])
  domain?: 'feishu' | 'lark';
}

export class FeishuManualCredentialsDto {
  @IsString()
  @MaxLength(200)
  appId!: string;

  @IsString()
  @MaxLength(500)
  appSecret!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  domain?: string;
}
