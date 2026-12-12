/**
 * 会话模型解析（单一数据源 = providers/*.yaml）
 *
 * 会话上下文初始化与只读查询（上下文窗口预算等）共用同一条解析链，
 * 保证两者对「这个会话用的是哪个模型」永远给出同一个答案。
 */
import { ModelNotResolvedError } from '../llm-core/model-not-resolved.error';
import type { ModelWithProvider } from '../llm-core/provider-file.store';

/** 解析所需的会话最小形状（不依赖完整 Session 类型） */
export interface SessionModelSource {
  id: string;
  /** 内存挂载的模型（bot 路径已 enrich）：存在即直接使用，不查 store */
  model?: ModelWithProvider | null;
  /** 会话自选模型 */
  modelId?: string | null;
  /** 智能体默认模型（老会话未绑定模型时的兜底） */
  agent?: { modelId?: string | null } | null;
}

/**
 * 解析会话使用的模型：内存挂载（bot 路径已 enrich）→ 会话自选 modelId → 智能体 modelId。
 *
 * 全部解析不到即抛 ModelNotResolvedError（fail-loud）——静默换用另一个模型
 * 会让模型、成本与行为在用户不知情时改变，比直接报错危险得多。
 */
export function resolveSessionModel(
  session: SessionModelSource,
  modelStore: { findModel(modelId: string): ModelWithProvider | undefined },
): ModelWithProvider {
  if (session.model) return session.model;

  const sessionModelId = session.modelId ?? undefined;
  if (sessionModelId) {
    const model = modelStore.findModel(sessionModelId);
    if (model) return model;
    throw new ModelNotResolvedError(session.id, sessionModelId);
  }

  // 老会话未绑定模型时回退智能体默认模型（角色级），不再有全局默认。
  const agentModelId = session.agent?.modelId ?? undefined;
  if (agentModelId) {
    const model = modelStore.findModel(agentModelId);
    if (model) return model;
    throw new ModelNotResolvedError(session.id, agentModelId);
  }

  throw new ModelNotResolvedError(session.id, null);
}
