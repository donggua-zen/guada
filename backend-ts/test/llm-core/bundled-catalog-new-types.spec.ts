import { BundledCatalogService } from '../../src/modules/llm-core/bundled-catalog.service';

describe('bundled 目录：新增供应商与关键型号', () => {
  const catalog = new BundledCatalogService();

  it('xAI / Meta 类型卡存在且走 Responses 协议', () => {
    expect(catalog.getType('xai')?.protocol).toBe('openai-response');
    expect(catalog.getType('meta')?.protocol).toBe('openai-response');
    expect(catalog.getCatalogModels('xai').map((m) => m.modelName)).toEqual([
      'grok-4.3',
      'grok-4.5',
      'grok-4.6',
      'grok-4.7',
    ]);
    expect(catalog.getCatalogModels('meta').map((m) => m.modelName)).toContain(
      'muse-wonder-1.0',
    );
  });

  it('Groq 空目录已补齐，Qwen reasoning 模型带 default 映射', () => {
    const models = catalog.getCatalogModels('groq');
    expect(models.map((m) => m.modelName)).toContain('openai/gpt-oss-120b');
    const qwen36 = models.find((m) => m.modelName === 'qwen/qwen3.6-27b');
    expect(qwen36?.thinkingEffortsMap).toEqual({
      none: 'none',
      high: 'default',
    });
  });

  it('OpenAI off:none 型号带完整 wire map；GLM-5.3 可发强度', () => {
    const gpt56 = catalog
      .getCatalogModels('openai')
      .find((m) => m.modelName === 'gpt-5.6');
    expect(gpt56?.thinkingEffortsMap).toMatchObject({
      none: 'none',
      max: 'max',
    });
    const glm53 = catalog
      .getCatalogModels('zhipu')
      .find((m) => m.modelName === 'GLM-5.3');
    expect(glm53?.compat?.supportsReasoningEffort).toBe(true);
  });

  it('gpt-6.3-astra 已进入 OpenAI 三个目录', () => {
    for (const type of ['openai', 'openai-response', 'xqapi']) {
      const model = catalog
        .getCatalogModels(type)
        .find((m) => m.modelName === 'gpt-6.3-astra');
      expect(model).toBeDefined();
      expect(model?.thinkingEfforts).toEqual([
        'low',
        'medium',
        'high',
        'xhigh',
        'max',
      ]);
      expect(model?.config?.contextWindow).toBe(1050000);
    }
  });

  it('Anthropic 5.5 菜单不可关，4.5 走 budget 形态', () => {
    const models = catalog.getCatalogModels('anthropic');
    const opus55 = models.find((m) => m.modelName === 'claude-opus-5-5');
    expect(opus55?.thinkingEfforts).not.toContain('none');
    expect(opus55?.compat?.supportsTemperature).toBe(false);
    const opus45 = models.find((m) => m.modelName === 'claude-opus-4-5');
    expect(opus45?.compat?.anthropicThinkingMode).toBe('enabled-budget');
  });

  it('Gemini 3.7+ 不再提供 minimal，Gemma 4 只有 minimal/high', () => {
    const models = catalog.getCatalogModels('google');
    expect(
      models.find((m) => m.modelName === 'gemini-3.8-flash')?.thinkingEfforts,
    ).toEqual(['low', 'medium', 'high']);
    expect(
      models.find((m) => m.modelName === 'gemma-4-31b-it')?.thinkingEfforts,
    ).toEqual(['minimal', 'high']);
  });

  it('Moonshot 目录包含 Kimi K3.2 Flash（1M / 五档思考 / 视频输入）', () => {
    const model = catalog
      .getCatalogModels('moonshot')
      .find((m) => m.modelName === 'kimi-k3.2-flash');
    expect(model).toBeDefined();
    expect(model?.supportsThinking).toBe(true);
    expect(model?.thinkingEfforts).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(model?.config?.contextWindow).toBe(1048576);
    expect(model?.config?.maxOutputTokens).toBe(131072);
    expect(model?.config?.inputCapabilities).toEqual([
      'text',
      'image',
      'video',
    ]);
    expect(model?.compat?.supportsReasoningEffort).toBe(true);
  });

  it('Moonshot 目录：K3 不支持 PDF 原生输入，K3-256K 也不支持视频', () => {
    const models = catalog.getCatalogModels('moonshot');
    const k3 = models.find((m) => m.modelName === 'kimi-k3');
    expect(k3?.config?.inputCapabilities).toEqual(['text', 'image', 'video']);
    const k3256 = models.find((m) => m.modelName === 'kimi-k3-256k');
    expect(k3256?.config?.inputCapabilities).toEqual(['text', 'image']);
    for (const model of models) {
      expect(model.config?.inputCapabilities ?? []).not.toContain('pdf');
    }
  });

  it('保守能力声明：未明确原生支持的类型不默认开启', () => {
    const capsOf = (type: string, modelName: string) =>
      catalog
        .getCatalogModels(type)
        .find((m) => m.modelName === modelName)?.config?.inputCapabilities ?? [];

    // 阿里云：Qwen3.8-Max 官方明确 PDF；Flash / 3.7 / Omni 不默认开启
    expect(capsOf('aliyun-bailian', 'qwen3.8-max')).toContain('pdf');
    expect(capsOf('aliyun-bailian', 'qwen3.8-flash')).not.toContain('pdf');
    expect(capsOf('aliyun-bailian', 'qwen3.7-plus')).not.toContain('pdf');
    expect(capsOf('aliyun-bailian', 'qwen3.8-omni-flash')).not.toContain('pdf');

    // MiniMax：当前 Anthropic 协议目录不默认声明视频/PDF
    for (const m of catalog.getCatalogModels('minimax')) {
      const caps = m.config?.inputCapabilities ?? [];
      expect(caps).not.toContain('video');
      expect(caps).not.toContain('pdf');
    }

    // 智谱：仅 GLM-5.3-Flash/FlashX 声明 PDF；V 系列只保留图片/视频
    expect(capsOf('zhipu', 'GLM-5.3-Flash')).toContain('pdf');
    expect(capsOf('zhipu', 'GLM-5.3-FlashX')).toContain('pdf');
    expect(capsOf('zhipu', 'GLM-5V-Turbo')).not.toContain('pdf');
    expect(capsOf('zhipu', 'GLM-4.6V')).not.toContain('pdf');

    // xqapi / 火山：没有明确的原生 PDF 声明，默认关闭
    for (const type of ['xqapi', 'volcengine']) {
      for (const m of catalog.getCatalogModels(type)) {
        expect(m.config?.inputCapabilities ?? []).not.toContain('pdf');
      }
    }
  });
});
