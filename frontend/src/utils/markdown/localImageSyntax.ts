/**
 * 恢复「带空格的本地图片路径」这一非标准写法。
 *
 * 按扩展名判断是否为图片（不依赖文件类型图标体系）。
 *
 * CommonMark 不允许图片目标里出现裸空格，于是 `![图](D:\my files\a.png)`
 * 会被解析成纯文本。这里只在「段落仅由一个文本节点构成、且该文本节点与源码
 * 逐字对应」的前提下尝试恢复——保证只救那些作者确实想写图片、且被误判的段落，
 * 不会把代码块里的示例文字误认成图片。
 *
 * 恢复时复用原文本节点的 position，因此块的 offset / 增量边界不受影响。
 */

import type { Root, RootContent, PhrasingContent } from 'mdast'

const IMAGE_EXTENSIONS = /\.(?:png|jpe?g|gif|webp|bmp|svg|avif|ico|tiff?|apng|jxl)$/iu

/** 目标是否是本地绝对/相对路径（而非 http/https、data: 等）。 */
function isLocalPath(target: string): boolean {
  return /^(?:\/(?!\/)|\.{1,2}\/|[a-z]:[\\/])/iu.test(target)
}

function isImagePath(target: string): boolean {
  return IMAGE_EXTENSIONS.test(target)
}

/**
 * 恢复不含歧义的、带空格本地图片段落。只改段落节点，不动 source 偏移。
 * @param root - 解析出的树，就地修改。
 * @param source - 原始源码，用于区分「作者写的语法」与「被转义的示例」。
 * @returns 同一个 root。
 */
export function recoverLocalImages(root: Root, source: string): Root {
  const visit = (node: Root | RootContent): void => {
    if (node.type === 'paragraph' && node.children.length === 1) {
      const [child] = node.children as [PhrasingContent]
      if (
        child.type === 'text'
        && child.position !== undefined
        && source.slice(child.position.start.offset, child.position.end.offset) === child.value
      ) {
        const pattern = /^!\[([^\]\n]*)\]\(((?:[^\n<>()[\]"']+))\)$/u
        const match = pattern.exec(child.value)
        if (match !== null) {
          const target = match[2] as string
          if (target.includes(' ') && isLocalPath(target) && isImagePath(target)) {
            node.children = [{ type: 'image', alt: match[1] as string, url: target, position: child.position }]
          }
        }
      }
    } else if ('children' in node) {
      for (const child of node.children) visit(child)
    }
  }
  visit(root)
  return root
}
