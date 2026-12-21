import { clampThinkingEffort } from '../thinking/thinking-effort-policy';
import type { ThinkingEffort } from '../thinking/thinking-vocabulary';
import {
  DEFAULT_OUTPUT_CAPABILITIES,
  normalizeInputCapabilities,
  resolveEffectiveInputCapabilities,
} from './model-capabilities.util';

/**
 * 模型配置片段类型
 */
type ModelConfigFragment = Partial<{
  inputCapabilities: string[];
  outputCapabilities: string[];
  features: string[];
  contextWindow: number;
  maxOutputTokens: number;
  vectorDimensions: number;
}>;

/**
 * 预定义的配置片段 - 可组合使用
 */
export const ConfigFragments = {
  // 输入能力
  TextOnly: { inputCapabilities: ['text'] },
  Multimodal: { inputCapabilities: ['text', 'image'] },
  VideoInput: { inputCapabilities: ['video'] },
  AudioInput: { inputCapabilities: ['audio'] },
  PdfInput: { inputCapabilities: ['pdf'] },

  // 输出能力（仅保留 text；ImageOutput 为历史别名，不再提供图像输出）
  TextOutput: { outputCapabilities: ['text'] },
  /** @deprecated 无 LLM 支持图像输出；保留常量兼容旧调用，值归一为 ['text'] */
  ImageOutput: { outputCapabilities: ['text'] },

  // 功能特性（只表达独立能力；"能不能思考"由 preset 的 thinkingEfforts 表达，
  // 不再用 features 里的 thinking 标记——能力与档位只允许一份数据）
  WithTools: { features: ['tools'] },

  // 上下文窗口预设（单位：K）
  ContextWindow: {
    _8K: { contextWindow: 8000 },
    _32K: { contextWindow: 32000 },
    _33K: { contextWindow: 33000 },
    _64K: { contextWindow: 64000 },
    _128K: { contextWindow: 128000 },
    _160K: { contextWindow: 160000 },
    _197K: { contextWindow: 197000 },
    _198K: { contextWindow: 198000 },
    _200K: { contextWindow: 200000 },
    _205K: { contextWindow: 205000 },
    _256K: { contextWindow: 256000 },
    _400K: { contextWindow: 400000 },
    _1M: { contextWindow: 1000000 },
    _1_1M: { contextWindow: 1100000 },
  },

  // 最大输出token预设
  MaxOutput: {
    _33K: { maxOutputTokens: 33000 },
    _66K: { maxOutputTokens: 66000 },
    _96K: { maxOutputTokens: 96000 },
    _128K: { maxOutputTokens: 128000 },
    _131K: { maxOutputTokens: 131000 },
    _384K: { maxOutputTokens: 384000 },
  },

  // Embedding 向量维度
  VectorDim: {
    _1024: { vectorDimensions: 1024 },
    _1536: { vectorDimensions: 1536 },
    _2000: { vectorDimensions: 2000 },
    _4096: { vectorDimensions: 4096 },
  },
};

/**
 * 合并多个配置片段，后面的覆盖前面的；
 * 能力数组例外：inputCapabilities 取并集（按规范序），outputCapabilities 统一为 ['text']。
 */
export function mergeConfig(...fragments: ModelConfigFragment[]): any {
  const merged: Record<string, any> = {};
  let hasInput = false;
  let hasOutput = false;
  for (const fragment of fragments) {
    if (!fragment) continue;
    for (const [key, value] of Object.entries(fragment)) {
      if (key === 'inputCapabilities') {
        hasInput = true;
        merged.inputCapabilities = normalizeInputCapabilities([
          ...(merged.inputCapabilities ?? []),
          ...(Array.isArray(value) ? value : []),
        ]);
      } else if (key === 'outputCapabilities') {
        hasOutput = true;
      } else {
        merged[key] = value;
      }
    }
  }
  if (!hasInput) delete merged.inputCapabilities;
  if (hasOutput) merged.outputCapabilities = [...DEFAULT_OUTPUT_CAPABILITIES];
  return merged;
}

/**
 * 创建文本模型配置的辅助函数
 * 支持多个配置片段的自动合并
 */
