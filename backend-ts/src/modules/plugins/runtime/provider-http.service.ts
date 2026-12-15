/**
 * 插件 v6 的 provider HTTP 服务。
 *
 * 目的：让插件调用宿主已配置的供应商接口，但**不拿到 apiKey**。
 * 插件只给 providerId + 相对 path，宿主负责：
 * - 解析启用中的 provider；
 * - 合并 headers / Authorization；
 * - 拼接 base URL（OpenAI 兼容地址缺 /v1 时补上）；
 * - 超时、取消、响应体大小限制。
 *
 * 这是 v6 新接口，v5 的 `getProviderCredentials()` 仍保留给旧插件。
 */

export interface ProviderDescription {
  id: string;
  name: string;
  type: string;
  protocol: string;
  apiUrl: string;
  baseUrl: string;
  hasCredentials: boolean;
}

export interface ProviderHttpRequest {
  method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
  /** 相对路径，例如 `/images/generations`；不允许绝对 URL 或 `..`。 */
  path: string;
  headers?: Record<string, string>;
  body?: Buffer | string;
  contentType?: string;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  /** 覆盖 provider 的 apiUrl（插件配置里的 providerBaseUrl）。 */
  baseUrlOverride?: string;
}

export interface ProviderHttpResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: Buffer;
}

type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: Buffer | string;
    signal?: AbortSignal;
  },
) => Promise<{
  status: number;
  headers: { entries(): IterableIterator<[string, string]> };
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

interface ProviderStoreLike {
  getProvider(id: string): any | undefined;
  listEnabledProviders?(): any[];
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

export class ProviderHttpService {
  constructor(
    private readonly providerStore?: ProviderStoreLike,
    private readonly fetchImpl: FetchLike = ((...args: any[]) =>
      (globalThis.fetch as any)(...args)) as FetchLike,
  ) {}

  /** 启用中的 provider 列表，不含 apiKey；供插件设置页选择。 */
  listProviders(): ProviderDescription[] {
    const providers = this.providerStore?.listEnabledProviders?.() || [];
    return providers
      .filter((provider) => provider && provider.enabled !== false)
      .map((provider) => this.describeProvider(provider));
  }

  describe(providerId: string): ProviderDescription | null {
    const provider = this.resolveProvider(providerId);
    if (!provider) return null;
    return this.describeProvider(provider);
  }

  private describeProvider(provider: any): ProviderDescription {
    return {
      id: String(provider.id),
      name: String(provider.name || provider.id),
      type: String(provider.type || ""),
      protocol: String(provider.protocol || "openai"),
      apiUrl: String(provider.apiUrl || "").trim(),
      baseUrl: providerBaseUrl(provider),
      hasCredentials: Boolean(
        String(provider.apiUrl || "").trim() && String(provider.apiKey || "").trim(),
      ),
    };
  }

  async request(
    providerId: string,
    request: ProviderHttpRequest,
  ): Promise<ProviderHttpResponse> {
    const provider = this.resolveProvider(providerId);
    if (!provider) {
      throw new Error(
        `provider "${providerId}" is not available (missing, disabled, or incomplete credentials)`,
      );
    }

    const path = normalizePath(request.path);
    const base = normalizeBase(
      request.baseUrlOverride || providerBaseUrl(provider),
    );
    const url = joinUrl(base, path);
    const timeoutMs =
      Number.isFinite(Number(request.timeoutMs)) && Number(request.timeoutMs) > 0
        ? Number(request.timeoutMs)
        : DEFAULT_TIMEOUT_MS;
    const maxBytes =
      Number.isFinite(Number(request.maxBytes)) && Number(request.maxBytes) > 0
        ? Number(request.maxBytes)
        : DEFAULT_MAX_BYTES;

    const controller = new AbortController();
    const onAbort = () => controller.abort(request.signal?.reason);
    request.signal?.addEventListener("abort", onAbort, { once: true });
    if (request.signal?.aborted) controller.abort(request.signal.reason);
    const timer = setTimeout(() => controller.abort(new Error("provider request timeout")), timeoutMs);
    timer.unref?.();

    try {
      const headers: Record<string, string> = {
        Accept: "application/json",
        ...(provider.headers || {}),
        ...(request.headers || {}),
      };
      const apiKey = String(provider.apiKey || "").trim().replace(/^Bearer\s+/i, "");
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      if (request.contentType) headers["Content-Type"] = request.contentType;
      else if (typeof request.body === "string" && !headers["Content-Type"]) {
        headers["Content-Type"] = "application/json";
      }

      const response = await this.fetchImpl(url, {
        method: request.method,
        headers,
        body: request.body,
        signal: controller.signal,
      });
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.byteLength > maxBytes) {
        throw new Error(
          `provider response too large: ${buffer.byteLength} bytes (limit ${maxBytes})`,
        );
      }
      return {
        statusCode: response.status,
        headers: Object.fromEntries(response.headers.entries()),
        body: buffer,
      };
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
    }
  }

  private resolveProvider(providerId: string): any | null {
    const id = String(providerId || "").trim();
    if (!id || !this.providerStore) return null;
    const provider = this.providerStore.getProvider(id);
    if (!provider || provider.enabled === false) return null;
    const apiUrl = String(provider.apiUrl || "").trim();
    const apiKey = String(provider.apiKey || "").trim();
    if (!apiUrl || !apiKey) return null;
    return provider;
  }
}

function providerBaseUrl(provider: any): string {
  const apiUrl = normalizeBase(provider?.apiUrl);
  if (!apiUrl) return "";
  if (provider?.protocol === "openai" || provider?.protocol === "openai-response") {
    return apiUrl;
  }
  try {
    return new URL(apiUrl).origin;
  } catch {
    return apiUrl;
  }
}

function normalizeBase(raw: unknown): string {
  return String(raw || "").trim().replace(/\/+$/, "");
}

function normalizePath(raw: unknown): string {
  const value = String(raw || "").trim();
  if (!value) throw new Error("provider request path must not be empty");
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    throw new Error("provider request path must be relative, not an absolute URL");
  }
  const stripped = value.replace(/^\/+/, "");
  if (!stripped || stripped.includes("..")) {
    throw new Error(`invalid provider request path: ${value}`);
  }
  return `/${stripped}`;
}

function joinUrl(base: string, path: string): string {
  const root = /\/v1$/i.test(base) ? base : `${base}/v1`;
  return `${root}${path}`;
}

/** 未声明 `permissions: ["net"]` 的 v6 插件拿到的拒绝实现。 */
export class DeniedProviderHttpService extends ProviderHttpService {
  private deny(): never {
    throw new Error(
      'plugin manifest must declare permissions: ["net"] to use ctx.providerHttp',
    );
  }

  override listProviders(): ProviderDescription[] {
    this.deny();
  }

  override describe(): ProviderDescription | null {
    this.deny();
  }

  override async request(): Promise<ProviderHttpResponse> {
    this.deny();
  }
}
