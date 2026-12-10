import { Global, Module } from '@nestjs/common';
import { MulterModule } from '@nestjs/platform-express';
import { SpeechController } from './speech.controller';
import { SpeechService } from './speech.service';
import { SpeechEngineRegistry } from './speech-engine.registry';
import { SPEECH_LIMITS } from './speech.types';

import * as multer from 'multer';

/**
 * 语音模块（全局）。
 *
 * - 宿主不内置任何后端语音引擎（浏览器 TTS 由前端处理）；
 * - 所有 TTS/ASR 引擎由外部插件通过 PluginApi.registerSpeechEngine 注册；
 * - PluginManager 需要注入 SpeechEngineRegistry，因此模块标记 @Global 并导出。
 */
@Global()
@Module({
  imports: [
    MulterModule.register({
      // 录音需要完整 buffer 做 WAV 头校验并转发给引擎；
      // 上限在进入 handler 之前生效，超限请求不会占用内存。
      storage: multer.memoryStorage(),
      limits: {
        fileSize: SPEECH_LIMITS.maxUploadBytes,
      },
    }),
  ],
  controllers: [SpeechController],
  providers: [SpeechService, SpeechEngineRegistry],
  exports: [SpeechService, SpeechEngineRegistry],
})
export class SpeechModule {}
