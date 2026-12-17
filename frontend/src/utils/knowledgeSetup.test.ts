import { describe, expect, it } from 'vitest'
import { getEmbeddingSetupStatus } from './knowledgeSetup'
import type { KnowledgeProvider } from './knowledgeSetup'

/**
 * 嵌入模型配置状态
 *
 * 这里锁的是一条**语义变更**：没选模型不再算"缺配置"，而是「仅关键词」这个可用稳态。
 * 以前 `!modelId` 被无条件判成 configured（仓库里有模型时）——绿点却什么模型都没绑，
 * 导致"库看起来配好了但检索没有语义"这种难以自查的脏态。
 */

const provider = (over: Partial<KnowledgeProvider> = {}): KnowledgeProvider => ({
  id: 'p1',
  name: 'OpenAI',
  enabled: true,
  isActive: true,
  typeAvailable: true,
  protocolAvailable: true,
  models: [
    { id: 'p1:embed-a', modelName: 'embed-a', modelType: 'embedding', isActive: true },
    { id: 'p1:chat-a', modelName: 'chat-a', modelType: 'chat', isActive: true },
  ],
  ...over,
}) as KnowledgeProvider

describe('getEmbeddingSetupStatus', () => {
  it('库没选模型 → keyword-only（即使仓库里有模型）', () => {
    expect(getEmbeddingSetupStatus([provider()], '').status).toBe('keyword-only')
    expect(getEmbeddingSetupStatus([provider()], null).status).toBe('keyword-only')
    expect(getEmbeddingSetupStatus([provider()], undefined).status).toBe('keyword-only')
  })

  it('仓库里一个嵌入模型都没有 + 库没选 → 仍是 keyword-only（可用，不是错误）', () => {
    expect(getEmbeddingSetupStatus([], '').status).toBe('keyword-only')
    expect(getEmbeddingSetupStatus([provider({ models: [] })], '').status).toBe('keyword-only')
  })

  it('选了可用模型 → configured', () => {
    const out = getEmbeddingSetupStatus([provider()], 'p1:embed-a')
    expect(out.status).toBe('configured')
    expect(out.model?.modelName).toBe('embed-a')
  })

  it('选中的模型已停用/被删 → unavailable（检索会自动退回关键词）', () => {
    expect(getEmbeddingSetupStatus([provider()], 'p1:gone').status).toBe('unavailable')
    expect(
      getEmbeddingSetupStatus(
        [provider({ models: [{ id: 'p1:embed-a', modelName: 'embed-a', modelType: 'embedding', isActive: false } as never] })],
        'p1:embed-a',
      ).status,
    ).toBe('unavailable')
  })

  it('供应商被停用 → unavailable', () => {
    expect(
      getEmbeddingSetupStatus([provider({ enabled: false })], 'p1:embed-a').status,
    ).toBe('unavailable')
  })
})
