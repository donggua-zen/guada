import type { KBFile } from '@/stores/knowledgeBase'
import type { KbTreeNode } from '@/stores/kbTree'

/**
 * **调试用**：文件列表各状态的样例节点。
 *
 * 用途：在不真的上传/处理一堆文件的前提下，一次性看到列表里
 * 「排队 / 处理中（各阶段）/ 完成 / 旧分块方案 / 失败」分别长什么样。
 *
 * 只在开发环境通过 KBTreePanel 工具条的调试按钮注入，生产构建不会出现。
 * 这些节点的 id 带统一前缀，便于一键移除、也不会与真实条目冲突。
 */

/** 所有样例节点的 id 前缀（用于移除） */
export const DEBUG_NODE_PREFIX = 'debug-status-'

/** 后端 processFile 的进度台阶（见 kb-file.service）：解析 2~80、分块 82、向量化 88~93、落库 95、完成 100 */
const STAGES: Array<{ label: string; status: KBFile['processingStatus']; progress: number; step: string }> = [
  { label: '排队中', status: 'pending', progress: 0, step: '等待处理...' },
  { label: '解析中', status: 'processing', progress: 5, step: '正在解析文件...' },
  { label: '解析完成', status: 'processing', progress: 25, step: '文件解析完成' },
  { label: '分块中', status: 'processing', progress: 82, step: '正在文本分块...' },
  { label: '向量化', status: 'processing', progress: 88, step: '向量化 1/3' },
  { label: '写入索引', status: 'processing', progress: 95, step: '正在写入分块...' },
  { label: '已完成', status: 'completed', progress: 100, step: '处理完成' },
  { label: '失败', status: 'failed', progress: 0, step: '处理失败' },
]

function makeFile(
  index: number,
  over: Partial<KBFile> & { displayName: string },
): KBFile {
  return {
    id: `${DEBUG_NODE_PREFIX}${index}`,
    knowledgeBaseId: 'debug',
    fileName: over.displayName,
    fileSize: 1024 * (index + 1),
    fileType: 'text',
    fileExtension: 'md',
    contentHash: '',
    relativePath: over.displayName,
    parentFolderId: null,
    isDirectory: false,
    processingStatus: 'completed',
    progressPercentage: 100,
    currentStep: null,
    errorMessage: null,
    totalChunks: 12,
    totalTokens: 3400,
    uploadedAt: '2026-01-01T00:00:00.000Z',
    processedAt: null,
    ...over,
  } as KBFile
}

/** 生成全部状态样例（顺序即展示顺序） */
export function buildStatusFixtureNodes(): KbTreeNode[] {
  const nodes: KbTreeNode[] = []

  STAGES.forEach((stage, i) => {
    nodes.push({
      id: `${DEBUG_NODE_PREFIX}${i}`,
      file: makeFile(i, {
        displayName: `[${stage.label}] 阶段样例.md`,
        processingStatus: stage.status,
        progressPercentage: stage.progress,
        currentStep: stage.step,
        errorMessage: stage.status === 'failed' ? '解析失败：文件编码无法识别（样例）' : null,
        processedAt: stage.status === 'completed' ? '2026-01-01T00:10:00.000Z' : null,
      }),
      children: [],
      loaded: true,
      truncated: false,
    })
  })

  // 完成但分块方案过旧（列表里显示"旧分块方案"提示）
  nodes.push({
    id: `${DEBUG_NODE_PREFIX}outdated`,
    file: makeFile(90, {
      displayName: '[旧分块方案] 需要重处理.md',
      processingStatus: 'completed',
      chunkStrategy: 'token',
      chunkStrategyOutdated: true,
    }),
    children: [],
    loaded: true,
    truncated: false,
  })

  // 完成但 0 分块（空文档）：验证 0 值不会被当成异常显示
  nodes.push({
    id: `${DEBUG_NODE_PREFIX}empty`,
    file: makeFile(91, {
      displayName: '[空文档] 0 分块.md',
      processingStatus: 'completed',
      totalChunks: 0,
      totalTokens: 0,
    }),
    children: [],
    loaded: true,
    truncated: false,
  })

  return nodes
}
