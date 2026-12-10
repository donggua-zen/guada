/**
 * 音频格式校验。
 *
 * 前端录音统一编码为 16kHz / 单声道 / 16bit PCM WAV 再上传
 * （见前端 utils/voice/audio.ts）。
 * 服务端做基础校验：PCM、常见采样率、声道数、时长与大小，
 * 避免非 WAV 或超长音频被转发给云端 ASR 造成无效计费。
 *
 * DeepSeek ASR 支持 8k–48k 采样率与立体声（只识别左声道），
 * 因此校验不能再写死 16k/mono；具体引擎可在此基础上进一步收紧。
 */

export class SpeechAudioFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpeechAudioFormatError';
  }
}

export interface WavInfo {
  audioFormat: number;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  dataBytes: number;
  durationSeconds: number;
}

export interface WavValidationOptions {
  maxDurationSeconds: number;
  /** 允许的采样率；缺省覆盖 8k–48k 常见档位 */
  allowedSampleRates?: number[];
  /** 允许的最大声道数；缺省 2（立体声只识别左声道由上游决定） */
  maxChannels?: number;
}

const RIFF = 0x52494646; // 'RIFF'
const WAVE = 0x57415645; // 'WAVE'
const WAV_HEADER_BYTES = 44;

const DEFAULT_SAMPLE_RATES = [
  8000, 16000, 22050, 24000, 32000, 44100, 48000,
];

function readFourCC(buffer: Buffer, offset: number): number {
  return buffer.readUInt32BE(offset);
}

/** 解析 WAV 头（只支持 RIFF/WAVE 容器、PCM 编码）。 */
export function parseWav(buffer: Buffer): WavInfo {
  if (!buffer || buffer.length < WAV_HEADER_BYTES) {
    throw new SpeechAudioFormatError('音频数据为空或不是完整的 WAV 文件');
  }
  if (readFourCC(buffer, 0) !== RIFF || readFourCC(buffer, 8) !== WAVE) {
    throw new SpeechAudioFormatError('仅支持 WAV（RIFF/WAVE）音频');
  }

  let offset = 12;
  let fmt: {
    audioFormat: number;
    channels: number;
    sampleRate: number;
    bitsPerSample: number;
  } | null = null;
  let dataBytes = 0;

  while (offset + 8 <= buffer.length) {
    const chunkId = readFourCC(buffer, offset);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (chunkSize > buffer.length - body) {
      throw new SpeechAudioFormatError('WAV 分块长度越界，文件可能已损坏');
    }

    // 'fmt '
    if (chunkId === 0x666d7420) {
      if (chunkSize < 16) {
        throw new SpeechAudioFormatError('WAV fmt 分块不完整');
      }
      fmt = {
        audioFormat: buffer.readUInt16LE(body),
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        bitsPerSample: buffer.readUInt16LE(body + 14),
      };
    } else if (chunkId === 0x64617461) {
      // 'data'
      dataBytes = chunkSize;
    }

    // 分块按偶数字节对齐
    offset = body + chunkSize + (chunkSize % 2);
  }

  if (!fmt) throw new SpeechAudioFormatError('WAV 缺少 fmt 分块');
  if (fmt.audioFormat !== 1) {
    throw new SpeechAudioFormatError('仅支持未压缩的 PCM WAV 音频');
  }
  if (fmt.bitsPerSample !== 16) {
    throw new SpeechAudioFormatError('音频位深必须是 16bit');
  }
  if (dataBytes <= 0) {
    throw new SpeechAudioFormatError('音频内容为空');
  }

  const bytesPerSecond =
    fmt.sampleRate * fmt.channels * (fmt.bitsPerSample / 8);
  return {
    ...fmt,
    dataBytes,
    durationSeconds: dataBytes / bytesPerSecond,
  };
}

/**
 * 解析并校验时长/采样率/声道数。
 * @param options 传数字时等价于只校验时长（兼容旧调用）。
 */
export function validateWav(
  buffer: Buffer,
  options: WavValidationOptions | number,
): WavInfo {
  const config: WavValidationOptions =
    typeof options === 'number'
      ? { maxDurationSeconds: options }
      : options;
  const info = parseWav(buffer);
  const allowedRates = config.allowedSampleRates ?? DEFAULT_SAMPLE_RATES;
  const maxChannels = config.maxChannels ?? 2;

  if (!allowedRates.includes(info.sampleRate)) {
    throw new SpeechAudioFormatError(
      `不支持的音频采样率（${info.sampleRate}Hz）`,
    );
  }
  if (info.channels < 1 || info.channels > maxChannels) {
    throw new SpeechAudioFormatError(
      `不支持的声道数（${info.channels}），最多 ${maxChannels} 声道`,
    );
  }
  if (info.durationSeconds > config.maxDurationSeconds) {
    throw new SpeechAudioFormatError(
      `录音时长超出上限（${Math.ceil(info.durationSeconds)}s > ${config.maxDurationSeconds}s）`,
    );
  }
  return info;
}