export function createTextModel(
  modelName: string,
  ...fragments: ModelConfigFragment[]
) {
  const config = mergeConfig(
    // 默认配置
    ConfigFragments.TextOnly,
    ConfigFragments.TextOutput,
    ConfigFragments.WithTools,
    ConfigFragments.ContextWindow._128K,
    // 用户提供的配置片段（覆盖默认值）
    ...fragments
  );

  return {
    modelName,
    modeType: 'text' as const,
    config: config as any,
  };
}

/**
 * 创建多模态模型配置的辅助函数
 */
export function createMultimodalModel(
  modelName: string,
  ...fragments: ModelConfigFragment[]
) {
  const config = mergeConfig(
    // 默认配置
    ConfigFragments.Multimodal,
    ConfigFragments.TextOutput,
    ConfigFragments.WithTools,
    ConfigFragments.ContextWindow._128K,
    // 用户提供的配置片段
    ...fragments
  );

  return {
    modelName,
    modeType: 'text' as const,
    config: config as any,
  };
}

/**
 * 创建 Embedding 模型配置的辅助函数
 */
export function createEmbeddingModel(
  modelName: string,
  ...fragments: ModelConfigFragment[]
) {
  const config = mergeConfig(
    // 默认配置
    ConfigFragments.ContextWindow._8K,
    ConfigFragments.VectorDim._1536,
    // 用户提供的配置片段
    ...fragments
  );

  return {
    modelName,
    modeType: 'embedding' as const,
    config: config as any,
  };
}

/**
 * 按模型能力收敛思考档位：与会话侧/请求侧共用同一套 clamp 策略
 * （thinking-effort-policy），消除第三份并行判定。
 *
 * 调用方（标题生成 / 图片识别 / 摘要回退）传 'none' 以关闭思考：
 * - 菜单含 none → 原样（不发思考参数或发显式关闭）
 * - 菜单不含 none（强制思考模型）→ 调整到首个非 off 档（如 'on'）
 * - 空菜单（不能思考）→ clamp 返回 unsupported 语义档位，此处退化为 undefined
 *   （不发思考参数）
 *
 * @param model - 运行时模型视图（含解析后的档位菜单）
 * @param effort - 期望的 thinkingEffort 值（调用方目前都传 'none' 以关闭思考）
 */
export function resolveThinkingEffort(
  model: { thinkingEfforts?: string[] } | undefined,
  effort?: string,
): string | undefined {
  const menu = model?.thinkingEfforts;
  const resolution = clampThinkingEffort(
    menu as ThinkingEffort[] | undefined,
    effort,
  );
  if (resolution.unsupported) return undefined;
  return resolution.effort;
}

/**
 * 模型是否接受图片输入 —— L1 管线、请求组装、摘要回退与 image_view 共用的**唯一判据**
 * （inputCapabilities 含 image，且当前协议实际支持图片输入）。
 *
 * 协议可由第二参显式指定；缺省读 model.provider.protocol。
 */
export function acceptsImageInput(
  model: { config?: { inputCapabilities?: string[] }; provider?: { protocol?: string } } | undefined | null,
  protocol?: string | null,
): boolean {
  return resolveEffectiveInputCapabilities(model, protocol).supportsImageInput;
}

export function acceptsVideoInput(
  model: { config?: { inputCapabilities?: string[] }; provider?: { protocol?: string } } | undefined | null,
  protocol?: string | null,
): boolean {
  return resolveEffectiveInputCapabilities(model, protocol).supportsVideoInput;
}

export function acceptsAudioInput(
  model: { config?: { inputCapabilities?: string[] }; provider?: { protocol?: string } } | undefined | null,
  protocol?: string | null,
): boolean {
  return resolveEffectiveInputCapabilities(model, protocol).supportsAudioInput;
}

export function acceptsPdfInput(
  model: { config?: { inputCapabilities?: string[] }; provider?: { protocol?: string } } | undefined | null,
  protocol?: string | null,
): boolean {
  return resolveEffectiveInputCapabilities(model, protocol).supportsPdfInput;
}
