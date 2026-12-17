import { describe, expect, it } from 'vitest'
import { knowledgeBaseApi } from './knowledge-base.api'

/**
 * 按路径取原件的 URL 构造（Markdown 预览的 `<base href>`）
 *
 * 两个必须成立的约束：
 * 1. **目录分隔符不能被编码** —— 否则整串会变成一个文件名，浏览器拼出来的地址 404；
 * 2. 末尾恒带 `/` —— 它是 `<base href>` 的**目录**基准，少了斜杠相对路径会贴到上一级。
 */

const ctx = { baseURL: '/api/v1', _request: () => Promise.resolve() } as never

describe('getKBFileRawByPathUrl', () => {
  it('根目录：以 /files/raw/ 结尾', () => {
    expect(knowledgeBaseApi.getKBFileRawByPathUrl.call(ctx, 'kb1', '')).toBe(
      '/api/v1/knowledge-bases/kb1/files/raw/',
    )
    expect(knowledgeBaseApi.getKBFileRawByPathUrl.call(ctx, 'kb1', null)).toBe(
      '/api/v1/knowledge-bases/kb1/files/raw/',
    )
  })

  it('子目录：保留分隔符，末尾补斜杠', () => {
    expect(knowledgeBaseApi.getKBFileRawByPathUrl.call(ctx, 'kb1', 'docs/api')).toBe(
      '/api/v1/knowledge-bases/kb1/files/raw/docs/api/',
    )
  })

  it('逐段编码：中文/空格/井号被编码，分隔符不被编码', () => {
    expect(knowledgeBaseApi.getKBFileRawByPathUrl.call(ctx, 'kb1', '文档/a b#1.png')).toBe(
      `/api/v1/knowledge-bases/kb1/files/raw/${encodeURIComponent('文档')}/${encodeURIComponent('a b#1.png')}/`,
    )
  })

  it('Windows 形态与 ./ 段被归一', () => {
    expect(knowledgeBaseApi.getKBFileRawByPathUrl.call(ctx, 'kb1', 'docs\\img\\')).toBe(
      '/api/v1/knowledge-bases/kb1/files/raw/docs/img/',
    )
    expect(knowledgeBaseApi.getKBFileRawByPathUrl.call(ctx, 'kb1', './docs')).toBe(
      '/api/v1/knowledge-bases/kb1/files/raw/docs/',
    )
  })
})
