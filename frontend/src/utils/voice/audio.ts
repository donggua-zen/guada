/**
 * 浏览器录音与 WAV 编码。
 *
 * - getUserMedia 采集麦克风，MediaRecorder 录完整段（非流式）
 * - 停止后 decodeAudioData → OfflineAudioContext 重采样为 16kHz 单声道
 * - 手写 44 字节 WAV 头，产出 16bit PCM WAV
 *
 * 之所以在浏览器侧统一转 WAV：各云端 ASR 对 webm/mp4/ogg 的支持不一致，
 * 而 16kHz 单声道 WAV 是 OpenAI 兼容 /audio/transcriptions 的公共子集。
 */

export type VoiceInputErrorCode =
  | 'unsupported'
  | 'insecure'
  | 'permission'
  | 'deviceMissing'
  | 'empty'
  | 'interrupted'
  | 'unavailable';

export class VoiceInputError extends Error {
  constructor(
    public readonly code: VoiceInputErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'VoiceInputError';
  }
}

const TARGET_SAMPLE_RATE = 16000;
const MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/mp4',
];

function pickRecorderMimeType(): string | undefined {
  if (typeof MediaRecorder === 'undefined') return undefined;
  return MIME_CANDIDATES.find((type) => MediaRecorder.isTypeSupported(type));
}

/** 把单声道 float 采样编码为 16bit PCM WAV */
export function encodeWav(samples: Float32Array, sampleRate: number): ArrayBuffer {
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeString = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };

  writeString(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true); // fmt 分块长度
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // 单声道
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // 16bit
  writeString(36, 'data');
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }
  return buffer;
}

/**
 * 把任意录音容器解码并重采样为 16kHz 单声道 WAV Blob。
 * 解码失败视为空录音（部分浏览器在极短录音时产出损坏容器）。
 */
export async function convertBlobToWav(blob: Blob): Promise<Blob> {
  if (!blob.size) {
    throw new VoiceInputError('empty', '没有录到声音');
  }

  const AudioContextCtor: typeof AudioContext | undefined =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (!AudioContextCtor) {
    throw new VoiceInputError('unsupported', '当前环境不支持音频处理');
  }

  const decodeContext = new AudioContextCtor();
  let decoded: AudioBuffer;
  try {
    decoded = await decodeContext.decodeAudioData(await blob.arrayBuffer());
  } catch {
    throw new VoiceInputError('empty', '录音数据无法解码，请重试');
  } finally {
    void decodeContext.close();
  }

  if (!decoded.length) {
    throw new VoiceInputError('empty', '没有录到声音');
  }

  const frames = Math.max(1, Math.ceil(decoded.duration * TARGET_SAMPLE_RATE));
  const OfflineCtor: typeof OfflineAudioContext =
    window.OfflineAudioContext ??
    (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext })
      .webkitOfflineAudioContext;

  let rendered: AudioBuffer;
  if (OfflineCtor) {
    const offline = new OfflineCtor(1, frames, TARGET_SAMPLE_RATE);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start(0);
    rendered = await offline.startRendering();
  } else {
    // 极老浏览器降级：不做重采样，直接使用解码后的第一声道
    rendered = decoded;
  }

  const samples = rendered.getChannelData(0);
  return new Blob([encodeWav(samples, rendered.sampleRate)], {
    type: 'audio/wav',
  });
}

/** 麦克风设备偏好（设备级偏好，与账号/会话无关） */
export const MICROPHONE_STORAGE_KEY = 'gd.voice.microphone';

export function getPreferredMicrophoneId(): string | null {
  try {
    const value = localStorage.getItem(MICROPHONE_STORAGE_KEY);
    return value && value !== 'default' ? value : null;
  } catch {
    return null;
  }
}

export function setPreferredMicrophoneId(deviceId: string | null): void {
  try {
    if (!deviceId || deviceId === 'default') {
      localStorage.removeItem(MICROPHONE_STORAGE_KEY);
    } else {
      localStorage.setItem(MICROPHONE_STORAGE_KEY, deviceId);
    }
  } catch {
    // localStorage 不可用时静默忽略：只影响设备记忆，不影响录音
  }
}

export async function listMicrophoneDevices(): Promise<MediaDeviceInfo[]> {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((device) => device.kind === 'audioinput');
  } catch {
    return [];
  }
}

/**
 * 一次完整录音会话。
 *
 * 生命周期：start() → (amplitude() 轮询电平) → stop() 得到 WAV Blob；
 * 任一步失败都调用 dispose() 释放轨道与 AudioContext。
 */
