import { EventEmitter } from "events";
import { RelayMux, type RelayStream } from "./relay-mux";
import {
  RelayFrameType,
  buildRelayPublicUrl,
  buildRelayTunnelUrl,
  decodeRelayFrame,
  encodeRelayDataFrame,
  encodeRelayEndFrame,
  encodeRelayResetFrame,
  encodeRelayWindowFrame,
  normalizeRelayServerUrl,
  parseRelayToken,
  type DecodedRelayFrame,
} from "./relay-protocol";

class FakeWs extends EventEmitter {
  readyState = 1;
  sent: Buffer[] = [];

  send(data: Buffer, _options: unknown, callback?: (err?: Error) => void): boolean {
    this.sent.push(Buffer.from(data));
    setImmediate(() => callback?.());
    return true;
  }
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function framesOf(ws: FakeWs, type?: RelayFrameType, streamId?: number): DecodedRelayFrame[] {
  const result: DecodedRelayFrame[] = [];
  for (const buffer of ws.sent) {
    const frame = decodeRelayFrame(buffer);
    if (!frame) continue;
    if (type !== undefined && frame.type !== type) continue;
    if (streamId !== undefined && frame.streamId !== streamId) continue;
    result.push(frame);
  }
  return result;
}

function readAll(stream: RelayStream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
}

describe("relay-protocol helpers", () => {
  const ws = new FakeWs();

  it("帧编解码往返一致", () => {
    const dataFrame = decodeRelayFrame(encodeRelayDataFrame(7, Buffer.from("abc")));
    expect(dataFrame).toMatchObject({ type: RelayFrameType.Data, streamId: 7 });
    expect(dataFrame?.payload.toString()).toBe("abc");

    const endFrame = decodeRelayFrame(encodeRelayEndFrame(9));
    expect(endFrame).toMatchObject({ type: RelayFrameType.End, streamId: 9 });

    const resetFrame = decodeRelayFrame(encodeRelayResetFrame(11, "boom"));
    expect(resetFrame?.type).toBe(RelayFrameType.Reset);
    expect(resetFrame?.payload.toString()).toBe("boom");

    const windowFrame = decodeRelayFrame(encodeRelayWindowFrame(13, 4096));
    expect(windowFrame?.type).toBe(RelayFrameType.Window);
    expect(windowFrame?.payload.readUInt32BE(0)).toBe(4096);

    expect(decodeRelayFrame(Buffer.from([1, 2, 3]))).toBeNull();
    expect(() => encodeRelayDataFrame(0 as any, Buffer.alloc(0))).toThrow();
    expect(decodeRelayFrame(Buffer.from([1, 0, 0, 0, 0]))).toBeNull();
  });

  it("解析客户端令牌", () => {
    expect(parseRelayToken("mac-01.secret-value")).toEqual({
      clientId: "mac-01",
      secret: "secret-value",
    });
    expect(parseRelayToken("invalid")).toBeNull();
    expect(parseRelayToken(".secret")).toBeNull();
    expect(parseRelayToken("UPPER.secret")).toBeNull();
    expect(parseRelayToken("mac-01.")).toBeNull();
  });

  it("规范化 relay 地址并推导隧道与公网 URL", () => {
    expect(normalizeRelayServerUrl("https://relay.example.com/__relay/tunnel")).toBe(
      "https://relay.example.com",
    );
    expect(normalizeRelayServerUrl("ftp://relay.example.com")).toBeNull();
    expect(normalizeRelayServerUrl("not-a-url")).toBeNull();

    expect(buildRelayTunnelUrl("https://relay.example.com")).toBe(
      "wss://relay.example.com/__relay/tunnel",
    );
    expect(buildRelayTunnelUrl("http://127.0.0.1:8787/")).toBe(
      "ws://127.0.0.1:8787/__relay/tunnel",
    );
    expect(buildRelayTunnelUrl("wss://relay.example.com")).toBe(
      "wss://relay.example.com/__relay/tunnel",
    );
    expect(buildRelayPublicUrl("wss://relay.example.com")).toBe("https://relay.example.com/");
    expect(buildRelayPublicUrl("ws://127.0.0.1:8787")).toBe("http://127.0.0.1:8787/");
  });

  it("FakeWs 初始状态正常", () => {
    expect(ws.readyState).toBe(1);
  });
});

describe("RelayMux", () => {
  it("未知 streamId 的首个 DATA 创建流，END 结束可读端", async () => {
    const ws = new FakeWs();
    const streams: RelayStream[] = [];
    const mux = new RelayMux(ws as any, {
      initialWindowBytes: 1024,
      onStream: (stream) => streams.push(stream),
    });

    mux.handleBinary(encodeRelayDataFrame(1, Buffer.from("hello ")));
    expect(streams).toHaveLength(1);
    expect(streams[0].id).toBe(1);
    const reading = readAll(streams[0]);
    mux.handleBinary(encodeRelayDataFrame(1, Buffer.from("world")));
    mux.handleBinary(encodeRelayEndFrame(1));
    await expect(reading).resolves.toEqual(Buffer.from("hello world"));
    // 消费后应回 WINDOW 额度
    await tick();
    expect(framesOf(ws, RelayFrameType.Window, 1).length).toBeGreaterThan(0);
  });

  it("超过初始窗口的数据触发流控违规 RESET", async () => {
    const ws = new FakeWs();
    const streams: RelayStream[] = [];
    const mux = new RelayMux(ws as any, {
      initialWindowBytes: 4,
      onStream: (stream) => streams.push(stream),
    });
    const errors: Error[] = [];
    streams.length = 0;
    mux.handleBinary(encodeRelayDataFrame(3, Buffer.alloc(0))); // 空 DATA 不建流
    expect(streams).toHaveLength(0);

    mux.handleBinary(encodeRelayDataFrame(3, Buffer.alloc(4, 1)));
    expect(streams).toHaveLength(1);
    streams[0].on("error", (err: Error) => errors.push(err));
    mux.handleBinary(encodeRelayDataFrame(3, Buffer.alloc(5, 2)));
    await tick();
    expect(errors.length).toBe(1);
    expect(errors[0].message).toMatch(/flow control/);
    const resets = framesOf(ws, RelayFrameType.Reset, 3);
    expect(resets.length).toBe(1);
    expect(resets[0].payload.toString()).toMatch(/flow control/);
  });

  it("写入按发送窗口分片并等待 WINDOW 额度", async () => {
    const ws = new FakeWs();
    const streams: RelayStream[] = [];
    const mux = new RelayMux(ws as any, {
      initialWindowBytes: 4,
      maxFrameBytes: 4,
      onStream: (stream) => streams.push(stream),
    });
    mux.handleBinary(encodeRelayDataFrame(5, Buffer.from("x")));
    const stream = streams[0];
    stream.resume(); // 消费入站数据

    let written = false;
    const writeDone = new Promise<void>((resolve, reject) => {
      stream.write(Buffer.from("abcdefgh"), (err) => {
        if (err) reject(err);
        else {
          written = true;
          resolve();
        }
      });
    });
    await tick();
    await tick();
    expect(written).toBe(false);
    const firstFrames = framesOf(ws, RelayFrameType.Data, 5).filter(
      (f) => f.payload.toString() !== "x",
    );
    expect(firstFrames.map((f) => f.payload.toString())).toEqual(["abcd"]);

    mux.handleBinary(encodeRelayWindowFrame(5, 4));
    await writeDone;
    const allFrames = framesOf(ws, RelayFrameType.Data, 5).filter(
      (f) => f.payload.toString() !== "x",
    );
    expect(allFrames.map((f) => f.payload.toString())).toEqual(["abcd", "efgh"]);
  });

  it("stream.end 发送 END，reset 发送 RESET 并销毁流", async () => {
    const ws = new FakeWs();
    const streams: RelayStream[] = [];
    const mux = new RelayMux(ws as any, {
      initialWindowBytes: 1024,
      onStream: (stream) => streams.push(stream),
    });
    mux.handleBinary(encodeRelayDataFrame(7, Buffer.from("a")));
    const stream = streams[0];
    stream.resume();
    stream.end();
    await tick();
    await tick();
    expect(framesOf(ws, RelayFrameType.End, 7)).toHaveLength(1);

    stream.reset("test reset");
    await tick();
    expect(framesOf(ws, RelayFrameType.Reset, 7).length).toBeGreaterThanOrEqual(1);
    expect(stream.destroyed).toBe(true);
  });

  it("收到 RESET 会销毁对端流", async () => {
    const ws = new FakeWs();
    const streams: RelayStream[] = [];
    const mux = new RelayMux(ws as any, {
      initialWindowBytes: 1024,
      onStream: (stream) => streams.push(stream),
    });
    mux.handleBinary(encodeRelayDataFrame(9, Buffer.from("data")));
    const stream = streams[0];
    const errors: Error[] = [];
    stream.on("error", (err: Error) => errors.push(err));
    mux.handleBinary(encodeRelayResetFrame(9, "peer aborted"));
    await tick();
    expect(stream.destroyed).toBe(true);
    expect(errors[0]?.message).toContain("peer aborted");
  });
});

describe("RelayStream 生命周期回收", () => {
  it("连续超过 maxStreams 的短连接：消费并双向结束后流从流表回收", async () => {
    const ws = new FakeWs();
    let created = 0;
    const mux = new RelayMux(ws as any, {
      initialWindowBytes: 65536,
      maxStreams: 8,
      onStream: (stream: RelayStream) => {
        created++;
        stream.on("end", () => stream.end());
        stream.resume();
      },
    });
    try {
      for (let round = 0; round < 4; round++) {
        for (let j = 1; j <= 10; j++) {
          const id = round * 20 + j * 2 - 1;
          mux.handleBinary(encodeRelayDataFrame(id, Buffer.from("hello")));
          mux.handleBinary(encodeRelayEndFrame(id));
        }
        // 并发 10 > maxStreams 8：前 8 条创建并双向结束，清理后剩余 2 条应仍能创建
        expect(created).toBeGreaterThanOrEqual(Math.min(8, (round + 1) * 10));
        await new Promise((resolve) => setTimeout(resolve, 280));
        // 清理后所有已结束流都从 Map 移除；若有被拒残留下的流也算泄漏
        expect(((mux as any).streams as Map<number, unknown>).size).toBeLessThanOrEqual(8);
        expect(((mux as any).streams as Map<number, unknown>).size).toBeLessThan((round + 1) * 10);
        // 真正验证不攒流：顺序发一批短连接并等待清理，每轮 0 残留
        for (let k = 0; k < 5; k++) {
          const sid = 500 + round * 10 + k * 2 + 1;
          mux.handleBinary(encodeRelayDataFrame(sid, Buffer.from("s")));
          mux.handleBinary(encodeRelayEndFrame(sid));
        }
        await new Promise((resolve) => setTimeout(resolve, 280));
        expect(((mux as any).streams as Map<number, unknown>).size).toBe(0);
      }
      expect(created).toBeGreaterThanOrEqual(20);
    } finally {
      mux.destroy("test done");
    }
  });

  it("半开流在配置了空闲超时后会被自动清理", async () => {
    const ws = new FakeWs();
    const mux = new RelayMux(ws as any, {
      initialWindowBytes: 65536,
      streamIdleTimeoutMs: 40,
      onStream: () => undefined,
    });
    try {
      mux.handleBinary(encodeRelayDataFrame(1, Buffer.from("stuck")));
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(((mux as any).streams as Map<number, unknown>).size).toBe(0);
      expect(framesOf(ws, RelayFrameType.Reset, 1).length).toBe(1);
    } finally {
      mux.destroy("test done");
    }
  });
});
