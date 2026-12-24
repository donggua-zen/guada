import { BadRequestException, ConflictException, Injectable, Logger } from "@nestjs/common";
import { randomBytes } from "crypto";
import { ProviderFileStore, ProviderFileConfig, ProviderFileModel } from "../llm-core/provider-file.store";
import { AdapterRegistry } from "../llm-core/adapter-registry.service";
import { ProtocolDisabledError } from "../llm-core/provider-errors";
import { BundledCatalogService } from "../llm-core/bundled-catalog.service";
import { findModelPreset, getAllPresets } from "../llm-core/model-preset-library";
import { createPaginatedResponse } from "../../common/types/pagination";
import type { ProviderConfig } from "../llm-core/types/provider.types";
import { parseProviderCompatPatch, parseThinkingPatch } from "./model-thinking.util";
import { suggestThinkingFormat } from "./thinking-format-suggestion";
import {
  PATCH_EXPR_MAX_LENGTH,
} from "../llm-core/thinking/cel-evaluator";
import {
  DEFAULT_OUTPUT_CAPABILITIES,
  filterInputCapabilitiesForProtocol,
  protocolInputCapabilities,
} from "../llm-core/utils/model-capabilities.util";
import {
  PATCH_EXPR_VARIABLES,
  THINKING_PATCH_TEMPLATES,
} from "../llm-core/thinking/thinking-patch-templates";
import {
  parseRequestCompressionSetting,
  type RequestCompressionSetting,
} from "../llm-core/utils/compression.util";

/** 未命中目录/preset 的新模型默认配置：大多数模型支持 1M 上下文与工具调用 */
function defaultUnmatchedModelConfig() {
  return {
    inputCapabilities: ["text"],
    outputCapabilities: ["text"],
    features: ["tools"],
    contextWindow: 1000000,
  };
}

/**
 * 供应商/模型管理面（providers/*.yaml 的 REST 视图）
 *
 * 权威数据在 ProviderFileStore（本地 YAML 文件，AI 可直接编辑）；
 * 类型静态事实（metadata/模型目录兜底）在 ProviderTypeCatalogService。
 * 运行时调用面（chat/kb）只经 store，不经本服务。
 */
@Injectable()
export class ModelService {
  private readonly logger = new Logger(ModelService.name);

  constructor(
    private store: ProviderFileStore,
    private adapterRegistry: AdapterRegistry,
    private bundledCatalog: BundledCatalogService,
  ) {}

  // ==================== 查询视图 ====================

  /**
   * 全部供应商实例及其模型（含 disabled 实例；isActive=false 的模型按参过滤）
   * 返回形状与原 DB 版对齐（id/provider/protocol/attributes...），前端零迁移
   */
  async getModelsAndProviders(includeInactive: boolean = false) {
    // 默认视图（模型选择器）只含启用实例；设置页传 true 看全部（含禁用）
    const providers = includeInactive
      ? this.store.listProviders()
      : this.store.listEnabledProviders();

    const items = providers.map((provider) => {
      const card = this.bundledCatalog.getType(provider.type);
      const typeSource = this.bundledCatalog.getTypeSource(provider.type);
      const protocolInfo = this.adapterRegistry
        .listAllProtocols()
        .find((p) => p.protocol === provider.protocol);

      const models = this.resolveProviderModels(provider, includeInactive);

      return {
        id: provider.id,
        // 展示名一律用实例名：类型卡名只作创建时的默认值，不能覆盖实例名——
        // 同类型可建多实例，沿用类型卡名会让它们显示成同一个名字、无法区分。
        name: provider.name || card?.name || provider.id,
        provider: provider.type,
        protocol: provider.protocol,
        apiUrl: provider.apiUrl,
        apiKey: provider.apiKey,
        avatarUrl: this.resolveCardAvatarUrl(card || {}),
        attributes: provider.headers ? { headers: provider.headers } : {},
        enabled: provider.enabled,
        description: card?.description,
        apiKeyUrl: card?.apiKeyUrl,
        apiKeyOptional: card?.apiKeyOptional === true,
        // 类型来源快照：插件包禁用/卸载后卡片消失，实例文件保留。
        // typeAvailable=false 表示「类型来源已不可用」（custom 恒为 true）。
        typeAvailable: provider.type === "custom" ? true : !!typeSource?.active,
        typeSource: typeSource?.source,
        typePluginId: typeSource?.pluginId,
        // 协议可用性：插件协议被禁用/卸载时，实例仍存在但无法发起请求
        protocolAvailable: !!protocolInfo?.active,
        // 实例级 compat 覆盖（原始声明；编辑弹窗回填/清除用）
        compat: provider.compat,
        // 请求体压缩：生效值（实例 > 类型卡 > 关闭）与实例级原始声明（回填/清除用）
        requestCompression:
          provider.requestCompression ?? card?.requestCompression ?? false,
        requestCompressionOverride: provider.requestCompression,
        models,
      };
    });

    return { items, size: items.length };
  }

