import { ConflictException } from '@nestjs/common';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ProviderFileStore } from '../../src/modules/llm-core/provider-file.store';
import { BundledCatalogService } from '../../src/modules/llm-core/bundled-catalog.service';
import { AdapterRegistry } from '../../src/modules/llm-core/adapter-registry.service';
import { ModelService } from '../../src/modules/models/model.service';

/**
 * 供应商显示名唯一：同类型可建多实例，但名字必须能区分。
 * 校验只在「创建」与「改名」时生效；未改名保存（地址/密钥等）不受影响。
 */
describe('ModelService 供应商名称唯一性', () => {
  let dir: string;
  let bundledDir: string;
  let store: ProviderFileStore;
  let service: ModelService;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-name-'));
    bundledDir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-name-bundled-'));
    process.env.PROVIDERS_DIR = dir;
    process.env.BUNDLED_PROVIDERS_DIR = bundledDir;

    fs.writeFileSync(
      path.join(bundledDir, 'deepseek.yaml'),
      [
        'type: deepseek',
        'name: DeepSeek',
        'protocol: openai',
        'defaultApiUrl: https://api.deepseek.com/v1',
        'models:',
        '  - modelName: deepseek-chat',
      ].join('\n'),
      'utf8',
    );

    const catalog = new BundledCatalogService();
    store = new ProviderFileStore(catalog);
    await store.initialize();
    service = new ModelService(store, new AdapterRegistry(), catalog);
  });

  afterEach(() => {
    delete process.env.PROVIDERS_DIR;
    delete process.env.BUNDLED_PROVIDERS_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(bundledDir, { recursive: true, force: true });
  });

  it('同名创建被拒绝（trim + 忽略大小写）', async () => {
    await service.addProvider('DeepSeek 生产', 'sk-1', 'https://a');

    await expect(
      service.addProvider(' deepseek 生产 ', 'sk-2', 'https://b'),
    ).rejects.toBeInstanceOf(ConflictException);
    // 拒绝时不能留下半个实例
    expect(store.listProviders()).toHaveLength(1);
  });

  it('未命名实例回退类型卡名，第二个同名实例同样被拒', async () => {
    await service.addProvider('', 'sk-1', '', 'deepseek');
    await expect(
      service.addProvider('', 'sk-2', '', 'deepseek'),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('不同名的同类型实例可共存，展示名用实例名而非类型卡名', async () => {
    const first = await service.addProvider(
      'DeepSeek 生产',
      'sk-1',
      'https://a',
      'deepseek',
    );
    const second = await service.addProvider(
      'DeepSeek 测试',
      'sk-2',
      'https://b',
      'deepseek',
    );

    expect(first.id).toBe('deepseek');
    expect(second.id).toBe('deepseek-2');

    const items = (await service.getModelsAndProviders(true)).items;
    expect(items.find((p: any) => p.id === 'deepseek')!.name).toBe('DeepSeek 生产');
    expect(items.find((p: any) => p.id === 'deepseek-2')!.name).toBe('DeepSeek 测试');
  });

  it('改名撞上其他实例被拒', async () => {
    await service.addProvider('DeepSeek 生产', 'sk-1', 'https://a', 'deepseek');
    await service.addProvider('DeepSeek 测试', 'sk-2', 'https://b', 'deepseek');

    await expect(
      service.updateProvider('deepseek-2', { name: 'DeepSeek 生产' }),
    ).rejects.toBeInstanceOf(ConflictException);
    // 原值保持不变
    expect(store.getProvider('deepseek-2')!.name).toBe('DeepSeek 测试');
  });

  it('未改名保存（改密钥/地址）不受唯一性校验影响', async () => {
    await service.addProvider('DeepSeek 生产', 'sk-1', 'https://a', 'deepseek');

    const updated = await service.updateProvider('deepseek', {
      name: 'DeepSeek 生产',
      apiKey: 'sk-new',
      apiUrl: 'https://new',
    });

    expect(updated.name).toBe('DeepSeek 生产');
    expect(store.getProvider('deepseek')!.apiKey).toBe('sk-new');
  });

  it('custom 类型随机 id 实例同样受名称唯一约束', async () => {
    await service.addProvider('我的网关', 'sk-1', 'https://a', 'custom');

    await expect(
      service.addProvider('我的网关', 'sk-2', 'https://b', 'custom'),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});
