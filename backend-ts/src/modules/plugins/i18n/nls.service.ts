import { Injectable, Logger } from "@nestjs/common";

/**
 * NLS (National Language Support) 服务
 *
 * VS Code 式的插件国际化机制：
 * - 每个插件注册自己的语言包（key→string），插件间隔离
 * - display 字段中的字符串可以是 "%key%" 引用或字面量
 * - resolveDisplay 在返回前端前就地解析为最终字符串
 *
 * 作用域：仅作用于 display 等展示层字符串，绝不动 description/inputSchema（LLM 保持英文）
 */
@Injectable()
export class NlsService {
  private readonly logger = new Logger(NlsService.name);

  // pluginId → locale → key→string
  private bundles = new Map<string, Map<string, Record<string, string>>>();

  /**
   * 注册语言包
   *
   * @param pluginId 插件 ID（作用域隔离）
   * @param locale 语言代码（如 "zh"、"en"）
   * @param messages 扁平 key→string 字典
   */
  registerBundle(
    pluginId: string,
    locale: string,
    messages: Record<string, string>,
  ): void {
    if (!this.bundles.has(pluginId)) {
      this.bundles.set(pluginId, new Map());
    }
    this.bundles.get(pluginId)!.set(locale, messages);
    this.logger.debug(
      `Registered NLS bundle: plugin=${pluginId}, locale=${locale}, keys=${Object.keys(messages).length}`,
    );
  }

  /**
   * 读取某个插件某语言的完整语言包（返回快照，供 v6 disposer 恢复旧字典）。
   */
  getBundle(pluginId: string, locale: string): Record<string, string> | undefined {
    const bundle = this.bundles.get(pluginId)?.get(locale);
    return bundle ? { ...bundle } : undefined;
  }

  /**
   * 移除某个插件某语言的语言包（v6 注册 disposer 使用）。
   */
  unregisterBundle(pluginId: string, locale: string): void {
    const locales = this.bundles.get(pluginId);
    if (!locales) return;
    locales.delete(locale);
    if (locales.size === 0) {
      this.bundles.delete(pluginId);
    }
    this.logger.debug(
      `Unregistered NLS bundle: plugin=${pluginId}, locale=${locale}`,
    );
  }

  /**
   * 解析单个字符串：%key% → 本插件语言包查找，字面量原样返回
   *
   * 降级策略：
   * - 匹配 %key% → 查找语言包
   *   - 命中 → 返回 locale 值
   *   - locale 包未命中 → 回退 zh 包
   *   - 仍未命中 → 返回 key 内部文本（去掉 %% 后的值）
   * - 不匹配 %key% → 原样返回（字面量）
   *
   * @param pluginId 插件 ID（作用域隔离）
   * @param str 待解析字符串
   * @param locale 语言代码（默认 "zh"）
   */
  resolveString(pluginId: string, str: string, locale = "zh"): string {
    const m = str.match(/^%([^%]+)%$/);
    if (!m) return str; // 字面量，原样返回

    const key = m[1];
    const bundles = this.bundles.get(pluginId);
    // 命中→值；locale 包未命中→回退 zh 包→key 降级
    const value = bundles?.get(locale)?.[key] ?? bundles?.get("zh")?.[key];
    return value ?? key;
  }

  /**
   * 递归解析 display 对象的所有字符串字段
   *
   * 只作用于 display 对象，不碰 description/inputSchema。
   *
   * @param pluginId 插件 ID（作用域隔离）
   * @param display 待解析的 display 对象
   * @param locale 语言代码（默认 "zh"）
   */
  resolveDisplay(pluginId: string, display: any, locale = "zh"): any {
    if (typeof display === "string") {
      return this.resolveString(pluginId, display, locale);
    }
    if (Array.isArray(display)) {
      return display.map((d) => this.resolveDisplay(pluginId, d, locale));
    }
    if (display && typeof display === "object") {
      const out: any = {};
      for (const [k, v] of Object.entries(display)) {
        out[k] = this.resolveDisplay(pluginId, v, locale);
      }
      return out;
    }
    return display;
  }
}