  /** 模型列表：store 已完成「目录继承 + 实例覆盖 + 档位解析」合并，这里只做视图过滤 */
  private resolveProviderModels(provider: ProviderFileConfig, includeInactive: boolean) {
    const ownEntries = new Map(
      (provider.models || []).map((e) => [e.modelName, e]),
    );
    return this.store
      .resolveMergedModels(provider)
      .filter((m) => includeInactive || m.isActive !== false)
      .map((m) => {
        // 复用 store 的运行时视图（含解析后的档位菜单），不另起解析链
        const view = this.store.resolveModelView(provider, m);
        // 条目级自有声明（仅实例覆盖条目带有的字段），供编辑表单区分
        // "当前生效值来自继承"与"条目显式覆盖"——后者切回继承时需发 null 清除
        const own = ownEntries.get(m.modelName);
        return {
          id: view.id,
          providerId: provider.id,
          modelName: view.modelName,
          name: view.name,
          modelType: view.modelType,
          config: view.config,
          isFavorite: view.isFavorite,
          isActive: view.isActive,
          deleted: m.deleted === true,
          thinkingEfforts: view.thinkingEfforts,
          ...(view.thinkingEffortMap
            ? { thinkingEffortsMap: view.thinkingEffortMap }
            : {}),
          // 生效的 wire 兼容开关（format/supportsEffort 必有值）
          thinkingFormat: view.thinkingCompat.thinkingFormat,
          supportsReasoningEffort: view.thinkingCompat.supportsReasoningEffort,
          // 生效的思考能力（supportsThinking 解析值；菜单空 = 不能思考）
          supportsThinking: m.supportsThinking ?? false,
          ...(own?.thinkingEfforts !== undefined
            ? { thinkingEffortsOverride: own.thinkingEfforts }
            : {}),
          // 条目级档位→wire 映射覆盖（无 = 生效值来自继承链，切回继承时发 null 清除）
          ...(own?.thinkingEffortsMap !== undefined
            ? { thinkingEffortsMapOverride: own.thinkingEffortsMap }
            : {}),
          // 条目级档位→JSON patch 覆盖（无 = 生效值来自继承链，切回继承时发 null 清除）
          ...(own?.thinkingEffortsPatch !== undefined
            ? { thinkingEffortsPatchOverride: own.thinkingEffortsPatch }
            : {}),
          // 拼法表达式（CEL）：生效值 + 条目级覆盖标记（切回继承时发 null 清除）
          ...(view.thinkingPatchExpr
            ? { thinkingPatchExpr: view.thinkingPatchExpr }
            : {}),
          ...(own?.thinkingPatchExpr !== undefined
            ? { thinkingPatchExprOverride: own.thinkingPatchExpr }
            : {}),
          ...(own?.supportsThinking !== undefined
            ? { supportsThinkingOverride: own.supportsThinking }
            : {}),
          // 条目级 compat 覆盖（无 = 生效值来自继承链，切回继承时发 null 清除）
          ...(own?.compat ? { compatOverride: own.compat } : {}),
        };
      });
  }