export class MicrophoneRecorder {
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private audioContext: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private levelBuffer: Float32Array | null = null;
  private interrupted = false;
  private stopping = false;

  async start(options: { deviceId?: string | null } = {}): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new VoiceInputError('unsupported', '当前浏览器不支持录音');
    }
    if (typeof window !== 'undefined' && !window.isSecureContext) {
      throw new VoiceInputError(
        'insecure',
        '录音需要 HTTPS 或 localhost 安全上下文',
      );
    }
    if (typeof MediaRecorder === 'undefined') {
      throw new VoiceInputError('unsupported', '当前浏览器不支持录音编码');
    }

    const audioConstraints: MediaTrackConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    };
    if (options.deviceId) audioConstraints.deviceId = { exact: options.deviceId };

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraints,
        video: false,
      });
    } catch (error) {
      const name = (error as DOMException)?.name;
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        throw new VoiceInputError('permission', '麦克风权限被拒绝');
      }
      if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        throw new VoiceInputError('deviceMissing', '没有找到可用的麦克风');
      }
      if (name === 'NotReadableError' || name === 'TrackStartError') {
        throw new VoiceInputError('deviceMissing', '麦克风被其他应用占用');
      }
      throw new VoiceInputError('unavailable', '无法访问麦克风');
    }

    // 设备拔出/系统收回时 MediaRecorder 不会报错，只会在轨道上触发 ended
    for (const track of this.stream.getAudioTracks()) {
      track.addEventListener('ended', () => {
        if (!this.stopping) this.interrupted = true;
      });
    }

    const AudioContextCtor: typeof AudioContext | undefined =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (AudioContextCtor) {
      this.audioContext = new AudioContextCtor();
      const source = this.audioContext.createMediaStreamSource(this.stream);
      this.analyser = this.audioContext.createAnalyser();
      this.analyser.fftSize = 1024;
      source.connect(this.analyser);
      this.levelBuffer = new Float32Array(this.analyser.fftSize);
    }

    const mimeType = pickRecorderMimeType();
    this.recorder = mimeType
      ? new MediaRecorder(this.stream, { mimeType })
      : new MediaRecorder(this.stream);
    this.chunks = [];
    this.recorder.addEventListener('dataavailable', (event: BlobEvent) => {
      if (event.data?.size) this.chunks.push(event.data);
    });
    this.recorder.start(250);
  }

  /** 当前输入电平（RMS，0–1），用于按钮脉冲 */
  amplitude(): number {
    if (!this.analyser || !this.levelBuffer) return 0;
    // 用中立的 ArrayBuffer 复制，规避 Float32Array<ArrayBufferLike> 的类型收窄
    const buffer = new Float32Array(this.levelBuffer.length);
    this.analyser.getFloatTimeDomainData(buffer);
    let sum = 0;
    for (let i = 0; i < buffer.length; i += 1) sum += buffer[i] * buffer[i];
    return Math.min(1, Math.sqrt(sum / buffer.length) * 4);
  }

  /** 停止录音并返回 16kHz 单声道 WAV */
  async stop(): Promise<Blob> {
    if (!this.recorder) {
      throw new VoiceInputError('empty', '录音尚未开始');
    }
    const recorder = this.recorder;
    this.stopping = true;

    if (recorder.state !== 'inactive') {
      await new Promise<void>((resolve) => {
        recorder.addEventListener('stop', () => resolve(), { once: true });
        recorder.stop();
      });
    }

    if (this.interrupted) {
      this.dispose();
      throw new VoiceInputError('interrupted', '录音被设备中断');
    }
    if (!this.chunks.length) {
      this.dispose();
      throw new VoiceInputError('empty', '没有录到声音');
    }

    const mimeType = recorder.mimeType || 'audio/webm';
    const blob = new Blob(this.chunks, { type: mimeType });
    try {
      return await convertBlobToWav(blob);
    } finally {
      this.dispose();
    }
  }

  /** 释放麦克风轨道、MediaRecorder 与 AudioContext */
  dispose(): void {
    this.stopping = true;
    try {
      if (this.recorder && this.recorder.state !== 'inactive') {
        this.recorder.stop();
      }
    } catch {
      // 已停止
    }
    this.recorder = null;
    this.chunks = [];
    this.analyser = null;
    this.levelBuffer = null;
    if (this.audioContext) {
      void this.audioContext.close().catch(() => undefined);
      this.audioContext = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
  }
}
