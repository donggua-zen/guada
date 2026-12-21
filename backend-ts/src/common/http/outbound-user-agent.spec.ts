import {
  GUADA_USER_AGENT,
  buildOutboundHeaders,
  buildSessionHeaders,
  mergeOutboundHeaders,
} from "./outbound-user-agent";

function userAgentKeys(headers: Record<string, string>): string[] {
  return Object.keys(headers).filter(
    (name) => name.toLowerCase() === "user-agent",
  );
}

describe("GUADA_USER_AGENT", () => {
  it("使用 product/version (comment) 的合法 UA 格式", () => {
    expect(GUADA_USER_AGENT).toMatch(
      /^GuaDa\/\S+ \(backend; \S+; \S+\)$/,
    );
  });
});

describe("buildOutboundHeaders", () => {
  it("默认注入 GuaDa UA", () => {
    const headers = buildOutboundHeaders();
    expect(headers["User-Agent"]).toBe(GUADA_USER_AGENT);
  });

  it("自定义 User-Agent 覆盖 GuaDa UA", () => {
    const headers = buildOutboundHeaders({ "User-Agent": "Custom/2.0" });
    expect(headers["User-Agent"]).toBe("Custom/2.0");
    expect(userAgentKeys(headers)).toHaveLength(1);
  });

  it("自定义小写 user-agent 同样覆盖，且不产生重复 UA 键", () => {
    const headers = buildOutboundHeaders({ "user-agent": "Custom/2.0" });
    expect(headers["user-agent"]).toBe("Custom/2.0");
    expect(headers["User-Agent"]).toBeUndefined();
    expect(userAgentKeys(headers)).toHaveLength(1);
  });

  it("大小写混写的 UA 名也能覆盖", () => {
    const headers = buildOutboundHeaders({ "USER-AGENT": "Custom/2.0" });
    expect(headers["USER-AGENT"]).toBe("Custom/2.0");
    expect(userAgentKeys(headers)).toHaveLength(1);
  });

  it("空串是显式覆盖（用于关闭默认 UA），不会回落 GuaDa UA", () => {
    const headers = buildOutboundHeaders({ "User-Agent": "" });
    expect(headers["User-Agent"]).toBe("");
    expect(userAgentKeys(headers)).toHaveLength(1);
  });

  it("其他自定义头与 base 头都保留，custom 优先于 base", () => {
    const headers = buildOutboundHeaders(
      {
        "X-Custom": "1",
        "x-api-key": "custom-key",
      },
      {
        "x-api-key": "base-key",
        "Content-Type": "application/json",
      },
    );

    expect(headers).toMatchObject({
      "X-Custom": "1",
      "x-api-key": "custom-key",
      "Content-Type": "application/json",
      "User-Agent": GUADA_USER_AGENT,
    });
    expect(Object.keys(headers)).toHaveLength(4);
  });
});

describe("buildSessionHeaders", () => {
  it("提供 sessionId 时同时生成 X-Session-Id 与 Session-Id（兼容直连 CPA），并去掉首尾空白", () => {
    expect(buildSessionHeaders(" session-abc-123 ")).toEqual({
      "X-Session-Id": "session-abc-123",
      "Session-Id": "session-abc-123",
    });
  });

  it("空值/未提供时不生成头", () => {
    expect(buildSessionHeaders(undefined)).toEqual({});
    expect(buildSessionHeaders(null)).toEqual({});
    expect(buildSessionHeaders("   ")).toEqual({});
  });

  it("包含非法字符或超长时不发送", () => {
    expect(buildSessionHeaders("bad session")).toEqual({});
    expect(buildSessionHeaders("x".repeat(129))).toEqual({});
  });
});

describe("mergeOutboundHeaders", () => {
  it("未提供 custom 时原样返回默认头", () => {
    expect(mergeOutboundHeaders({ A: "1" })).toEqual({ A: "1" });
  });

  it("同名头大小写不敏感地替换，保留 custom 的键名与顺序位置", () => {
    const merged = mergeOutboundHeaders(
      { "Content-Type": "application/json", "X-A": "1" },
      { "content-type": "text/plain" },
    );
    expect(merged["content-type"]).toBe("text/plain");
    expect(merged["Content-Type"]).toBeUndefined();
    expect(merged["X-A"]).toBe("1");
  });
});
