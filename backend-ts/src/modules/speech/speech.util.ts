import { SPEECH_ERROR_CODES } from './speech-error-codes';
import type {
  ResolvedSpeechProvider,
  SpeechEngineRuntime,
} from './speech-engine.types';

/** 拼接供应商 API 地址与端点，兼容 apiUrl 末尾是否带 `/`。 */
export function joinSpeechUrl(apiUrl: string, endpoint: string): string {
  const base = (apiUrl || '').trim().replace(/\/+$/, '');
  const suffix = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  return `${base}${suffix}`;
}

export interface UpstreamFailure {
  httpStatus: number;
  code: string;
  message: string;
}

/**
 * 把上游 HTTP 状态映射为稳定的业务错误。
 *
 * 不转发上游响应体原文（可能包含账号/配额细节），只给出可操作提示；
 * 前端按 code 决定引导用户检查供应商密钥、余额还是模型名。
 */
export function mapUpstreamFailure(
  status: number,
  operation: 'transcribe' | 'synthesize',
): UpstreamFailure {
  const failedCode =
    operation === 'transcribe'
      ? SPEECH_ERROR_CODES.transcriptionFailed
      : SPEECH_ERROR_CODES.synthesisFailed;
  const operationLabel = operation === 'transcribe' ? '语音识别' : '语音合成';

  if (status === 401 || status === 403) {
    return {
      httpStatus: 502,
      code: SPEECH_ERROR_CODES.providerUnauthorized,
      message: `${operationLabel}供应商鉴权失败，请检查 API Key 是否正确。`,
    };
  }
  if (status === 402) {
    return {
      httpStatus: 402,
      code: SPEECH_ERROR_CODES.quotaExceeded,
      message: `${operationLabel}供应商余额或配额不足。`,
    };
  }
  if (status === 429) {
    return {
      httpStatus: 429,
      code: SPEECH_ERROR_CODES.rateLimited,
      message: `${operationLabel}请求过于频繁（或并发超限），请稍后再试。`,
    };
  }
  if (status === 400 || status === 413 || status === 415 || status === 422) {
    return {
      httpStatus: 400,
      code:
        operation === 'transcribe'
          ? SPEECH_ERROR_CODES.invalidAudio
          : SPEECH_ERROR_CODES.textRejected,
      message:
        operation === 'transcribe'
          ? '音频不被供应商接受，请检查格式或模型名。'
          : '文本不被供应商接受（可能为空或未通过内容审核），请检查文本或音色。',
    };
  }
  if (status === 404) {
    return {
      httpStatus: 502,
      code: failedCode,
      message: `${operationLabel}接口或模型不存在，请检查 API 地址与配置。`,
    };
  }
  if (status === 503) {
    return {
      httpStatus: 503,
      code: SPEECH_ERROR_CODES.serviceUnavailable,
      message: `${operationLabel}服务繁忙，请稍后重试。`,
    };
  }
  if (status === 408 || status === 504) {
    return {
      httpStatus: 504,
      code: failedCode,
      message: `${operationLabel}请求超时，请稍后再试。`,
    };
  }
  return {
    httpStatus: 502,
    code: failedCode,
    message: `${operationLabel}失败（供应商返回 ${status}）。`,
  };
}

/** 把供应商配置转成鉴权头；供应商自定义 headers 优先，Authorization 兜底。 */
export function providerAuthHeaders(
  provider: ResolvedSpeechProvider,
): Record<string, string> {
  return {
    ...(provider.headers ?? {}),
    Authorization: `Bearer ${provider.apiKey}`,
  };
}

export interface FetchWithTimeoutOptions extends RequestInit {
  timeoutMs: number;
  /** 外部取消信号（切换/停止朗读时）；与超时信号合并 */
  outerSignal?: AbortSignal;
}

/**
 * fetch + 超时 + 外部取消。
 *
 * 返回 Response；网络失败/超时会抛出 SpeechEngineError 语义的原始 Error，
 * 由调用方（引擎）决定如何映射（不同引擎文案不同）。
 */
export async function fetchWithTimeout(
  url: string,
  options: FetchWithTimeoutOptions,
): Promise<Response> {
  const { timeoutMs, outerSignal, ...init } = options;
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  let timedOut = false;

  if (outerSignal) {
    if (outerSignal.aborted) controller.abort();
    else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    const name = (error as { name?: string })?.name;
    if (timedOut) {
      const timeoutError = new Error('speech upstream timeout');
      timeoutError.name = 'SpeechTimeoutError';
      throw timeoutError;
    }
    if (name === 'AbortError') {
      const abortError = new Error('speech request aborted');
      abortError.name = 'SpeechAbortError';
      throw abortError;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener('abort', onOuterAbort);
  }
}

/** 引擎运行时配置读取辅助：字符串值去空白 */
export function configString(
  runtime: SpeechEngineRuntime,
  key: string,
): string {
  const value = runtime.config?.[key];
  return typeof value === 'string' ? value.trim() : '';
}

/** 引擎运行时配置读取辅助：数值（缺省/非法时返回 fallback） */
export function configNumber(
  runtime: SpeechEngineRuntime,
  key: string,
  fallback: number,
): number {
  const value = runtime.config?.[key];
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? num : fallback;
}