  /** 供应商模板列表（bundled + 启用插件包的可用类型卡） */
  getProviderTemplates() {
    return this.bundledCatalog.listTypes().map((card) => {
      const protocolInfo = this.adapterRegistry
        .listAllProtocols()
        .find((p) => p.protocol === card.protocol);
      return {
        id: card.type,
        name: card.name,
        protocol: card.protocol,
        defaultApiUrl: card.defaultApiUrl,
        description: card.description,
        apiKeyUrl: card.apiKeyUrl,
        apiKeyOptional: card.apiKeyOptional === true,
        avatarUrl: this.resolveCardAvatarUrl(card),
        // 类型卡默认的请求体压缩协议（创建实例时预选下拉用）
        requestCompression: card.requestCompression ?? false,
        // 是否允许同类型建多个实例（缺省 true；false = 模板卡添加后标记为「已添加」）
        multiInstance: card.multiInstance !== false,
        // 来源元信息：前端据此显示「供应商包」徽标/来源提示
        source: card.source || "builtin",
        pluginId: card.pluginId,
        protocolDisplayName: protocolInfo?.displayName || card.protocol,
        capabilities: protocolInfo?.capabilities,
        // 类型卡引用的协议当前是否可用（插件协议被禁用/卸载时为 false）
        protocolAvailable: protocolInfo?.active === true,
      };
    });
  }

  /** 全部可用协议（前端协议下拉/标签的数据源；含能力标记与来源） */
  getProtocols() {
    return this.adapterRegistry.listProtocols().map((p) => {
      const inputCapabilities = protocolInputCapabilities(p.protocol);
      return {
        protocol: p.protocol,
        displayName: p.displayName || p.protocol,
        capabilities: p.capabilities || {},
        // 协议实际允许的输入能力（与运行时有效能力同一矩阵）；null = 未知/插件协议不限制
        inputCapabilities: inputCapabilities ? [...inputCapabilities] : null,
        source: p.source,
        pluginId: p.pluginId,
      };
    });
  }

