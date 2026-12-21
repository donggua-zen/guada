/**
 * 会话 LLM 请求组装器（无状态纯组装）
 *
 * 收敛主循环 / 影子轮次 / 摘要的 LLM 参数组装（modelConfig/tools/thinkingEffort 一次提取）。
 * 返回 LLMCompletionParams，调用方直接交给 LLMService.completions（唯一 LLM seam）：
 * - 主循环：组装后交给 agent-engine 私有重试执行器
 * - 影子轮次 / 摘要：组装后单次 completions（无重试）
 */
import type {
  LLMCompletionParams,
  LLMUsageContext,
} from "../llm-core/types/llm.types";
import type { Message } from "../../common/types/conversation.types";
import type { ISessionContext } from "./session-context";
import { ToolExecutor } from "../tools/tool-executor.service";
import { ensureToolPairing } from "../llm-core/tool-pairing.guard";
import { resolveEffectiveInputCapabilities } from "../llm-core/utils/model-capabilities.util";
import type { MediaInputKind } from "../llm-core/utils/model-capabilities.util";
import {
  expandToolResultMedia,
  stripToolResultMediaForWire,
} from "../llm-core/tool-image-expansion";
import {
  getMediaBudgetBytesForSession,
  getProtocolMediaBudgetCapBytes,
  projectMessagesForMediaBudget,
} from "../llm-core/media-budget";

export interface BuildCompletionParamsOptions {
  messages: Message[];
  abortSignal?: AbortSignal;
  /** 覆盖 maxOutputTokens（辅助调用：摘要 2000） */
  maxTokens?: number;
  /** 请求用途：adapter 可映射为传输元数据 */
  purpose?: string;
  /**
   * 是否把 tool-result.images 派生为 wire 图片消息（默认 true）。
   * 纯文本辅助调用（如摘要）可关闭，避免图片进入其预算。
   */
  deriveToolResultImages?: boolean;
  /** 覆盖本次请求的媒体字节预算（测试注入用；缺省取会话级预算） */
  requestMediaBudgetBytes?: number;
  /** 用量统计上下文（builder 自动补 sessionId） */
  usageContext?: LLMUsageContext;
  stream?: boolean;
}

