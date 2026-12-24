import {
  APIConnectionError,
  APIConnectionTimeoutError,
} from "openai";
import { OpenAIAdapter } from "./openai.adapter";
import { insecureFetch } from "../utils/tls.util";
import { GUADA_USER_AGENT } from "../../../common/http/outbound-user-agent";
import {
  UpstreamNetworkError,
  UpstreamTimeoutError,
} from "../utils/upstream-errors";

describe("OpenAIAdapter error normalization", () => {
  let adapter: OpenAIAdapter;

  beforeEach(() => {
    adapter = new OpenAIAdapter({} as any);
    // handleError 会先写日志，单测里静音
    (adapter as any).logger = { error: jest.fn(), warn: jest.fn(), log: jest.fn() };
  });

  it("把连接超时归一化为 UpstreamTimeoutError（可重试）", () => {
    expect(() =>
      (adapter as any).handleError(new APIConnectionTimeoutError(), true),
    ).toThrow(UpstreamTimeoutError);
  });

  it("把连接失败归一化为 UpstreamNetworkError（可重试）", () => {
    expect(() =>
      (adapter as any).handleError(
        new APIConnectionError({ message: "Connection error." }),
        true,
      ),
    ).toThrow(UpstreamNetworkError);
  });
});

describe("OpenAIAdapter request compression wiring", () => {
  const adapter = new OpenAIAdapter({} as any);
  const baseConfig = {
    id: 'relay',
    type: 'guada-relay',
    apiUrl: 'https://relay.example.com/v1',
    apiKey: 'sk-test',
  };

  it.each(["gzip", "zstd"])(
    "requestCompression=%s 时注入压缩 fetch（与 insecureFetch 不同）",
    (encoding) => {
      const client: any = (adapter as any).createClient({
        ...baseConfig,
        requestCompression: encoding,
      });
      expect(client.fetch).not.toBe(insecureFetch);
      expect(typeof client.fetch).toBe('function');
    },
  );

  it("legacy requestCompression=true 仍按 gzip 注入压缩 fetch", () => {
    const client: any = (adapter as any).createClient({
      ...baseConfig,
      requestCompression: true,
    });
    expect(client.fetch).not.toBe(insecureFetch);
    expect(typeof client.fetch).toBe('function');
  });

  it("requestCompression 缺省/ false 时保持 insecureFetch", () => {
    const plain: any = (adapter as any).createClient(baseConfig);
    expect(plain.fetch).toBe(insecureFetch);
    const off: any = (adapter as any).createClient({
      ...baseConfig,
      requestCompression: false,
    });
    expect(off.fetch).toBe(insecureFetch);
  });
});

describe("OpenAIAdapter outbound user-agent wiring", () => {
  const adapter = new OpenAIAdapter({} as any);
  const baseConfig = {
    id: 'relay',
    type: 'guada-relay',
    apiUrl: 'https://relay.example.com/v1',
    apiKey: 'sk-test',
  };

  it("未配置自定义头时使用 GuaDa UA", () => {
    const client: any = (adapter as any).createClient(baseConfig);
    expect(client._options.defaultHeaders["User-Agent"]).toBe(
      GUADA_USER_AGENT,
    );
  });

  it("自定义头含 UA 时覆盖 GuaDa UA（大小写不敏感）", () => {
    const client: any = (adapter as any).createClient({
      ...baseConfig,
      headers: { "user-agent": "Custom/9.9" },
    });

    const headers = client._options.defaultHeaders;
    expect(headers["user-agent"]).toBe("Custom/9.9");
    expect(
      Object.keys(headers).filter(
        (name) => name.toLowerCase() === "user-agent",
      ),
    ).toHaveLength(1);
  });

  it("自定义非 UA 头与 GuaDa UA 共存", () => {
    const client: any = (adapter as any).createClient({
      ...baseConfig,
      headers: { "X-Relay-Token": "abc" },
    });

    expect(client._options.defaultHeaders).toMatchObject({
      "User-Agent": GUADA_USER_AGENT,
      "X-Relay-Token": "abc",
    });
  });
});
