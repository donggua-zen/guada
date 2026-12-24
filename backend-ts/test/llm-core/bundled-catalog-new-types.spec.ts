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
      'pdf',
    ]);
    expect(model?.compat?.supportsReasoningEffort).toBe(true);
  });
});
