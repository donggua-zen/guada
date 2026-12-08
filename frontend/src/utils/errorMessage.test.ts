import { describe, expect, it } from 'vitest'
import { extractApiErrorMessage, getErrorMessage } from './errorMessage'

/**
 * 后端 AllExceptionsFilter 会把 HttpException 的响应原样塞进 message 字段，
 * 因此 400 的真实原因在 message.message，而 message.error 只是 "Bad Request"。
 * 旧逻辑取 message.error，界面上就只剩 "Bad Request"（移动访问保存失败的症状）。
 */
describe('extractApiErrorMessage', () => {
  it('Nest 包装体：取 message.message，不退化为通用短语', () => {
    const body = {
      statusCode: 400,
      timestamp: '2026-12-08T12:00:00.000Z',
      path: '/api/v1/mobile-access/config',
      message: {
        message: '公网访问需要填写 SSH 服务器地址',
        error: 'Bad Request',
        statusCode: 400,
      },
    }
    expect(extractApiErrorMessage(body, '请求失败')).toBe('公网访问需要填写 SSH 服务器地址')
  })

  it('字符串消息：直接使用', () => {
    expect(extractApiErrorMessage({ message: '请填写 SSH 密码' }, '请求失败')).toBe('请填写 SSH 密码')
  })

  it('自定义业务体（message.error + code）：取 error 文案', () => {
    const body = { message: { error: '缺少 itemId', code: 'QUEUE_ITEM_NOT_FOUND' } }
    expect(extractApiErrorMessage(body, '请求失败')).toBe('缺少 itemId')
  })

  it('ValidationPipe 字段错误数组：拼接为可读文案', () => {
    const body = { message: ['port must be an integer', 'host should not be empty'] }
    expect(extractApiErrorMessage(body, '请求失败')).toBe(
      'port must be an integer; host should not be empty',
    )
  })

  it('顶层 error 为通用短语时忽略，落到 fallback', () => {
    expect(extractApiErrorMessage({ error: 'Bad Request' }, '请求失败')).toBe('请求失败')
  })

  it('顶层自定义 error：直接使用', () => {
    expect(extractApiErrorMessage({ error: 'source is required' }, '请求失败')).toBe(
      'source is required',
    )
  })

  it('detail 兜底', () => {
    expect(extractApiErrorMessage({ detail: '连接名称已存在' }, '请求失败')).toBe('连接名称已存在')
  })

  it('纯文本响应体：原样使用', () => {
    expect(extractApiErrorMessage('boom', '请求失败')).toBe('boom')
  })

  it('空/非法响应体：返回 fallback', () => {
    expect(extractApiErrorMessage(undefined, '请求失败')).toBe('请求失败')
    expect(extractApiErrorMessage(null, '请求失败')).toBe('请求失败')
    expect(extractApiErrorMessage({}, '请求失败')).toBe('请求失败')
  })
})

describe('getErrorMessage', () => {
  it('普通 Error：读 message', () => {
    expect(getErrorMessage(new Error('boom'))).toBe('boom')
  })

  it('字符串：原样返回', () => {
    expect(getErrorMessage('boom')).toBe('boom')
  })

  it('对象：序列化而非 [object Object]', () => {
    expect(getErrorMessage({ code: 'X' })).toBe('{"code":"X"}')
  })
})
