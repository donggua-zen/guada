import { getPreviewKind, isUnplayableMediaFile } from '@/composables/useHighlight'
import type { KBFile } from '@/stores/knowledgeBase'

/**
 * 知识库文件预览的**分流唯一入口**。
 *
 * ## 为什么不自己维护一份扩展名表
 *
 * 原先 `KBPreviewBody` 里有一份 49 项手写的 `TEXT_EXTS` + 6 项 `IMAGE_EXTS`，与后端
 * `file-parser` 的可解析集合、以及工作区预览的 `getPreviewKind` 三边口径互不一致
 * （典型例子：gif/webp 前端当图片预览、后端却按未知类型当文本解析）。这里改为复用
 * 工作区那份已经覆盖音视频/二进制/未知的判定表，只补知识库特有的两处语义。
 *
 * ## 与工作区判定的两处差异
 *
 * 1. **md 单独成一类**：`getPreviewKind` 把 `.md` 归在 `text`（因为工作区里它同时
 *    要有"渲染/源码"两态）。知识库要按 markdown 渲染，所以先拦下来。
 * 2. **unknown 与 unsupported 的出口不同**：`unknown`（docx/xlsx/无后缀）继续走
 *    `preview-text`（后端去重叠解析文本），`unsupported`（zip/exe/avi…）直接给文案。
 *
 * ## 一个必须记住的坑
 *
 * `getPreviewKind` 的入参是**带点**的后缀（`'.mp4'`），而 `KBFile.fileExtension`
 * 是**不带点**的（`'mp4'`）。不补点会让所有文件落 `unknown`，表现为"什么都不能预览"。
 */

export type KbPreviewKind =
  | 'pdf'
  | 'image'
  | 'audio'
  /** 预置：知识库当前没有视频入库路径（上传白名单与后端解析都未支持），
   *  这条分支等后端支持后即可生效，届时前端无需再改。 */
  | 'video'
  | 'markdown'
  | 'text'
  /** 确定不可预览（归档/可执行/解不了的媒体容器） */
  | 'unsupported'
  /** 后缀未知或缺失：交给 `preview-text` 兜底（docx/xlsx/无后缀等） */
  | 'fallback'

/** 去掉前导点、转小写（`KBFile.fileExtension` 不带点，外部数据可能带） */
export function normalizeExt(ext?: string | null): string {
  return (ext ?? '').trim().toLowerCase().replace(/^\./, '')
}

/** 该文件是否为 Markdown（决定外壳要不要显示「渲染 / 源码」切换） */
export function isMarkdownFile(file: KBFile | null | undefined): boolean {
  const ext = normalizeExt(file?.fileExtension)
  return ext === 'md' || ext === 'markdown'
}

/** 该文件是否为浏览器解不了的媒体容器（用于"无法播放"的专门文案） */
export function isUnplayableMedia(file: KBFile | null | undefined): boolean {
  const ext = normalizeExt(file?.fileExtension)
  return ext !== '' && isUnplayableMediaFile(`.${ext}`)
}

/**
 * 后端会解析成文本、因此**仍然可预览**的二进制格式。
 *
 * 工作区的 `getPreviewKind` 把它们归在 `unsupported`（那边根本无法读 Office 正文），
 * 但知识库后端会解析 docx（mammoth）与 xlsx（转 Markdown 表格）并把结果存进分块，
 * `preview-text` 能取到正文。若不在这里拦下，这两个格式会从"现在能看"
 * 退化成"该格式暂不支持预览"。
 */
const KB_TEXT_FALLBACK_EXTS = new Set(['docx', 'xlsx'])

/** 文件 → 预览形态 */
export function resolveKbPreviewKind(file: KBFile | null | undefined): KbPreviewKind {
  const ext = normalizeExt(file?.fileExtension)
  if (!ext) return 'fallback'
  if (ext === 'md' || ext === 'markdown') return 'markdown'
  if (KB_TEXT_FALLBACK_EXTS.has(ext)) return 'fallback'

  const kind = getPreviewKind(`.${ext}`)
  switch (kind) {
    case 'image':
      return 'image'
    case 'audio':
      return 'audio'
    case 'video':
      return 'video'
    case 'pdf':
      return 'pdf'
    case 'text':
      return 'text'
    case 'unsupported':
      return 'unsupported'
    default:
      // unknown：不做文件头嗅探（知识库原件都在服务端 raw 目录里，前端拿不到字节），
      // 直接交给 preview-text 兜底
      return 'fallback'
  }
}
