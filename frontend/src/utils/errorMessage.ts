import { isAxiosError } from 'axios'
import { ApiError, AuthError } from './errors'

/**
 * 从服务端响应体中提取可展示的错误消息。
 *
 * 兼容多种历史/框架形态：
 * - 标准 Nest HttpException：`{ statusCode, message, error }`
 * - 旧 AllExceptionsFilter 二次包裹：`{ message: { message, error } }`
 * - ValidationPipe：`message` 为字符串数组
 * - 自定义异常：`{ error, code }` / `{ detail }`
 */
export function extractServerErrorMessage(data: unknown, depth = 0): string | undefined {
  if (depth > 3 || data == null) return undefined
  if (typeof data === 'string') return data.trim() || undefined
  if (Array.isArray(data)) {
    const parts = data
      .map((item) => extractServerErrorMessage(item, depth + 1))
      .filter((item): item is string => !!item)
    return parts.length ? parts.join('; ') : undefined
  }
  if (typeof data === 'object') {
    const obj = data as Record<string, unknown>
    return (
      extractServerErrorMessage(obj.message, depth + 1) ??
      extractServerErrorMessage(obj.error, depth + 1) ??
      extractServerErrorMessage(obj.detail, depth + 1)
    )
  }
  return undefined
}

/**
 * 从未知抛出值中提取可展示消息。
 *
 * strict 模式下 catch 变量为 unknown（useUnknownInCatchVariables），
 * 各处 `error.message` 读取统一收敛到本工具。
 *
 * 服务端消息的两个来源（按优先级）：
 * - ApiService 拦截器已把 response.data.message/error 提取进 ApiError.message，直接读 message 即可；
 * - 少数绕过拦截器的直连 axios 调用抛原生 AxiosError，这里补提 response.data。
 */
export function getErrorMessage(error: unknown): string {
  if (isAxiosError(error)) {
    return extractServerErrorMessage(error.response?.data) ?? error.message
  }
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  const fallback = String(error ?? '')
  return fallback === '[object Object]' ? JSON.stringify(error) : fallback
}

/**
 * 提取 API 错误的 HTTP 状态码（404/409 等分支判断用），非 API 错误返回 undefined。
 *
 * 拦截器产物 ApiError/AuthError 自带 statusCode；直连 axios 抛出的原生错误读 response.status。
 * NetworkError 无状态码（连接都没建立），正确地落到 undefined。
 */
export function getApiErrorStatus(error: unknown): number | undefined {
  if (error instanceof ApiError) return error.statusCode
  if (error instanceof AuthError) return error.statusCode
  if (isAxiosError(error)) return error.response?.status
  return undefined
}