/** 无状态纯函数：一次组装会话 LLM 请求参数 */
export function buildSessionLlmParams(
  ctx: ISessionContext,
  opts: BuildCompletionParamsOptions,
): LLMCompletionParams {
  const modelConfig = ctx.getModelConfig();
  const mediaCaps = resolveEffectiveInputCapabilities(modelConfig);
  const supportsImageInput = mediaCaps.supportsImageInput;
  const supportsVideoInput = mediaCaps.supportsVideoInput;
  const supportsAudioInput = mediaCaps.supportsAudioInput;
  const supportsPdfInput = mediaCaps.supportsPdfInput;
  // 协议原生工具结果媒体能力：必须与模型有效输入能力取交集（模型不支持时仍由 L1 投影）
  const supportByKind: Record<MediaInputKind, boolean> = {
    image: supportsImageInput,
    video: supportsVideoInput,
    audio: supportsAudioInput,
    pdf: supportsPdfInput,
  };
  const nativeToolResultMedia = (ctx.getNativeToolResultMedia?.() ?? []).filter(
    (kind) => supportByKind[kind],
  );
  const deriveToolResultMedia = opts.deriveToolResultImages ?? true;
  // 出站前统一做工具配对兜底（主请求/摘要/记忆同步共用本组装器）：
  // 历史里残留的「有 tool_calls 无 tool 消息」脏形状不报送上游 400，而是补占位结果。
  const paired = ensureToolPairing(opts.messages, { sessionId: ctx.sessionId });
  // 工具媒体派生：原生声明的媒体保留在 tool-result 内（由适配器原生序列化），
  // 其余媒体展开为隐藏 user 消息——多模态协议不允许某些 tool 结果消息携带媒体。
  // 与 ensureToolPairing 同层（只改本次请求，不写回存储）；L1 管线保持 1:1 不变量。
  // 摘要/压缩路径关闭派生时必须剥离全部 tool-result 媒体，避免原生协议误携带。
  const expanded = deriveToolResultMedia
    ? expandToolResultMedia(paired, {
        supportsImageInput,
        supportsVideoInput,
        supportsAudioInput,
        supportsPdfInput,
        nativeToolResultMedia,
        workspaceDir: ctx.getWorkspacePath?.() ?? null,
      })
    : stripToolResultMediaForWire(paired);
  // 请求级媒体字节预算：单文件大小只约束单条，总账无上限会让请求体无限膨胀
  // （每轮都把全部历史媒体重新 base64 化）。这里按字节算总账，旧媒体换带路径的占位。
  // 关闭工具媒体派生时本可跳过，但用户上传媒体同样计入，故统一执行。
  const sessionBudget = getMediaBudgetBytesForSession(ctx.sessionId);
  const protocolCap = getProtocolMediaBudgetCapBytes(
    modelConfig.provider?.protocol,
  );
  const maxMediaBytes =
    opts.requestMediaBudgetBytes !== undefined
      ? protocolCap !== undefined
        ? Math.min(opts.requestMediaBudgetBytes, protocolCap)
        : opts.requestMediaBudgetBytes
      : protocolCap !== undefined
        ? Math.min(sessionBudget, protocolCap)
        : sessionBudget;
  const mediaProjection = projectMessagesForMediaBudget(expanded, {
    maxMediaBytes,
    workspaceDir: ctx.getWorkspacePath?.() ?? null,
    nativeToolResultMedia: deriveToolResultMedia
      ? nativeToolResultMedia
      : [],
  });
  return {
    model: modelConfig.modelName,
    // envelope：system 提示词独立字段（协议槽位由 adapter 映射）
    system: ctx.getSystemText(),
    // surface：纯对话历史（调用方传 getHistory()，不含 system/插件提示）。
    messages: mediaProjection.messages,
    // 媒体投影结果随参数带出：adapter 不感知，agent-engine 落 context_stats 供前端展示；
    // 占位明细（omittedRefs → 消息 id）随 step/end 落轨迹（无替换时缺省，事件体最小化）
    requestMedia: {
      attachedBytes: mediaProjection.projectedMediaBytes,
      retainedImages: mediaProjection.retainedImageCount,
      retainedMedia: mediaProjection.retainedMediaCount,
      budgetBytes: mediaProjection.maxMediaBytes,
      omittedImages: mediaProjection.omittedImageCount,
      omittedMedia: mediaProjection.omittedMediaCount,
      ...(mediaProjection.omittedRefs.length > 0
        ? {
            mediaOverlay: mediaProjection.omittedRefs.flatMap((ref) => {
              const messageId = expanded[ref.messageIndex]?.id;
              return messageId
                ? [
                    {
                      messageId,
                      blockIndex: ref.blockIndex,
                      placeholder: ref.placeholder,
                    },
                  ]
                : [];
            }),
          }
        : {}),
    },
    tools: ToolExecutor.toFlatToolDefs(ctx.getResolvedPlugins()),
    temperature: modelConfig.config.temperature,
    topP: modelConfig.config.topP,
    frequencyPenalty: modelConfig.config.frequencyPenalty,
    maxTokens: opts.maxTokens ?? modelConfig.config.maxOutputTokens,
    providerConfig: modelConfig.provider,
    modelCapabilities: {
      supportsImageInput,
      supportsVideoInput,
      supportsAudioInput,
      supportsPdfInput,
      nativeToolResultMedia: deriveToolResultMedia ? nativeToolResultMedia : [],
      // 思考能力（菜单非空）：chat 适配器的 reasoning_content 空字段回填按它判定
      supportsReasoning:
        modelConfig.supportsReasoning ??
        (modelConfig.thinkingEfforts?.length ?? 0) > 0,
    },
    stream: opts.stream ?? true,
    thinkingEffort: ctx.getThinkingEffort(),
    abortSignal: opts.abortSignal,
    ...(opts.purpose === undefined ? {} : { purpose: opts.purpose }),
    usageContext: {
      ...opts.usageContext,
      sessionId: opts.usageContext?.sessionId ?? ctx.sessionId,
    },
  };
}

/** 会话 LLM 请求组装器（对象命名空间，语义同 buildSessionLlmParams） */
export const SessionLlmRequestBuilder = {
  buildCompletionParams: buildSessionLlmParams,
};