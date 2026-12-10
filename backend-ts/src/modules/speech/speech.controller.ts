import {
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Put,
  Res,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { SpeechService } from './speech.service';
import { SynthesizeDto, TranscribeDto } from './speech.dto';
import type { SpeechSettings } from './speech.types';

@Controller('speech')
export class SpeechController {
  constructor(private readonly speechService: SpeechService) {}

  /**
   * 语音能力目录：前端据此决定麦克风/朗读按钮是否渲染。
   * 默认关闭时 asr.ready / tts.ready 均为 false。
   */
  @Get('catalog')
  async getCatalog() {
    return this.speechService.getCatalog();
  }

  /**
   * 更新语音设置（引擎选择 + 引擎私有配置）。
   *
   * 独立于通用 /settings/:group，原因：
   * - engineConfigs 需要按引擎深合并（避免整对象覆盖丢配置）；
   * - 密码字段的 SPEECH_SECRET_KEEP 需要宿主替换回旧值；
   * - 保存后直接返回最新 catalog，前端一次请求刷新按钮显隐。
   */
  @Put('settings')
  async updateSettings(@Body() body: Partial<SpeechSettings>) {
    return this.speechService.updateSettings(body ?? {});
  }

  /**
   * 语音识别：一次完整录音（16k/mono/16bit WAV）→ 文本。
   * 音频只在内存中转发给引擎，不落盘、不入会话。
   */
  @Post('transcribe')
  @HttpCode(200)
  @UseInterceptors(FileInterceptor('file'))
  async transcribe(
    @UploadedFile() file: Express.Multer.File,
    @Body() body: TranscribeDto,
  ) {
    return this.speechService.transcribe(
      {
        buffer: file?.buffer,
        size: file?.size ?? 0,
        mimetype: file?.mimetype,
        originalname: file?.originalname,
      },
      body,
    );
  }

  /**
   * 语音合成：返回音频二进制（OpenAI 兼容引擎通常 audio/mpeg，DeepSeek 为 audio/wav）。
   * 前端逐段调用，段内缓冲后播放。
   */
  @Post('synthesize')
  @HttpCode(200)
  async synthesize(
    @Body() body: SynthesizeDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const result = await this.speechService.synthesize(body);
    res.setHeader('X-Speech-Engine', result.engineId);
    res.setHeader(
      'X-Speech-Model',
      encodeURIComponent(result.model ?? ''),
    );
    res.setHeader('Cache-Control', 'no-store');
    return new StreamableFile(result.audio, {
      type: result.contentType,
      length: result.audio.length,
    });
  }
}
