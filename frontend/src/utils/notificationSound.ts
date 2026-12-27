/** 本机合成的短提示音：一次性生成单声道采样，不下载音频、不占用语音朗读通道。 */
export const SOUND_IDS = ['drop', 'glass', 'wood', 'digital', 'bubble', 'bell'] as const
export type SoundId = typeof SOUND_IDS[number]

const durations: Record<SoundId, number> = {
  drop: 0.4, glass: 0.5, wood: 0.3, digital: 0.4, bubble: 0.3, bell: 0.7,
}

/** 以指数衰减的共振和短滑频模拟水滴、敲击等。首尾收至零以免点击声。 */
export function synthesizeSound(id: SoundId, sampleRate: number) {
  const samples = new Float32Array(Math.round(sampleRate * durations[id]))
  const tau = 2 * Math.PI
  // sweep 是瞬时频率的初始偏移，phase 为其随时间衰减后的积分。
  function resonance(hz: number, level: number, decay: number, sweep = 0, glide = 0.03) {
    for (let i = 0; i < samples.length; i++) {
      const t = i / sampleRate
      const phase = hz * t + sweep * glide * (1 - Math.exp(-t / glide))
      samples[i] += level * Math.sin(tau * phase) * Math.exp(-t / decay)
    }
  }
  switch (id) {
    case 'drop':
      resonance(910, 0.65, 0.083, -480, 0.026)
      resonance(1830, 0.13, 0.044, -820, 0.03)
      break
    case 'glass':
      resonance(1180, 0.45, 0.13)
      resonance(1778, 0.22, 0.085)
      resonance(2980, 0.10, 0.04)
      break
    case 'wood':
      resonance(385, 0.78, 0.048, 75, 0.009)
      resonance(862, 0.35, 0.026)
      resonance(1510, 0.21, 0.014)
      break
    case 'digital':
      resonance(760, 0.60, 0.10, 230, 0.06)
      resonance(2280, 0.10, 0.07, 690, 0.06)
      break
    case 'bubble':
      resonance(1290, 0.66, 0.053, -1060, 0.047)
      resonance(2570, 0.14, 0.024, -2070, 0.047)
      break
    case 'bell':
      resonance(632, 0.42, 0.19)
      resonance(636, 0.18, 0.21)
      resonance(1590, 0.14, 0.13)
      resonance(2670, 0.05, 0.065)
      break
  }
  for (let i = 0; i < samples.length; i++) {
    samples[i] *= Math.min(1, i / (0.006 * sampleRate), (samples.length - i - 1) / (0.024 * sampleRate))
  }
  return samples
}

/** 主布局和设置试听共用一个播放器；没有成功解锁时丢弃提醒，不排队到下一次点击。 */
export function createNotificationPlayer() {
  let context: AudioContext | undefined
  let gain: GainNode | undefined
  let source: AudioBufferSourceNode | undefined
  const buffers = new Map<SoundId, AudioBuffer>()

  async function unlock() {
    try {
      if (!context) {
        context = new AudioContext()
        gain = context.createGain()
        gain.connect(context.destination)
      }
      if (context.state !== 'running') await context.resume()
    } catch {
      // 音频设备不可用或浏览器禁止自动播放时，仍保留原本的未读和系统通知。
    }
  }

  function play(id: SoundId, volume: number): boolean {
    if (volume <= 0 || context?.state !== 'running' || !gain) return false
    try {
      let buffer = buffers.get(id)
      if (!buffer) {
        const samples = synthesizeSound(id, context.sampleRate)
        buffer = context.createBuffer(1, samples.length, context.sampleRate)
        buffer.getChannelData(0).set(samples)
        buffers.set(id, buffer)
      }
      source?.stop()
      source = context.createBufferSource()
      source.buffer = buffer
      gain.gain.value = Math.min(1, volume / 100)
      source.connect(gain)
      source.start()
      return true
    } catch {
      return false
    }
  }

  function dispose() {
    source?.stop()
    source = undefined
    gain = undefined
    buffers.clear()
    void context?.close().catch(() => {})
    context = undefined
  }

  return { unlock, play, dispose }
}
