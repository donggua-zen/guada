import { ConflictException } from '@nestjs/common';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ProviderFileStore } from '../../src/modules/llm-core/provider-file.store';
import { BundledCatalogService } from '../../src/modules/llm-core/bundled-catalog.service';
import { AdapterRegistry } from '../../src/modules/llm-core/adapter-registry.service';
import { ModelService } from '../../src/modules/models/model.service';

/**
 * 类型卡 multiInstance 声明：
 * - 缺省 true：同 type 可建多个实例（现状）
 * - false：只允许一个实例；已有实例时新增被拒，历史多实例仍可编辑/删除
 */
describe('ModelService 类型卡 multiInstance 声明', () => {
  let dir: string;
  let bundledDir: string;
  let catalog: BundledCatalogService;
  let store: ProviderFileStore;
  let service: ModelService;

  const writeBundledCard = (type: string, extra: string[] = []) => {
    fs.writeFileSync(
      path.join(bundledDir, `${type}.yaml`),
      [
        `type: ${type}`,
        `name: ${type}`,
        'protocol: openai',
        `defaultApiUrl: https://${type}.example/v1`,
        ...extra,
        'models:',
        '  - modelName: shared-model',
        '    modelType: text',
      ].join('\n'),
      'utf8',
    );
  };

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-multi-'));
    bundledDir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-multi-bundled-'));
    process.env.PROVIDERS_DIR = dir;
    process.env.BUNDLED_PROVIDERS_DIR = bundledDir;

    writeBundledCard('workbuddy', ['multiInstance: false']);
    writeBundledCard('ollama');

    catalog = new BundledCatalogService();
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

  it('类型卡解析 multiInstance：显式 false 保留，缺省不写入（消费侧按 true）', () => {
    expect(catalog.getType('workbuddy')!.multiInstance).toBe(false);
    expect(catalog.getType('ollama')!.multiInstance).toBeUndefined();
  });

  it('模板 DTO 下发布尔值（缺省 true）', () => {
    const templates = service.getProviderTemplates();
    expect(templates.find((t: any) => t.id === 'workbuddy')!.multiInstance).toBe(false);
    expect(templates.find((t: any) => t.id === 'ollama')!.multiInstance).toBe(true);
  });

  it('单实例类型：首个可创建，第二个被 409 拒绝', async () => {
    await service.addProvider('WorkBuddy', '', '', 'workbuddy');

    await expect(
      service.addProvider('WorkBuddy 2', '', '', 'workbuddy'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(store.listProviders()).toHaveLength(1);
  });

  it('缺省类型仍允许多实例', async () => {
    await service.addProvider('本地 Ollama', '', 'http://localhost:11434', 'ollama');
    await service.addProvider('远程 Ollama', '', 'http://gpu.example:11434', 'ollama');

    expect(store.listProviders().map((p) => p.id).sort()).toEqual([
      'ollama',
      'ollama-2',
    ]);
  });

  it('历史遗留的同类型多实例仍可编辑/删除；删到 0 后可重新添加', async () => {
    // 模拟功能上线前已经存在的两个实例
    fs.writeFileSync(
      path.join(dir, 'workbuddy.yaml'),
      [
        'id: workbuddy',
        'type: workbuddy',
        'name: WorkBuddy 旧实例 A',
        'enabled: true',
        'protocol: openai',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'workbuddy-2.yaml'),
      [
        'id: workbuddy-2',
        'type: workbuddy',
        'name: WorkBuddy 旧实例 B',
        'enabled: true',
        'protocol: openai',
      ].join('\n'),
      'utf8',
    );
    // 新实例（ProviderFileStore.initialize 只加载一次，需重建以读取刚写入的文件）
    store = new ProviderFileStore(catalog);
    await store.initialize();
    service = new ModelService(store, new AdapterRegistry(), catalog);

    // 历史多实例不因新声明被破坏：仍可编辑、删除
    await service.updateProvider('workbuddy-2', { apiKey: 'sk-new' });
    expect(store.getProvider('workbuddy-2')!.apiKey).toBe('sk-new');

    await service.deleteProvider('workbuddy');
    await service.deleteProvider('workbuddy-2');
    expect(store.listProviders()).toHaveLength(0);

    // 清空后单实例类型可以重新添加
    await service.addProvider('WorkBuddy 重装', '', '', 'workbuddy');
    expect(store.listProviders()).toHaveLength(1);
  });

  it('custom 类型不受 multiInstance 约束', async () => {
    await service.addProvider('网关 A', 'sk-1', 'https://a', 'custom');
    await service.addProvider('网关 B', 'sk-2', 'https://b', 'custom');

    expect(store.listProviders()).toHaveLength(2);
  });
});
