import { DeniedProviderHttpService, ProviderHttpService } from "./provider-http.service";

function makeStore(overrides: any = {}) {
  const provider = {
    id: "p1",
    name: "Provider 1",
    type: "openai",
    protocol: "openai",
    apiUrl: "https://api.example.test",
    apiKey: "sk-secret",
    enabled: true,
    headers: { "X-Provider": "yes" },
    ...overrides,
  };
  return {
    getProvider: (id: string) => (id === provider.id ? provider : undefined),
    listEnabledProviders: () => [provider],
    provider,
  };
}

function response(body: string, status = 200, headers: Array<[string, string]> = []) {
  return {
    status,
    headers: {
      entries: () => headers[Symbol.iterator](),
    },
    arrayBuffer: async () => {
      const buffer = Buffer.from(body);
      return buffer.buffer.slice(
        buffer.byteOffset,
        buffer.byteOffset + buffer.byteLength,
      );
    },
  };
}

describe("ProviderHttpService", () => {
  it("describes a provider without exposing the key", () => {
    const store = makeStore();
    const service = new ProviderHttpService(store as any);

    const info = service.describe("p1");
    expect(info).toEqual({
      id: "p1",
      name: "Provider 1",
      type: "openai",
      protocol: "openai",
      apiUrl: "https://api.example.test",
      baseUrl: "https://api.example.test",
      hasCredentials: true,
    });
    expect(JSON.stringify(info)).not.toContain("sk-secret");
  });

  it("lists enabled providers without exposing keys", () => {
    const service = new ProviderHttpService(makeStore() as any);
    const list = service.listProviders();
    expect(list).toEqual([
      {
        id: "p1",
        name: "Provider 1",
        type: "openai",
        protocol: "openai",
        apiUrl: "https://api.example.test",
        baseUrl: "https://api.example.test",
        hasCredentials: true,
      },
    ]);
    expect(JSON.stringify(list)).not.toContain("sk-secret");
  });

  it("skips disabled providers in listProviders", () => {
    const service = new ProviderHttpService(makeStore({ enabled: false }) as any);
    expect(service.listProviders()).toEqual([]);
  });

  it("denies listProviders without net permission", () => {
    expect(() => new DeniedProviderHttpService().listProviders()).toThrow(/permissions/);
  });

  it("returns null for disabled or missing providers", () => {
    const disabled = makeStore({ enabled: false });
    expect(new ProviderHttpService(disabled as any).describe("p1")).toBeNull();
    expect(new ProviderHttpService(makeStore() as any).describe("missing")).toBeNull();
  });

  it("adds /v1, auth header, provider headers, and sends the relative path", async () => {
    const store = makeStore();
    const calls: any[] = [];
    const service = new ProviderHttpService(store as any, (async (url, init) => {
      calls.push({ url, init });
      return response(JSON.stringify({ data: [] }), 200, [
        ["content-type", "application/json"],
      ]);
    }) as any);

    const result = await service.request("p1", {
      method: "POST",
      path: "/images/generations",
      body: JSON.stringify({ prompt: "cat" }),
      contentType: "application/json",
      timeoutMs: 1000,
    });

    expect(calls[0].url).toBe("https://api.example.test/v1/images/generations");
    expect(calls[0].init.headers).toEqual(
      expect.objectContaining({
        Authorization: "Bearer sk-secret",
        "X-Provider": "yes",
        "Content-Type": "application/json",
      }),
    );
    expect(result.statusCode).toBe(200);
    expect(result.body.toString("utf8")).toContain("data");
  });

  it("honors baseUrlOverride and does not append /v1 twice", async () => {
    const calls: string[] = [];
    const service = new ProviderHttpService(makeStore() as any, (async (url) => {
      calls.push(url);
      return response("{}", 200);
    }) as any);

    await service.request("p1", {
      method: "GET",
      path: "/models",
      baseUrlOverride: "https://relay.test/v1/",
    });

    expect(calls[0]).toBe("https://relay.test/v1/models");
  });

  it("rejects absolute URLs and path traversal", async () => {
    const service = new ProviderHttpService(makeStore() as any, (async () =>
      response("{}")) as any);

    await expect(
      service.request("p1", { method: "GET", path: "https://evil.test/x" }),
    ).rejects.toThrow(/relative/);
    await expect(
      service.request("p1", { method: "GET", path: "../secret" }),
    ).rejects.toThrow(/invalid/);
  });

  it("enforces the response size limit", async () => {
    const service = new ProviderHttpService(makeStore() as any, (async () =>
      response("0123456789", 200)) as any);

    await expect(
      service.request("p1", { method: "GET", path: "/models", maxBytes: 5 }),
    ).rejects.toThrow(/too large/);
  });
});
