import { IsNumber, IsOptional, IsString, Length, Max, Min } from 'class-validator';

export class TranscribeDto {
  /** 临时覆盖设置中的 ASR 引擎（设置页测试用） */
  @IsOptional()
  @IsString()
  engineId?: string;

  /** 临时覆盖语言提示；引擎不支持时忽略 */
  @IsOptional()
  @IsString()
  language?: string;
}

export class SynthesizeDto {
  @IsString()
  @Length(1, 2000)
  text: string;

  /** 临时覆盖设置中的 TTS 引擎（设置页试听/测试用） */
  @IsOptional()
  @IsString()
  engineId?: string;

  @IsOptional()
  @IsString()
  voice?: string;

  @IsOptional()
  @IsNumber()
  @Min(0.5)
  @Max(2)
  speed?: number;
}
