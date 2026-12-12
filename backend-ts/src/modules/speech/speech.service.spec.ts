import {
  SpeechAudioFormatError,
  parseWav,
  validateWav,
} from './audio-format.util';
import { normalizeSpeechSettings } from './speech-presets';
import { joinSpeechUrl, mapUpstreamFailure } from './speech.util';
import { SPEECH_ERROR_CODES } from './speech-error-codes';
import {
  SPEECH_SECRET_KEEP,
  type SpeechSettings,
} from './speech.types';
import { SpeechService } from './speech.service';
import { SpeechEngineRegistry } from './speech-engine.registry';
import type { SpeechEngine } from './speech-engine.types';

function makeWav(options?: {
  sampleRate?: number;
  channels?: number;
  bitsPerSample?: number;
  seconds?: number;
}): Buffer {
  const sampleRate = options?.sampleRate ?? 16000;
  const channels = options?.channels ?? 1;
  const bitsPerSample = options?.bitsPerSample ?? 16;
  const seconds = options?.seconds ?? 1;
  const bytesPerSample = bitsPerSample / 8;
  const dataSize = sampleRate * channels * bytesPerSample * seconds;
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * channels * bytesPerSample, 28);
  buffer.writeUInt16LE(channels * bytesPerSample, 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

const openaiProvider = {
  id: 'openai',
  name: 'OpenAI',
  type: 'openai',
  protocol: 'openai',
  apiUrl: 'https://api.openai.com/v1',
  apiKey: 'sk-test',
  enabled: true,
};

const deepseekProvider = {
  id: 'deepseek',
  name: 'DeepSeek',
  type: 'deepseek',
  protocol: 'openai',
  apiUrl: 'https://api.deepseek.com/v1/',
  apiKey: 'sk-deepseek',
  enabled: true,
};

const brokenProvider = {
  ...deepseekProvider,
  id: 'deepseek-broken',
  apiKey: '',
};

const responsesProvider = {
  id: 'responses',
  name: 'Responses',
  type: 'openai-response',
  protocol: 'openai-response',
  apiUrl: 'https://api.openai.com/v1',
  apiKey: 'sk-responses',
  enabled: true,
};

const allProviders = [
  openaiProvider,
  deepseekProvider,
  brokenProvider,
  responsesProvider,
];

function createProviderStore() {
  return {
    listEnabledProviders: () =>
      allProviders.filter((provider) => provider.apiKey),
    getProvider: (id: string) => allProviders.find((p) => p.id === id),
  };
}

function createStorage(initial: Record<string, unknown> = {}) {
  let data: Record<string, unknown> = { ...initial };
  return {
    getSettings: async () => ({ ...data }),
    updateSettings: async (_group: string, patch: Record<string, unknown>) => {
      data = { ...data, ...patch };
    },
    snapshot: () => data,
  };
}

/** 通用供应商 + 模型夹具引擎（不再依赖已删除的内置引擎） */
function createFixtureEngine(): SpeechEngine {
  return {
    id: 'fixture-engine',
    name: 'Fixture',
    capabilities: {
      asr: {
        languages: ['auto', 'zh'],
        supportsLanguageHint: true,
        requiredConfig: [],
      },
      tts: { voices: [], supportsSpeed: true, requiredConfig: [] },
    },
    configFields: [
      { key: 'providerId', type: 'provider', required: true },
      { key: 'asrModel', type: 'text', required: true, appliesTo: ['asr'] },
      { key: 'ttsModel', type: 'text', required: true, appliesTo: ['tts'] },
    ],
    transcribe: async (request) => ({
      text: '你好',
      model: String(request.runtime.config.asrModel || ''),
    }),
    synthesize: async (request) => ({
      audio: Buffer.from([1, 2, 3]),
      contentType: 'audio/mpeg',
      model: String(request.runtime.config.ttsModel || ''),
    }),
  };
}

/** 双凭据夹具引擎：credentialMode=provider|manual */
function createDualKeyEngine(): SpeechEngine {
  return {
    id: 'dual-engine',
    name: 'Dual',
    capabilities: {
      asr: {
        languages: ['auto'],
        supportsLanguageHint: false,
        maxAudioSeconds: 120,
        requiredConfig: [],
      },
      tts: { voices: [{ id: 'v1' }], supportsSpeed: false, requiredConfig: [] },
    },
    configFields: [
      {
        key: 'credentialMode',
        type: 'select',
        required: true,
        default: 'provider',
        appliesTo: ['asr', 'tts'],
        options: [
          { label: 'provider', value: 'provider' },
          { label: 'manual', value: 'manual' },
        ],
      },
      {
        key: 'providerId',
        type: 'provider',
        required: true,
        appliesTo: ['asr', 'tts'],
        providerTypes: ['deepseek'],
        showWhen: { key: 'credentialMode', equals: ['provider'] },
      },
      {
        key: 'apiKey',
        type: 'password',
        required: true,
        appliesTo: ['asr', 'tts'],
        showWhen: { key: 'credentialMode', equals: ['manual'] },
      },
      {
        key: 'baseUrl',
        type: 'text',
        default: 'https://api.deepseek.com',
        appliesTo: ['asr', 'tts'],
        showWhen: { key: 'credentialMode', equals: ['manual'] },
        requiredWhen: { key: 'credentialMode', equals: ['manual'] },
      },
    ],
    transcribe: async (request) => ({
      text: request.runtime.providers.providerId
        ? 'via-provider'
        : `via-manual:${String(request.runtime.config.apiKey || '')}`,
    }),
    synthesize: async () => ({
      audio: Buffer.from([4, 5]),
      contentType: 'audio/wav',
    }),
  };
}

function createRegistry(engines: SpeechEngine[] = [createFixtureEngine()]) {
  const registry = new SpeechEngineRegistry();
  registry.registerPluginEngines('test-plugin', engines, true);
  return registry;
}

function createService(
  settings: Record<string, unknown> = {},
  engines: SpeechEngine[] = [createFixtureEngine()],
) {
  const storage = createStorage(settings);
  const service = new SpeechService(
    storage as never,
    createProviderStore() as never,
    createRegistry(engines),
  );
  return { service, storage };
}

describe('audio-format.util', () => {
  it('接受常见采样率与立体声', () => {
    expect(parseWav(makeWav({ seconds: 2 })).durationSeconds).toBeCloseTo(2, 3);
    expect(() =>
      parseWav(makeWav({ sampleRate: 44100, channels: 2 })),
    ).not.toThrow();
    expect(() => parseWav(makeWav({ sampleRate: 8000 }))).not.toThrow();
  });

  it('拒绝非 WAV、错误位深与超长音频', () => {
    expect(() => parseWav(Buffer.from('not-a-wave-file-'.repeat(4)))).toThrow(
      SpeechAudioFormatError,
    );
    expect(() => parseWav(makeWav({ bitsPerSample: 8 }))).toThrow('16bit');
    expect(() =>
      validateWav(makeWav({ seconds: 2 }), { maxDurationSeconds: 1 }),
    ).toThrow('超出上限');
  });
});

describe('normalizeSpeechSettings', () => {
  it('缺省即默认关闭，朗读引擎为浏览器', () => {
    const settings = normalizeSpeechSettings({});
    expect(settings.asrEnabled).toBe(false);
    expect(settings.ttsEnabled).toBe(false);
    expect(settings.asrEngineId).toBeNull();
    expect(settings.ttsEngineId).toBe('browser');
    expect(settings.engineConfigs).toEqual({});
  });

  it('忽略旧版直选字段，只以 engineConfigs 为准', () => {
    const settings = normalizeSpeechSettings({
      asrEnabled: true,
      asrProviderId: 'stale-provider',
      asrModel: 'legacy-asr-model',
      ttsEnabled: true,
      ttsEngine: 'provider',
      ttsProviderId: 'stale-provider',
      ttsModel: 'legacy-tts-model',
      engineConfigs: {
        'openai-compatible': { providerId: 'current-provider' },
        'deepseek-speech': { credentialMode: 'manual' },
      },
    });
    expect(settings.asrEngineId).toBeNull();
    expect(settings.ttsEngineId).toBe('browser');
    expect(settings.engineConfigs['openai-compatible']).toEqual({
      providerId: 'current-provider',
    });
    expect(settings.engineConfigs['deepseek-speech']).toEqual({
      credentialMode: 'manual',
    });
  });

  it('已保存的引擎供应商不被旧版直选字段覆盖', () => {
    const settings = normalizeSpeechSettings({
      asrProviderId: 'stale-provider',
      ttsProviderId: 'stale-provider',
      asrEngineId: 'deepseek-speech',
      ttsEngineId: 'openai-compatible',
      engineConfigs: {
        'openai-compatible': {
          providerId: 'current-provider',
          asrModel: 'whisper-1',
          ttsModel: 'tts-1',
        },
        'deepseek-speech': { providerId: 'deepseek' },
      },
    });
    expect(settings.engineConfigs['openai-compatible']).toEqual({
      providerId: 'current-provider',
      asrModel: 'whisper-1',
      ttsModel: 'tts-1',
    });
    expect(settings.engineConfigs['deepseek-speech']).toEqual({
      providerId: 'deepseek',
    });
  });

  it('夹取语速与录音时长，保留其他引擎配置', () => {
    const settings = normalizeSpeechSettings({
      ttsSpeed: 9,
      asrMaxDurationSeconds: 999,
      engineConfigs: { 'deepseek-speech': { providerId: 'deepseek' } },
    });
    expect(settings.ttsSpeed).toBe(2);
    expect(settings.asrMaxDurationSeconds).toBe(120);
    expect(settings.engineConfigs['deepseek-speech']).toEqual({
      providerId: 'deepseek',
    });
  });
});

describe('SpeechEngineRegistry', () => {
  it('插件引擎随启停切换，重复 id 拒绝', () => {
    const registry = createRegistry([]);
    registry.registerPluginEngines(
      'demo',
      [createDualKeyEngine()],
      false,
    );
    expect(registry.getActive('dual-engine')).toBeUndefined();
    registry.setPluginEnginesActive('demo', true);
    expect(registry.getActive('dual-engine')?.name).toBe('Dual');
    expect(registry.listByPlugin('demo').map((entry) => entry.engine.id)).toEqual([
      'dual-engine',
    ]);
    expect(registry.listByPlugin('other')).toEqual([]);
    registry.removePluginEngines('demo');
    expect(registry.getActive('dual-engine')).toBeUndefined();

    expect(() =>
      registry.registerPluginEngines('demo2', [createDualKeyEngine()], true),
    ).not.toThrow();
    expect(() =>
      registry.registerPluginEngines('demo3', [createDualKeyEngine()], true),
    ).toThrow('already registered');
  });

  it('声明能力但未实现方法、或 showWhen 引用不存在字段时拒绝', () => {
    const registry = new SpeechEngineRegistry();
    expect(() =>
      registry.registerBuiltin({
        id: 'broken',
        name: 'Broken',
        capabilities: { tts: { voices: [], supportsSpeed: false } },
        configFields: [],
      } as never),
    ).toThrow('does not implement synthesize');

    expect(() =>
      registry.registerBuiltin({
        id: 'bad-condition',
        name: 'Bad',
        capabilities: {
          tts: { voices: [], supportsSpeed: false },
        },
        configFields: [
          {
            key: 'mode',
            type: 'select',
            showWhen: { key: 'missing' },
          },
        ],
        synthesize: async () => ({
          audio: Buffer.from([1]),
          contentType: 'audio/wav',
        }),
      } as never),
    ).toThrow('references unknown field');
  });
});

describe('speech.util', () => {
  it('拼接 URL 兼容末尾斜杠', () => {
    expect(joinSpeechUrl('https://api.openai.com/v1/', '/audio/speech')).toBe(
      'https://api.openai.com/v1/audio/speech',
    );
  });

  it('映射 503 为服务繁忙、401 为鉴权失败', () => {
    expect(mapUpstreamFailure(503, 'synthesize')).toMatchObject({
      httpStatus: 503,
      code: SPEECH_ERROR_CODES.serviceUnavailable,
    });
    expect(mapUpstreamFailure(401, 'transcribe')).toMatchObject({
      httpStatus: 502,
      code: SPEECH_ERROR_CODES.providerUnauthorized,
    });
  });
});

describe('SpeechService catalog / 双凭据', () => {
  it('供应商地址提示：OpenAI 协议用 apiUrl，其它协议只取 origin', async () => {
    const anthropicProvider = {
      ...openaiProvider,
      id: 'relay-anthropic',
      name: 'Relay',
      type: 'custom',
      protocol: 'anthropic',
      apiUrl: 'https://relay.example.com/api/anthropic/v1',
    };
    const service = new SpeechService(
      createStorage({}) as never,
      {
        listEnabledProviders: () => [openaiProvider, anthropicProvider],
        getProvider: (id: string) =>
          [openaiProvider, anthropicProvider].find((p) => p.id === id),
      } as never,
      createRegistry(),
    );
    const catalog = await service.getCatalog();
    const byId = new Map(catalog.providers.map((p) => [p.id, p]));
    expect(byId.get('openai')?.baseUrl).toBe('https://api.openai.com/v1');
    expect(byId.get('relay-anthropic')?.baseUrl).toBe(
      'https://relay.example.com',
    );
  });

  it('空设置默认关闭，插件引擎可用但未选择', async () => {
    const { service } = createService({}, [createFixtureEngine(), createDualKeyEngine()]);
    const catalog = await service.getCatalog();
    expect(catalog.settings.asrEnabled).toBe(false);
    expect(catalog.settings.ttsEnabled).toBe(false);
    expect(catalog.asr.ready).toBe(false);
    expect(catalog.tts.ready).toBe(false);
    expect(catalog.asr.engines.map((e) => e.id)).toEqual(
      expect.arrayContaining(['fixture-engine', 'dual-engine']),
    );
  });

  it('provider 模式要求供应商；manual 模式要求 API Key', async () => {
    const { service } = createService(
      {
        asrEnabled: true,
        asrEngineId: 'dual-engine',
        engineConfigs: { 'dual-engine': { credentialMode: 'provider' } },
      },
      [createDualKeyEngine()],
    );
    let catalog = await service.getCatalog();
    expect(catalog.asr.ready).toBe(false);
    expect(
      catalog.asr.engines.find((e) => e.id === 'dual-engine')?.missingFields,
    ).toEqual(['providerId']);

    const { service: manualService } = createService(
      {
        asrEnabled: true,
        asrEngineId: 'dual-engine',
        engineConfigs: {
          'dual-engine': {
            credentialMode: 'manual',
            apiKey: 'sk-manual',
            providerId: 'deepseek',
          },
        },
      },
      [createDualKeyEngine()],
    );
    catalog = await manualService.getCatalog();
    expect(catalog.asr.ready).toBe(true);
    const engine = catalog.asr.engines.find((e) => e.id === 'dual-engine');
    expect(engine?.missingFields).toEqual([]);
    expect(engine?.config.apiKey).toBe(SPEECH_SECRET_KEEP);
    expect(JSON.stringify(catalog)).not.toContain('sk-manual');

    const result = await manualService.transcribe({
      buffer: makeWav(),
      size: makeWav().length,
    });
    expect(result.text).toBe('via-manual:sk-manual');
  });

  it('requiredWhen 成立时字段变为必填，条件不成立时不校验', async () => {
    const engine = createDualKeyEngine();
    const { service: providerService } = createService(
      {
        asrEnabled: true,
        asrEngineId: 'dual-engine',
        engineConfigs: {
          'dual-engine': { credentialMode: 'provider', providerId: 'deepseek' },
        },
      },
      [engine],
    );
    let catalog = await providerService.getCatalog();
    expect(
      catalog.asr.engines.find((e) => e.id === 'dual-engine')?.missingFields,
    ).toEqual([]);

    const { service: manualService } = createService(
      {
        asrEnabled: true,
        asrEngineId: 'dual-engine',
        engineConfigs: {
          'dual-engine': {
            credentialMode: 'manual',
            apiKey: 'sk-manual',
            baseUrl: '',
          },
        },
      },
      [engine],
    );
    catalog = await manualService.getCatalog();
    expect(
      catalog.asr.engines.find((e) => e.id === 'dual-engine')?.missingFields,
    ).toEqual(['baseUrl']);
  });

  it('manual 模式缺少 apiKey 时只报 apiKey；隐藏 provider 不参与校验', async () => {
    const engine = createDualKeyEngine();
    engine.capabilities.asr!.requiredConfig = ['providerId', 'apiKey'];
    const { service } = createService(
      {
        asrEnabled: true,
        asrEngineId: 'dual-engine',
        engineConfigs: {
          'dual-engine': {
            credentialMode: 'manual',
            providerId: 'deepseek-broken',
          },
        },
      },
      [engine],
    );
    const catalog = await service.getCatalog();
    const option = catalog.asr.engines.find((e) => e.id === 'dual-engine');
    expect(option?.available).toBe(false);
    expect(option?.missingFields).toEqual(['apiKey']);
  });

  it('插件可用 providerProtocols 声明所需协议', async () => {
    const engine = createFixtureEngine();
    engine.configFields[0] = {
      key: 'providerId',
      type: 'provider',
      required: true,
      providerProtocols: ['openai-response'],
    };

    const { service } = createService(
      {
        asrEnabled: true,
        asrEngineId: 'fixture-engine',
        engineConfigs: {
          'fixture-engine': { providerId: 'responses', asrModel: 'whisper-1' },
        },
      },
      [engine],
    );
    const catalog = await service.getCatalog();
    expect(catalog.asr.ready).toBe(true);

    const { service: rejected } = createService(
      {
        asrEnabled: true,
        asrEngineId: 'fixture-engine',
        engineConfigs: {
          'fixture-engine': { providerId: 'openai', asrModel: 'whisper-1' },
        },
      },
      [engine],
    );
    const rejectedCatalog = await rejected.getCatalog();
    expect(rejectedCatalog.asr.ready).toBe(false);
    expect(
      rejectedCatalog.asr.engines.find((e) => e.id === 'fixture-engine')
        ?.missingFields,
    ).toEqual(['providerId']);
  });

  it('浏览器朗读启用即 ready，不依赖后端引擎', async () => {
    const { service } = createService({
      ttsEnabled: true,
      ttsEngineId: 'browser',
    }, []);
    const catalog = await service.getCatalog();
    expect(catalog.tts.ready).toBe(true);
  });

  it('updateSettings 用哨兵保留旧密钥', async () => {
    const { service, storage } = createService(
      {
        ttsEnabled: true,
        ttsEngineId: 'dual-engine',
        engineConfigs: {
          'dual-engine': { credentialMode: 'manual', apiKey: 'sk-old' },
        },
      },
      [createDualKeyEngine()],
    );
    await service.updateSettings({
      engineConfigs: { 'dual-engine': { apiKey: SPEECH_SECRET_KEEP } },
    });
    const saved = storage.snapshot() as unknown as SpeechSettings;
    expect(saved.engineConfigs['dual-engine'].apiKey).toBe('sk-old');
  });
});

describe('SpeechService 请求编排', () => {
  it('transcribe 走当前 ASR 引擎', async () => {
    const { service } = createService({
      asrEnabled: true,
      asrEngineId: 'fixture-engine',
      engineConfigs: {
        'fixture-engine': { providerId: 'openai', asrModel: 'whisper-1' },
      },
    });
    const wav = makeWav();
    const result = await service.transcribe({ buffer: wav, size: wav.length });
    expect(result).toMatchObject({
      text: '你好',
      engineId: 'fixture-engine',
      model: 'whisper-1',
    });
  });

  it('功能未启用时拒绝（403）', async () => {
    const { service } = createService({ asrEnabled: false });
    const wav = makeWav();
    await expect(
      service.transcribe({ buffer: wav, size: wav.length }),
    ).rejects.toMatchObject({
      status: 403,
      response: { code: SPEECH_ERROR_CODES.asrDisabled },
    });
  });

  it('浏览器引擎不能走后端合成', async () => {
    const { service } = createService({
      ttsEnabled: true,
      ttsEngineId: 'browser',
    });
    await expect(
      service.synthesize({ text: '你好', engineId: 'browser' }),
    ).rejects.toMatchObject({
      status: 400,
      response: { code: SPEECH_ERROR_CODES.unsupportedCapability },
    });
  });

  it('外部插件错误按 code/httpStatus 鸭子类型映射', async () => {
    const engine = createFixtureEngine();
    engine.transcribe = async () => {
      throw Object.assign(new Error('并发超限'), {
        code: SPEECH_ERROR_CODES.rateLimited,
        httpStatus: 429,
      });
    };
    const { service } = createService(
      {
        asrEnabled: true,
        asrEngineId: 'fixture-engine',
        engineConfigs: {
          'fixture-engine': { providerId: 'openai', asrModel: 'whisper-1' },
        },
      },
      [engine],
    );
    const wav = makeWav();
    await expect(
      service.transcribe({ buffer: wav, size: wav.length }),
    ).rejects.toMatchObject({
      status: 429,
      response: { code: SPEECH_ERROR_CODES.rateLimited },
    });
  });
});
