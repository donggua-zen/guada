import { Injectable, Logger } from '@nestjs/common';
import {
  validateSpeechEngineDefinition,
  type RegisteredSpeechEngine,
  type SpeechEngine,
} from './speech-engine.types';

/**
 * 语音引擎注册表（app 级）。
 *
 * - 内置引擎由 SpeechModule 在启动时注册，id 为保留位；
 * - 插件引擎由 PluginManager 在 onLoad/flush 后提交，随插件启停联动；
 * - 只暴露 active 引擎给 catalog 与请求路由。
 */
@Injectable()
export class SpeechEngineRegistry {
  private readonly logger = new Logger(SpeechEngineRegistry.name);
  private readonly entries = new Map<string, RegisteredSpeechEngine>();

  registerBuiltin(engine: SpeechEngine): void {
    validateSpeechEngineDefinition(engine, { owner: 'host' });
    if (this.entries.has(engine.id)) {
      throw new Error(`Speech engine id "${engine.id}" is already registered`);
    }
    this.entries.set(engine.id, {
      engine,
      source: 'builtin',
      active: true,
    });
    this.logger.log(`Speech engine registered: ${engine.id} (builtin)`);
  }

  /**
   * 提交某个插件的全部引擎（替换该插件旧的注册）。
   * 插件可重复 onLoad（reload），因此先清后写。
   */
  registerPluginEngines(
    pluginId: string,
    engines: SpeechEngine[],
    active: boolean,
  ): void {
    if (!pluginId) throw new Error('pluginId is required');
    this.removePluginEngines(pluginId);

    for (const engine of engines) {
      validateSpeechEngineDefinition(engine, { owner: `plugin:${pluginId}` });
      const existing = this.entries.get(engine.id);
      if (existing) {
        throw new Error(
          `Speech engine id "${engine.id}" is already registered by ${
            existing.pluginId ? `plugin:${existing.pluginId}` : 'builtin'
          }`,
        );
      }
      this.entries.set(engine.id, {
        engine,
        source: 'plugin',
        pluginId,
        active,
      });
      this.logger.log(
        `Speech engine registered: ${engine.id} (plugin:${pluginId}, enabled=${active})`,
      );
    }
  }

  /**
   * 注册单个插件引擎（v6 ctx.speech.register 使用；不替换该插件已有引擎）。
   * 与 registerPluginEngines 共享同一批校验与冲突语义。
   */
  registerPluginEngine(
    pluginId: string,
    engine: SpeechEngine,
    active: boolean,
  ): void {
    if (!pluginId) throw new Error('pluginId is required');
    validateSpeechEngineDefinition(engine, { owner: `plugin:${pluginId}` });
    const existing = this.entries.get(engine.id);
    if (existing) {
      throw new Error(
        `Speech engine id "${engine.id}" is already registered by ${
          existing.pluginId ? `plugin:${existing.pluginId}` : 'builtin'
        }`,
      );
    }
    this.entries.set(engine.id, {
      engine,
      source: 'plugin',
      pluginId,
      active,
    });
    this.logger.log(
      `Speech engine registered: ${engine.id} (plugin:${pluginId}, enabled=${active})`,
    );
  }

  /** 移除某插件的单个引擎（仅当归属匹配）；返回是否移除 */
  removePluginEngine(pluginId: string, engineId: string): boolean {
    const entry = this.entries.get(engineId);
    if (!entry || entry.pluginId !== pluginId) return false;
    this.entries.delete(engineId);
    return true;
  }

  setPluginEnginesActive(pluginId: string, active: boolean): void {
    for (const entry of this.entries.values()) {
      if (entry.pluginId === pluginId) entry.active = active;
    }
  }

  removePluginEngines(pluginId: string): void {
    for (const [id, entry] of this.entries) {
      if (entry.pluginId === pluginId) this.entries.delete(id);
    }
  }

  /** 仅返回启用中的引擎（catalog 与请求路由共用） */
  listActive(): RegisteredSpeechEngine[] {
    return [...this.entries.values()].filter((entry) => entry.active);
  }

  /** 某个插件贡献的全部引擎（含插件停用时的 inactive 条目） */
  listByPlugin(pluginId: string): RegisteredSpeechEngine[] {
    return [...this.entries.values()].filter(
      (entry) => entry.pluginId === pluginId,
    );
  }

  getActive(id: string | null | undefined): SpeechEngine | undefined {
    if (!id) return undefined;
    const entry = this.entries.get(id);
    return entry?.active ? entry.engine : undefined;
  }

  getEntry(id: string | null | undefined): RegisteredSpeechEngine | undefined {
    if (!id) return undefined;
    return this.entries.get(id);
  }
}