  /**
   * 类型卡头像地址：
   * - 插件卡：相对插件根的路径 → `plugin:<pluginId>/<path>`，前端按 api base 拼 assets 地址；
   * - 内置卡：保持原值（裸文件名由前端按类型名回退到静态图标）。
   */
  private resolveCardAvatarUrl(card: {
    avatarUrl?: string;
    source?: "builtin" | "plugin";
    pluginId?: string;
  }): string | undefined {
    if (!card.avatarUrl) return undefined;
    const raw = card.avatarUrl.trim();
    if (!raw) return undefined;
    if (/^https?:\/\//i.test(raw) || raw.startsWith("data:")) return raw;
    if (card.source === "plugin" && card.pluginId) {
      // 插件 assets 路由形如 /plugins/<id>/assets/<相对插件根的路径>；
      // marker 里保留 assets 路由段，前端只需按 api base 拼 /plugins/。
      return `plugin:${card.pluginId}/assets/${raw.replace(/^\.?\//, "")}`;
    }
    return raw;
  }

  /**
   * 按 apiUrl 推荐思考格式（仅供前端提示，用户确认后才写入 compat）。
   * 按 URL 形态识别，但不做运行时隐式探测。
   */
  getThinkingFormatSuggestion(apiUrl?: string) {
    return { suggestion: suggestThinkingFormat(apiUrl) };
  }

  /**
   * 拼法模板（前端「请求拼法」模板下拉的数据源）+ 表达式变量说明。
   * 模板与内置拼法的等价性由 thinking-patch-templates.spec.ts 锁定，
   * 前端选模板即把 expression 回填编辑器（同库求值，预览即运行时）。
   */
  getThinkingPatchTemplates() {
    return {
      templates: THINKING_PATCH_TEMPLATES,
      variables: PATCH_EXPR_VARIABLES,
      maxLength: PATCH_EXPR_MAX_LENGTH,
    };
  }

  /** 测试供应商连接（不落盘） */
  async testProviderConnection(data: any) {
    const { apiKey, apiUrl, attributes, protocol } = data;
    const requestCompression = parseRequestCompressionSetting(data.requestCompression);

    const config: ProviderConfig = {
      apiUrl: apiUrl || "",
      apiKey: apiKey,
      protocol: protocol || "openai",
      headers: attributes?.headers,
      ...(requestCompression !== undefined ? { requestCompression } : {}),
    };

    try {
      const entry = this.adapterRegistry.getEntry(config.protocol!);
      if (!entry) {
        throw new Error(`Unsupported protocol: ${config.protocol}`);
      }
      if (!entry.active) {
        throw new ProtocolDisabledError(config.protocol!, entry.pluginId);
      }
      const adapter = entry.adapter;
      if (!adapter.testConnection) {
        return {
          success: false,
          message: `协议 ${config.protocol} 的适配器未实现连接测试`,
        };
      }
      return await adapter.testConnection(config);
    } catch (error: any) {
      if (error?.success !== undefined) throw error;
      this.logger.error(`Provider connection test failed: ${error.message}`);
      return {
        success: false,
        message: error.message?.includes("401") ? "API Key 无效" : `连接失败: ${error.message}`,
      };
    }
  }

  // ==================== 实例写操作（文件） ====================

  /**
   * 新建供应商实例文件
   * 内置类型：id 用 type（首个实例，兼容存量 modelId 引用），被占用时追加 -N
   * 自定义类型：短随机 id；模型从类型目录（bundled YAML 派生）种子
   */
  async addProvider(
    name: string,
    apiKey: string,
    apiUrl: string,
    provider?: string,
    protocol?: string,
    _avatarUrl?: string,
    attributes?: any,
    compat?: any,
    requestCompression?: RequestCompressionSetting,
  ) {
    const isKnownType = provider && this.bundledCatalog.hasType(provider) && provider !== "custom";
    const type = isKnownType ? provider! : "custom";
    const card = this.bundledCatalog.getType(type);

    // 单实例类型（类型卡 multiInstance: false）：已有实例时拒绝新增。
    // 只拦新增——历史遗留的多实例仍可编辑/删除，删到 0 个后可重新添加。
    if (
      isKnownType &&
      card?.multiInstance === false &&
      this.store.listProviders().some((p) => p.type === type)
    ) {
      throw new ConflictException(
        `Provider type "${type}" does not support multiple instances`,
      );
    }

    let id: string;
    if (isKnownType) {
      id = type!;
      let suffix = 2;
      while (this.store.getProvider(id)) {
        id = `${type}-${suffix++}`;
      }
    } else {
      id = randomBytes(6).toString("hex");
    }

    // 实例名：用户显式命名优先（同名类型可建多实例，必须能区分）；
    // 未命名时回退类型卡名 / 实例 id。
    const instanceName = (name || "").trim() || card?.name || id;
    // 名称全局唯一：否则列表与模型选择器里分不清哪个实例是哪个
    this.assertProviderNameAvailable(instanceName);
    const compatConfig = parseProviderCompatPatch({ compat });
    const compressionSetting = parseRequestCompressionSetting(requestCompression);

    // 实例文件不复制目录模型（继承 + 覆盖语义）：models 缺省 = 完整继承类型目录，
    // 目录随应用升级自动流到该实例。用户后续的禁用/收藏/改参数写入覆盖条目。
    const config: ProviderFileConfig = {
      id,
      type,
      name: instanceName,
      enabled: true,
      protocol: protocol || card?.protocol || "openai",
      apiUrl: apiUrl || (isKnownType ? card?.defaultApiUrl : undefined),
      apiKey,
      ...(attributes?.headers && typeof attributes.headers === "object"
        ? { headers: attributes.headers }
        : {}),
      ...(compatConfig ? { compat: compatConfig } : {}),
      // 请求体压缩协议显式声明（缺省 = 继承类型卡默认）
      ...(compressionSetting !== undefined
        ? { requestCompression: compressionSetting }
        : {}),
    };

    await this.store.saveProvider(config);
    this.logger.log(`Provider instance created from file: ${id} (type=${type})`);
    return { ...(await this.viewOf(config)) };
  }

  /** 更新实例（非 custom 类型也允许改 apiUrl 等——内置实例就是普通文件） */
  async updateProvider(providerId: string, data: any) {
    const existing = this.store.getProvider(providerId);
    if (!existing) throw new Error("Provider not found");

    const patch: Partial<ProviderFileConfig> = {};
    if (typeof data.name === "string" && data.name.trim()) {
      const nextName = data.name.trim();
      // 未改名时跳过唯一性校验：兼容历史上已存在的重名实例（仍可改地址/密钥），
      // 但不允许再制造新的重名。
      this.assertProviderNameAvailable(nextName, providerId, existing.name);
      patch.name = nextName;
    }
    if (typeof data.apiUrl === "string") patch.apiUrl = data.apiUrl;
    if (typeof data.apiKey === "string") patch.apiKey = data.apiKey;
    if (data.protocol && this.adapterRegistry.hasAdapter(data.protocol)) patch.protocol = data.protocol;
    if (data.compat === null) {
      // 清除实例级 compat 覆盖 → 回退类型卡声明
      patch.compat = undefined;
    } else {
      const compatPatch = parseProviderCompatPatch(data);
      if (compatPatch) patch.compat = compatPatch;
    }
    if (data.attributes && typeof data.attributes === "object") {
      patch.headers = typeof data.attributes.headers === "object" && data.attributes.headers !== null
        ? data.attributes.headers
        : undefined;
    }
    if (data.requestCompression === null) {
      // 清除实例级覆盖 → 回退类型卡默认（与 compat 同一语义）
      patch.requestCompression = undefined;
    } else {
      const compressionSetting = parseRequestCompressionSetting(data.requestCompression);
      if (compressionSetting !== undefined) {
        patch.requestCompression = compressionSetting;
      }
    }
    if (typeof data.enabled === "boolean") patch.enabled = data.enabled;

    await this.store.updateProvider(providerId, patch);
    return { ...(await this.viewOf(this.store.getProvider(providerId)!)) };
  }

  /** 启用/禁用供应商（替代"删除内置供应商"的语义） */
  async setProviderEnabled(providerId: string, enabled: boolean) {
    await this.store.setEnabled(providerId, enabled);
    return { id: providerId, enabled };
  }

  /**
   * 删除实例文件。
   * bundled 预置实例删除后会在下次启动补种回来——内置供应商的正确"移除"方式是禁用；
   * 自定义实例删除即消失（悬空引用语义与原设计一致）。
   */
  async deleteProvider(providerId: string) {
    const deleted = await this.store.deleteProvider(providerId);
    if (!deleted) throw new Error("Provider not found");
    return { id: providerId, deleted: true };
  }

  // ==================== 模型级操作（文件内条目） ====================

  /** 添加模型；config 为空时用 preset 库匹配填充 */
  async addModel(data: any) {
    if (!data.providerId || !data.modelName) {
      throw new Error("providerId and modelName are required");
    }

    let config = data.config;
    const isEmptyConfig =
      !config ||
      (!config.inputCapabilities?.length &&
        !config.outputCapabilities?.length &&
        !config.features?.length &&
        !config.contextWindow &&
        !config.maxOutputTokens &&
        !config.vectorDimensions);

    let modelType: string | undefined = data.modelType;
    if (isEmptyConfig && data.modelName) {
      const preset = findModelPreset(data.modelName);
      if (preset) {
        config = preset.config;
        modelType = modelType || preset.modeType;
      } else {
        config = defaultUnmatchedModelConfig();
      }
    }

    const { patch: thinkingPatch } = parseThinkingPatch(data);
    const protocol = this.store.getProvider(data.providerId)?.protocol;
    const normalizedConfig =
      config && typeof config === "object"
        ? this.normalizeWriteConfig(config, protocol)
        : config;
    const model: ProviderFileModel = {
      modelName: data.modelName,
      modelType: modelType || "text",
      name: data.name || undefined,
      config: normalizedConfig || undefined,
      isFavorite: data.isFavorite === true,
      isActive: data.isActive !== false,
      ...thinkingPatch,
    };
    await this.store.addModel(data.providerId, model);
    return { id: `${data.providerId}:${data.modelName}`, ...model };
  }

  async updateModel(modelId: string, data: any) {
    const { providerId, modelName } = this.splitModelId(modelId);
    const protocol = this.store.getProvider(providerId)?.protocol;
    await this.store.updateModel(
      providerId,
      modelName,
      this.buildModelPatch(data, protocol),
    );
    return { id: modelId };
  }

  /**
   * 写入口配置归一：inputCapabilities 值域/去重/规范序（严格校验），再与当前
   * provider 协议允许列表取交集（协议不支持的输入能力强制剔除）；
   * outputCapabilities 字段保留并统一为 ['text']（无 LLM 支持图像输出）。
   */
  private normalizeWriteConfig(config: any, protocol?: string): any {
    const rawInput = config.inputCapabilities;
    if (rawInput !== undefined && !Array.isArray(rawInput)) {
      throw new BadRequestException(
        "inputCapabilities must be an array of capability names",
      );
    }
    let inputCapabilities;
    try {
      inputCapabilities = filterInputCapabilitiesForProtocol(
        rawInput,
        protocol,
        { strict: true },
      );
    } catch (error: any) {
      throw new BadRequestException(error?.message ?? "Invalid inputCapabilities");
    }
    return {
      ...config,
      inputCapabilities,
      outputCapabilities: [...DEFAULT_OUTPUT_CAPABILITIES],
    };
  }

  /**
   * 请求体 → 实例条目 patch。白名单透传管理面可编辑字段，
   * thinking 声明经 parseThinkingPatch 校验（fail-loud）；
   * thinkingEfforts/thinking 的 null 值原样下发，由 store 翻译为"清除覆盖"。
   */
  private buildModelPatch(
    data: any,
    protocol?: string,
  ): Partial<ProviderFileModel> {
    const { patch: thinkingPatch, clears } = parseThinkingPatch(data);
    const patch: any = {
      ...(typeof data.modelType === "string" ? { modelType: data.modelType } : {}),
      ...(typeof data.name === "string" ? { name: data.name } : data.name === null ? { name: null } : {}),
      ...(data.config && typeof data.config === "object"
        ? { config: this.normalizeWriteConfig(data.config, protocol) }
        : data.config === null
          ? { config: null }
          : {}),
      ...(typeof data.isFavorite === "boolean" ? { isFavorite: data.isFavorite } : {}),
      ...(typeof data.isActive === "boolean" ? { isActive: data.isActive } : {}),
      ...(typeof data.deleted === "boolean" ? { deleted: data.deleted } : {}),
      ...thinkingPatch,
    };
    for (const key of clears) patch[key] = null;
    return patch;
  }

  /**
   * 删除模型（删除语义翻译，继承 + 覆盖模型下的两态）：
   * - 目录继承模型（bundled 目录里有）：写 `deleted: true` 覆盖条目，
   *   目录更新不会使其复活；选择器与管理视图均不显示
   * - 用户自建模型（目录没有）：直接移除条目
   */
  async deleteModel(modelId: string) {
    const { providerId, modelName } = this.splitModelId(modelId);
    const provider = this.store.getProvider(providerId);
    if (!provider) throw new Error("Provider not found");
    const inherited = this.bundledCatalog
      .getCatalogModels(provider.type)
      .some((m) => m.modelName === modelName);

    if (inherited) {
      const existing = (provider.models || []).find(
        (m) => m.modelName === modelName,
      );
      await this.store.updateModel(providerId, modelName, {
        ...existing,
        modelName,
        deleted: true,
      } as ProviderFileModel);
    } else {
      await this.store.deleteModel(providerId, modelName);
    }
    return { id: modelId, deleted: true };
  }

  async toggleModelFavorite(modelId: string) {
    const model = this.requireModel(modelId);
    await this.store.updateModel(model.provider.id, model.modelName, {
      isFavorite: !model.isFavorite,
    });
    return { id: modelId, isFavorite: !model.isFavorite };
  }

  async toggleModelActive(modelId: string) {
    const model = this.requireModel(modelId);
    await this.store.updateModel(model.provider.id, model.modelName, {
      isActive: !model.isActive,
    });
    return { id: modelId, isActive: !model.isActive };
  }

  // ==================== 远程同步与预设 ====================

  /** 从远程 API 拉取可用模型列表（enrichment：类型目录 → preset → 通用默认） */
  async getRemoteModels(providerId: string) {
    const provider = this.store.getProvider(providerId);
    if (!provider) throw new Error("Provider not found");

    const adapter = this.adapterRegistry.getAdapter(provider.protocol);
    if (!adapter || !adapter.syncRemoteModels) return createPaginatedResponse([], 0);

    const remoteModels = await adapter.syncRemoteModels({
      id: provider.id,
      type: provider.type,
      apiUrl: provider.apiUrl || "",
      apiKey: provider.apiKey || "",
      protocol: provider.protocol,
      headers: provider.headers,
      compat: provider.compat,
    });

    const catalogModels = this.bundledCatalog.getCatalogModels(provider.type);
    const models = remoteModels.map((m: any) => {
      const catalogModel = catalogModels.find((sm) => sm.modelName === m.id);
      if (catalogModel) {
        return {
          modelName: m.id,
          modelType: catalogModel.modelType || "text",
          config: catalogModel.config,
        };
      }
      const preset = findModelPreset(m.id, m.owned_by);
      if (preset) {
        return { modelName: m.id, modelType: preset.modeType, config: preset.config };
      }
      return {
        modelName: m.id,
        modelType: "text" as const,
        config: defaultUnmatchedModelConfig(),
      };
    });

    return createPaginatedResponse(models, models.length);
  }

  getModelPresets() {
    return getAllPresets();
  }

  /** 解析失败的配置文件列表（AI/用户手改 YAML 出错时的可见告警面） */
  getProviderLoadErrors() {
    return this.store.listLoadErrors();
  }

  // ==================== 内部工具 ====================

  private async viewOf(provider: ProviderFileConfig) {
    const result = await this.getModelsAndProviders(true);
    return result.items.find((p: any) => p.id === provider.id);
  }

  /**
   * 供应商显示名唯一：列表/模型选择器只展示 name，重名会让多实例无法区分。
   *
   * - 比较前 trim + 小写（"DeepSeek" 与 "deepseek" 视为同名）
   * - excludeId + currentName：编辑时未改名则跳过校验，允许存量重名实例继续编辑
   *   （历史数据里同类型多实例都叫类型卡名），但不允许再制造新的重名
   */
  private assertProviderNameAvailable(
    name: string,
    excludeId?: string,
    currentName?: string,
  ): void {
    const normalized = name.trim().toLowerCase();
    if (!normalized) return;
    if (
      excludeId &&
      currentName !== undefined &&
      currentName.trim().toLowerCase() === normalized
    ) {
      return;
    }
    const taken = this.store
      .listProviders()
      .some(
        (p) =>
          p.id !== excludeId &&
          (p.name || p.id).trim().toLowerCase() === normalized,
      );
    if (taken) {
      throw new ConflictException(
        `Provider name already exists: "${name.trim()}"`,
      );
    }
  }

  private requireModel(modelId: string) {
    const model = this.store.findModel(modelId);
    if (!model) throw new Error("Model not found");
    return model;
  }

  private splitModelId(modelId: string): { providerId: string; modelName: string } {
    const sep = modelId.indexOf(":");
    if (sep <= 0) throw new Error(`Invalid model id: ${modelId}`);
    return { providerId: modelId.slice(0, sep), modelName: modelId.slice(sep + 1) };
  }
}

