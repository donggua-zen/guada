import {
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { SettingsStorage } from '../../common/utils/settings-storage.util';
import {
  ProviderFileConfig,
  ProviderFileStore,
} from '../llm-core/provider-file.store';
import { normalizeSpeechSettings, presetFor } from './speech-presets';
import { SG_SPEECH } from '../../constants/settings.constants';
import {
  SPEECH_LIMITS,
  SPEECH_SECRET_KEEP,
  type SpeechCatalog,
  type SpeechEngineOption,
  type SpeechProviderOption,
  type SpeechSettings,
  type SynthesisResult,
  type TranscriptionResult,
} from './speech.types';
import { SpeechEngineRegistry } from './speech-engine.registry';
import {
  SpeechEngineError,
  type ResolvedSpeechProvider,
  type SpeechAsrCapability,
  type SpeechEngine,
  type SpeechEngineConfigField,
  type SpeechEngineRuntime,
  type SpeechFieldCondition,
  type SpeechTtsCapability,
} from './speech-engine.types';
import { SPEECH_ERROR_CODES } from './speech-error-codes';
import { SpeechAudioFormatError, validateWav } from './audio-format.util';

export interface TranscribeInput {
  buffer: Buffer;
  size: number;
  mimetype?: string;
  originalname?: string;
}

export interface TranscribeOverrides {
  engineId?: string;
  language?: string;
}

export interface SynthesizeInput {
  text: string;
  engineId?: string;
  voice?: string;
  speed?: number;
}

type CapabilityKind = 'asr' | 'tts';

interface ResolvedAsrEngine {
  engine: SpeechEngine;
  capability: SpeechAsrCapability;
  config: Record<string, unknown>;
  runtime: SpeechEngineRuntime;
}

interface ResolvedTtsEngine {
  engine: SpeechEngine;
  capability: SpeechTtsCapability;
  config: Record<string, unknown>;
  runtime: SpeechEngineRuntime;
}

const SETTINGS_KEYS: Array<keyof SpeechSettings> = [
  'asrEnabled',
  'asrEngineId',
  'asrLanguage',
  'asrMaxDurationSeconds',
  'ttsEnabled',
  'ttsEngineId',
  'ttsVoice',
  'ttsBrowserVoice',
  'ttsSpeed',
  'ttsAutoRead',
];

@Injectable()
export class SpeechService {
  private readonly logger = new Logger(SpeechService.name);

  constructor(
    private readonly storage: SettingsStorage,
    private readonly providerStore: ProviderFileStore,
    private readonly engineRegistry: SpeechEngineRegistry,
  ) {}

  async getSettings(): Promise<SpeechSettings> {
    const raw = await this.storage.getSettings(SG_SPEECH);
    return normalizeSpeechSettings(raw);
  }

  /**
   * 供设置页使用：合并引擎私有配置并保存。
   *
   * - 只接受白名单顶层字段；
   * - engineConfigs 按引擎深合并，SPEECH_SECRET_KEEP 表示保留旧密钥；
   * - 保存后直接返回最新 catalog，前端一次请求完成刷新。
   */
  async updateSettings(patch: Partial<SpeechSettings>): Promise<SpeechCatalog> {
    const current = await this.getSettings();
    const next: SpeechSettings = { ...current };

    for (const key of SETTINGS_KEYS) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        (next as unknown as Record<string, unknown>)[key] = patch[key];
      }
    }

    const incomingConfigs =
      patch.engineConfigs &&
      typeof patch.engineConfigs === 'object' &&
      !Array.isArray(patch.engineConfigs)
        ? patch.engineConfigs
        : {};
    const mergedConfigs: Record<string, Record<string, unknown>> = {
      ...current.engineConfigs,
    };
    for (const [engineId, values] of Object.entries(incomingConfigs)) {
      if (!values || typeof values !== 'object' || Array.isArray(values)) continue;
      const base = { ...(mergedConfigs[engineId] ?? {}) };
      for (const [key, value] of Object.entries(
        values as Record<string, unknown>,
      )) {
        if (value === SPEECH_SECRET_KEEP) continue;
        base[key] = value;
      }
      mergedConfigs[engineId] = base;
    }
    next.engineConfigs = mergedConfigs;

    const normalized = normalizeSpeechSettings(
      next as unknown as Record<string, unknown>,
    );
    await this.storage.updateSettings(SG_SPEECH, normalized);
    return this.getCatalog();
  }

  async getCatalog(): Promise<SpeechCatalog> {
    const settings = await this.getSettings();
    const providers = this.listProviders();
    const asrEngines = this.buildEngineOptions('asr', settings);
    const ttsEngines = this.buildEngineOptions('tts', settings);

    const selectedAsr = asrEngines.find((e) => e.id === settings.asrEngineId);
    const selectedTts = ttsEngines.find((e) => e.id === settings.ttsEngineId);

    const engineDuration = selectedAsr?.capabilities.asr?.maxAudioSeconds;
    const maxDurationSeconds = Math.min(
      settings.asrMaxDurationSeconds,
      SPEECH_LIMITS.maxDurationSeconds,
      engineDuration ?? SPEECH_LIMITS.maxDurationSeconds,
    );

    const ttsReady =
      settings.ttsEnabled &&
      (settings.ttsEngineId === 'browser' || selectedTts?.available === true);

    return {
      settings: this.redactSettings(settings),
      providers,
      asr: {
        ready: settings.asrEnabled && selectedAsr?.available === true,
        engines: asrEngines,
      },
      tts: {
        ready: ttsReady,
        engines: ttsEngines,
      },
      limits: {
        maxUploadBytes: SPEECH_LIMITS.maxUploadBytes,
        maxDurationSeconds,
        maxSynthesisChars: SPEECH_LIMITS.maxSynthesisChars,
      },
    };
  }

  async transcribe(
    file: TranscribeInput,
    overrides: TranscribeOverrides = {},
  ): Promise<TranscriptionResult> {
    const settings = await this.getSettings();
    if (!settings.asrEnabled) {
      throw new HttpException(
        { error: '语音输入未启用', code: SPEECH_ERROR_CODES.asrDisabled },
        403,
      );
    }

    if (!file?.buffer?.length) {
      throw new BadRequestException({
        error: '未收到音频数据',
        code: SPEECH_ERROR_CODES.invalidAudio,
      });
    }
    if (file.size > SPEECH_LIMITS.maxUploadBytes) {
      throw new BadRequestException({
        error: `音频文件过大（上限 ${Math.round(SPEECH_LIMITS.maxUploadBytes / 1024 / 1024)}MB）`,
        code: SPEECH_ERROR_CODES.invalidAudio,
      });
    }

    const resolved = this.resolveAsrEngine(settings, overrides.engineId);
    const maxDuration = Math.min(
      settings.asrMaxDurationSeconds,
      SPEECH_LIMITS.maxDurationSeconds,
      resolved.capability.maxAudioSeconds ?? SPEECH_LIMITS.maxDurationSeconds,
    );
    try {
      validateWav(file.buffer, { maxDurationSeconds: maxDuration });
    } catch (error) {
      if (error instanceof SpeechAudioFormatError) {
        throw new BadRequestException({
          error: error.message,
          code: SPEECH_ERROR_CODES.invalidAudio,
        });
      }
      throw error;
    }

    const language = resolved.capability.supportsLanguageHint
      ? (overrides.language || settings.asrLanguage || 'auto').trim() || 'auto'
      : undefined;

    const startedAt = Date.now();
    try {
      const result = await resolved.engine.transcribe!({
        audio: file.buffer,
        mimeType: file.mimetype || 'audio/wav',
        language,
        runtime: resolved.runtime,
      });
      return {
        text: result.text,
        engineId: resolved.engine.id,
        model: result.model,
        durationMs: result.durationMs,
        elapsedMs: Date.now() - startedAt,
      };
    } catch (error) {
      this.rethrowEngineError(error, 'transcribe');
    }
  }

  async synthesize(input: SynthesizeInput): Promise<SynthesisResult> {
    const settings = await this.getSettings();
    if (!settings.ttsEnabled) {
      throw new HttpException(
        { error: '朗读功能未启用', code: SPEECH_ERROR_CODES.ttsDisabled },
        403,
      );
    }

    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (!text) {
      throw new BadRequestException({
        error: '合成文本为空',
        code: SPEECH_ERROR_CODES.textRejected,
      });
    }

    const engineId = input.engineId || settings.ttsEngineId || '';
    if (engineId === 'browser') {
      throw new HttpException(
        {
          error: '浏览器朗读由前端完成，后端不支持该引擎。',
          code: SPEECH_ERROR_CODES.unsupportedCapability,
        },
        400,
      );
    }

    const resolved = this.resolveTtsEngine(settings, engineId);
    const maxChars = Math.min(
      SPEECH_LIMITS.maxSynthesisChars,
      resolved.capability.maxCharacters ?? SPEECH_LIMITS.maxSynthesisChars,
    );
    if (text.length > maxChars) {
      throw new BadRequestException({
        error: `单次合成文本不能超过 ${maxChars} 个字符`,
        code: SPEECH_ERROR_CODES.textRejected,
      });
    }

    let voice =
      (input.voice ||
        settings.ttsVoice ||
        this.defaultVoice(resolved.engine, 'tts', resolved.config)).trim();
    // 引擎声明了固定音色列表时，忽略上一个引擎残留的音色（如 alloy → DeepSeek）
    const capabilityVoices =
      resolved.capability.voices?.map((item) => item.id) ?? [];
    if (
      capabilityVoices.length > 0 &&
      (!voice || !capabilityVoices.includes(voice))
    ) {
      voice =
        this.defaultVoice(resolved.engine, 'tts', resolved.config) ||
        capabilityVoices[0];
    }
    if (!voice) {
      throw new HttpException(
        {
          error: '未配置朗读音色，请在「设置 → 语音」中选择。',
          code: SPEECH_ERROR_CODES.engineNotConfigured,
        },
        400,
      );
    }
    const speed = resolved.capability.supportsSpeed
      ? typeof input.speed === 'number' && Number.isFinite(input.speed)
        ? Math.min(2, Math.max(0.5, input.speed))
        : settings.ttsSpeed
      : undefined;

    try {
      const result = await resolved.engine.synthesize!({
        text,
        voice,
        speed,
        runtime: resolved.runtime,
      });
      return {
        audio: result.audio,
        contentType: result.contentType,
        engineId: resolved.engine.id,
        model: result.model,
      };
    } catch (error) {
      this.rethrowEngineError(error, 'synthesize');
    }
  }

  // ============ 引擎解析 ============

  private resolveAsrEngine(
    settings: SpeechSettings,
    engineIdOverride?: string,
  ): ResolvedAsrEngine {
    return this.resolveEngine('asr', settings, engineIdOverride) as ResolvedAsrEngine;
  }

  private resolveTtsEngine(
    settings: SpeechSettings,
    engineIdOverride?: string,
  ): ResolvedTtsEngine {
    return this.resolveEngine('tts', settings, engineIdOverride) as ResolvedTtsEngine;
  }

  private resolveEngine(
    kind: CapabilityKind,
    settings: SpeechSettings,
    engineIdOverride?: string,
  ): ResolvedAsrEngine | ResolvedTtsEngine {
    const engineId =
      engineIdOverride ||
      (kind === 'asr' ? settings.asrEngineId : settings.ttsEngineId);
    const engine = this.engineRegistry.getActive(engineId);
    if (!engine) {
      throw new HttpException(
        {
          error:
            kind === 'asr'
              ? '语音输入引擎未启用或不存在，请在「设置 → 语音」中选择。'
              : '朗读引擎未启用或不存在，请在「设置 → 语音」中选择。',
          code: SPEECH_ERROR_CODES.engineNotConfigured,
        },
        400,
      );
    }

    const capability =
      kind === 'asr' ? engine.capabilities.asr : engine.capabilities.tts;
    if (!capability || !(kind === 'asr' ? engine.transcribe : engine.synthesize)) {
      throw new HttpException(
        {
          error: `引擎「${engine.name}」不支持${kind === 'asr' ? '语音识别' : '语音合成'}`,
          code: SPEECH_ERROR_CODES.unsupportedCapability,
        },
        400,
      );
    }

    const config = this.mergeConfig(engine, settings);
    const missing = this.missingFields(engine, kind, config);
    if (missing.length > 0) {
      const labels = missing
        .map((key) => engine.configFields.find((f) => f.key === key)?.label || key)
        .join('、');
      throw new HttpException(
        {
          error: `引擎「${engine.name}」配置不完整：${labels}`,
          code: SPEECH_ERROR_CODES.engineUnavailable,
        },
        400,
      );
    }

    return {
      engine,
      capability,
      config,
      runtime: {
        config,
        providers: this.resolveProviderConfigs(engine, kind, config),
      },
    } as unknown as ResolvedAsrEngine | ResolvedTtsEngine;
  }

  private mergeConfig(
    engine: SpeechEngine,
    settings: SpeechSettings,
  ): Record<string, unknown> {
    const merged: Record<string, unknown> = {};
    for (const field of engine.configFields ?? []) {
      if (field.default !== undefined) merged[field.key] = field.default;
    }
    Object.assign(merged, settings.engineConfigs[engine.id] ?? {});
    return merged;
  }

  /** 条件是否成立（showWhen / requiredWhen 共用） */
  private matchesCondition(
    condition: SpeechFieldCondition,
    config: Record<string, unknown>,
  ): boolean {
    const value = config[condition.key];
    if (condition.equals === undefined) {
      return (
        value !== undefined &&
        value !== null &&
        String(value).trim() !== ''
      );
    }
    return condition.equals.some(
      (expected) => String(expected) === String(value),
    );
  }

  /** 字段在当前能力下是否可见（appliesTo + showWhen） */
  private isFieldVisible(
    field: SpeechEngineConfigField,
    kind: CapabilityKind,
    config: Record<string, unknown>,
  ): boolean {
    if (field.appliesTo && !field.appliesTo.includes(kind)) return false;
    if (!field.showWhen) return true;
    return this.matchesCondition(field.showWhen, config);
  }

  /** 字段值是否满足必填要求（provider 字段要求供应商真实可用） */
  private isFieldSatisfied(
    field: SpeechEngineConfigField,
    config: Record<string, unknown>,
  ): boolean {
    const value = config[field.key];
    if (field.type === 'provider') {
      const providerId = typeof value === 'string' ? value.trim() : '';
      if (!providerId) return false;
      return this.isProviderUsable(
        this.providerStore.getProvider(providerId),
        field,
      );
    }
    if (typeof value === 'string') return value.trim().length > 0;
    return value !== undefined && value !== null;
  }

  private missingFields(
    engine: SpeechEngine,
    kind: CapabilityKind,
    config: Record<string, unknown>,
  ): string[] {
    const capability =
      kind === 'asr' ? engine.capabilities.asr : engine.capabilities.tts;
    const required = new Set(capability?.requiredConfig ?? []);
    const missing: string[] = [];

    for (const field of engine.configFields ?? []) {
      if (!this.isFieldVisible(field, kind, config)) continue;
      const isRequired =
        required.has(field.key) ||
        field.required === true ||
        (!!field.requiredWhen &&
          this.matchesCondition(field.requiredWhen, config));
      if (isRequired && !this.isFieldSatisfied(field, config)) {
        missing.push(field.key);
      }
    }
    return [...new Set(missing)];
  }

  private resolveProviderConfigs(
    engine: SpeechEngine,
    kind: CapabilityKind,
    config: Record<string, unknown>,
  ): Record<string, ResolvedSpeechProvider> {
    const result: Record<string, ResolvedSpeechProvider> = {};
    for (const field of engine.configFields ?? []) {
      if (field.type !== 'provider') continue;
      // 手动 Key 模式下 provider 字段被 showWhen 隐藏，不能因历史残留值阻断
      if (!this.isFieldVisible(field, kind, config)) continue;
      const providerId =
        typeof config[field.key] === 'string'
          ? (config[field.key] as string).trim()
          : '';
      if (!providerId) continue;
      const provider = this.providerStore.getProvider(providerId);
      // 必填 provider 不可用已由 missingFields 报错；这里跳过而不是二次抛错，
      // 让「另一个可见凭据可用」的场景不会被隐藏/非必填 provider 拖垮。
      if (!this.isProviderUsable(provider, field)) continue;
      result[field.key] = {
        id: provider.id,
        name: provider.name || provider.id,
        type: provider.type,
        protocol: provider.protocol,
        apiUrl: provider.apiUrl.trim(),
        apiKey: provider.apiKey.trim(),
        headers: provider.headers,
      };
    }
    return result;
  }

  private isProviderUsable(
    provider: ProviderFileConfig | undefined,
    field?: {
      providerTypes?: string[];
      providerProtocols?: string[];
      excludeProviderTypes?: string[];
    },
  ): provider is ProviderFileConfig {
    if (
      !provider ||
      provider.enabled === false ||
      !provider.apiUrl?.trim() ||
      !provider.apiKey?.trim()
    ) {
      return false;
    }
    if (field?.excludeProviderTypes?.includes(provider.type)) return false;
    if (field?.providerTypes && field.providerTypes.length > 0) {
      return field.providerTypes.includes(provider.type);
    }
    if (field?.providerProtocols && field.providerProtocols.length > 0) {
      return field.providerProtocols.includes(provider.protocol);
    }
    return true;
  }

  private defaultVoice(
    engine: SpeechEngine,
    kind: CapabilityKind,
    config: Record<string, unknown>,
  ): string {
    const voices = engine.capabilities.tts?.voices ?? [];
    if (voices.length > 0) return voices[0].id;
    for (const field of engine.configFields ?? []) {
      if (field.type !== 'provider') continue;
      if (!this.isFieldVisible(field, kind, config)) continue;
      const providerId =
        typeof config[field.key] === 'string'
          ? (config[field.key] as string).trim()
          : '';
      const provider = providerId
        ? this.providerStore.getProvider(providerId)
        : undefined;
      if (provider) {
        const preset = presetFor(provider.type);
        if (preset.ttsVoices.length > 0) return preset.ttsVoices[0];
      }
    }
    return '';
  }

  // ============ catalog ============

  /**
   * 语音接口基地址：openai / openai-response 直接复用 apiUrl；
   * 其它协议只取 origin，避免把 Anthropic/Gemini 的路径带到 /v1/audio/*。
   */
  private providerBaseUrl(provider: ProviderFileConfig): string {
    const apiUrl = provider.apiUrl.trim();
    if (!apiUrl) return '';
    if (
      provider.protocol === 'openai' ||
      provider.protocol === 'openai-response'
    ) {
      return apiUrl;
    }
    try {
      return new URL(apiUrl).origin;
    } catch {
      return apiUrl;
    }
  }

  private listProviders(): SpeechProviderOption[] {
    // 宿主只提供「已启用且凭据完整」的供应商；协议/类型由插件字段声明
    // （providerProtocols / providerTypes / excludeProviderTypes）自行筛选。
    return this.providerStore
      .listEnabledProviders()
      .filter(
        (provider) =>
          typeof provider.apiUrl === 'string' &&
          provider.apiUrl.trim().length > 0 &&
          typeof provider.apiKey === 'string' &&
          provider.apiKey.trim().length > 0,
      )
      .map((provider) => ({
        id: provider.id,
        name: provider.name || provider.id,
        type: provider.type,
        protocol: provider.protocol,
        hasKey: true,
        baseUrl: this.providerBaseUrl(provider),
        ...presetFor(provider.type),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  private buildEngineOptions(
    kind: CapabilityKind,
    settings: SpeechSettings,
  ): SpeechEngineOption[] {
    return this.engineRegistry
      .listActive()
      .filter((entry) =>
        kind === 'asr'
          ? !!entry.engine.capabilities.asr
          : !!entry.engine.capabilities.tts,
      )
      .map((entry) => {
        const engine = entry.engine;
        const config = this.mergeConfig(engine, settings);
        const missingFields = this.missingFields(engine, kind, config);
        return {
          id: engine.id,
          name: engine.name,
          description: engine.description,
          source: entry.source,
          pluginId: entry.pluginId,
          capabilities: engine.capabilities,
          configFields: engine.configFields,
          config: this.redactConfig(engine, config),
          available: missingFields.length === 0,
          missingFields,
          defaultVoice: this.defaultVoice(engine, kind, config) || undefined,
        };
      });
  }

  private redactConfig(
    engine: SpeechEngine,
    config: Record<string, unknown>,
  ): Record<string, unknown> {
    const result = { ...config };
    for (const field of engine.configFields ?? []) {
      if (field.type !== 'password') continue;
      const value = result[field.key];
      result[field.key] =
        typeof value === 'string' && value.trim()
          ? SPEECH_SECRET_KEEP
          : '';
    }
    return result;
  }

  /**
   * catalog 下发前脱敏：
   * - 已知引擎的 password 字段替换为哨兵；
   * - 未注册（插件已卸载/禁用）引擎的配置整体不下发，避免密钥泄露。
   */
  private redactSettings(settings: SpeechSettings): SpeechSettings {
    const configs: Record<string, Record<string, unknown>> = {};
    for (const entry of this.engineRegistry.listActive()) {
      const engine = entry.engine;
      const stored = settings.engineConfigs[engine.id];
      if (!stored) continue;
      configs[engine.id] = this.redactConfig(engine, stored);
    }
    return { ...settings, engineConfigs: configs };
  }

  // ============ 错误 ============

  private rethrowEngineError(
    error: unknown,
    operation: 'transcribe' | 'synthesize',
  ): never {
    // 外部插件无法 import 宿主类，按 { code, httpStatus } 鸭子类型识别
    const candidate = error as {
      code?: unknown;
      httpStatus?: unknown;
      message?: unknown;
    };
    const hasEngineShape =
      error instanceof SpeechEngineError ||
      (typeof candidate?.code === 'string' &&
        typeof candidate?.httpStatus === 'number');
    if (hasEngineShape) {
      const status =
        Number.isInteger(candidate.httpStatus) &&
        Number(candidate.httpStatus) >= 400 &&
        Number(candidate.httpStatus) <= 599
          ? Number(candidate.httpStatus)
          : 502;
      const message =
        typeof candidate.message === 'string' && candidate.message.trim()
          ? candidate.message
          : operation === 'transcribe'
            ? '语音识别失败'
            : '语音合成失败';
      throw new HttpException(
        { error: message, code: String(candidate.code) },
        status,
      );
    }
    this.logger.error(
      `[speech] ${operation} failed: ${(error as Error)?.message ?? error}`,
    );
    throw new HttpException(
      {
        error:
          operation === 'transcribe' ? '语音识别失败' : '语音合成失败',
        code:
          operation === 'transcribe'
            ? SPEECH_ERROR_CODES.transcriptionFailed
            : SPEECH_ERROR_CODES.synthesisFailed,
      },
      502,
    );
  }
}
