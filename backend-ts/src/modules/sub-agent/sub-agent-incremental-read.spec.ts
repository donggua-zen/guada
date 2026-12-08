import { SubAgentManager } from "./sub-agent.manager";

/**
 * 子 Agent job_read 的**增量**语义（消息级游标）。
 *
 * 背景：主代理发补充指令后，子代理常只回一句「收到」。若读取语义是"当前最后一条"，
 * 上一次的完整回答会被这句「收到」从读取视角冲掉 —— 主代理等于白读一次。
 *
 * 契约：每次读取只交付**游标之后**的 assistant 正文；已交付的不重复；
 * 没有新内容时返回空且**不推进**游标；之后产生新内容仍能读到。
 *
 * 这些用例直接打桩 messageStore，绕开整条子会话运行管线，只验证切分/预算逻辑。
 */

type FakeMessage = {
  id: string;
  role: string;
  content: Array<{ type: string; text?: string; summary?: string }>;
};

function assistant(id: string, text: string): FakeMessage {
  return { id, role: "assistant", content: [{ type: "text", text }] };
}

function assistantReasoningOnly(id: string, summary: string): FakeMessage {
  return { id, role: "assistant", content: [{ type: "reasoning", summary }] };
}

function userMessage(id: string, text: string): FakeMessage {
  return { id, role: "user", content: [{ type: "text", text }] };
}

/** 造一个只实现 loadContext 的 manager（其余依赖不触达） */
function makeManager(messages: FakeMessage[]): SubAgentManager {
  const messageStore = {
    loadContext: async () => messages,
  };
  return new SubAgentManager(
    {} as any,
    { hasActiveStream: () => false } as any,
    { emit: () => {} } as any,
    {} as any,
    messageStore as any,
  );
}

const read = (manager: SubAgentManager, cursor: string | undefined, maxBytes = 64 * 1024) =>
  (manager as any).readSubAgentUnreadContent("sub-1", cursor, maxBytes) as Promise<{
    text: string;
    nextCursor?: string;
    truncated: boolean;
  }>;

describe("子 Agent job_read 的消息级增量语义", () => {
  it("首次读取交付全部含内容的 assistant 正文", async () => {
    const manager = makeManager([
      userMessage("u1", "任务"),
      assistant("a1", "正文A"),
      assistant("a2", "正文B"),
    ]);

    const result = await read(manager, undefined);

    expect(result.text).toBe("正文A\n\n---\n\n正文B");
    expect(result.nextCursor).toBe("a2");
  });

  it("核心场景：上一次回答不会被「收到」冲掉", async () => {
    // 第一轮：A + B
    const manager = makeManager([
      userMessage("u1", "任务"),
      assistant("a1", "正文A"),
      assistant("a2", "正文B"),
    ]);
    const first = await read(manager, undefined);
    expect(first.text).toContain("正文A");
    expect(first.text).toContain("正文B");
    expect(first.nextCursor).toBe("a2");

    // 主代理 job_send → 子代理只回「收到」
    const afterSend = makeManager([
      userMessage("u1", "任务"),
      assistant("a1", "正文A"),
      assistant("a2", "正文B"),
      userMessage("u2", "补充指令"),
      assistant("a3", "收到"),
    ]);
    const second = await read(afterSend, first.nextCursor);

    // 只拿到新增的「收到」，不重复 A/B，也不会把 A/B 覆盖掉
    expect(second.text).toBe("收到");
    expect(second.nextCursor).toBe("a3");
  });

  it("没有新内容时返回空，且不推进游标", async () => {
    const manager = makeManager([assistant("a1", "正文A")]);
    const result = await read(manager, "a1");

    expect(result.text).toBe("");
    expect(result.nextCursor).toBeUndefined();
  });

  it("空读之后再产生新内容，仍能读到", async () => {
    const manager = makeManager([assistant("a1", "正文A"), assistant("a2", "正文C")]);
    const result = await read(manager, "a1");

    expect(result.text).toBe("正文C");
    expect(result.nextCursor).toBe("a2");
  });

  it("只有一条未读消息时字节与旧实现一致（无分隔符）", async () => {
    const manager = makeManager([assistant("a1", "唯一回答")]);
    const result = await read(manager, undefined);

    expect(result.text).toBe("唯一回答");
  });

  it("游标指向的消息已不存在（历史被裁剪）→ 降级为全量未读，不漏内容", async () => {
    const manager = makeManager([assistant("a9", "新历史")]);
    const result = await read(manager, "a1-gone");

    expect(result.text).toBe("新历史");
    expect(result.nextCursor).toBe("a9");
  });

  it("纯 reasoning 消息不产出文本，也不推进游标", async () => {
    const manager = makeManager([
      assistant("a1", "正文A"),
      assistantReasoningOnly("a2", "只有思考"),
    ]);
    const result = await read(manager, undefined);

    expect(result.text).toBe("正文A");
    // a2 没有可交付正文，游标停在 a1；下次有正文时不会被跳过
    expect(result.nextCursor).toBe("a1");
  });

  it("超出单次预算时丢弃最早的段并说明，保留最新", async () => {
    const big = "x".repeat(2000);
    const manager = makeManager([
      assistant("a1", `OLD-${big}`),
      assistant("a2", "NEW-answer"),
    ]);

    const result = await read(manager, undefined, 1024);

    expect(result.text).toContain("NEW-answer");
    expect(result.text).not.toContain("OLD-");
    expect(result.text).toContain("1 earlier segment omitted");
    expect(result.truncated).toBe(true);
    expect(result.nextCursor).toBe("a2");
  });

  it("只剩一段仍超限时做尾部切片", async () => {
    const huge = `HEAD-${"y".repeat(5000)}-TAIL`;
    const manager = makeManager([assistant("a1", huge)]);

    const result = await read(manager, undefined, 1024);

    expect(result.text).toContain("-TAIL");
    expect(result.text).not.toContain("HEAD-");
    expect(result.truncated).toBe(true);
    expect(result.nextCursor).toBe("a1");
  });

  it("读取失败返回空而不是抛错（调用方降级为纯状态通知）", async () => {
    const messageStore = {
      loadContext: async () => {
        throw new Error("disk gone");
      },
    };
    const manager = new SubAgentManager(
      {} as any,
      { hasActiveStream: () => false } as any,
      { emit: () => {} } as any,
      {} as any,
      messageStore as any,
    );

    const result = await read(manager, undefined);

    expect(result.text).toBe("");
    expect(result.truncated).toBe(false);
  });
});

/**
 * 续聊回合的"最终答案"必须只看本轮（runFloor 之后），不能把上一轮正文当成本轮回复；
 * reasoning-only 消息也不是可交付正文，要跳过它继续找真正的 text。
 */
describe("子 Agent 续聊回合的结果读取（runFloor）", () => {
  const readResult = (manager: SubAgentManager, afterIndex: number) =>
    (manager as any).readSubAgentResult("sub-1", afterIndex) as Promise<{
      content: string;
      reasoningContent?: string;
    }>;

  it("floor 之前的历史回复不会被当成本轮回复", async () => {
    const manager = makeManager([
      userMessage("u1", "任务"),
      assistant("a1", "上一轮回答"),
    ]);

    const result = await readResult(manager, 2);

    expect(result.content).toBe("");
  });

  it("reasoning-only 消息不挡路：继续向前找真正正文", async () => {
    const manager = makeManager([
      assistant("a1", "上一轮回答"),
      userMessage("u2", "补充"),
      assistantReasoningOnly("a2", "本轮思考"),
      assistant("a3", "本轮回答"),
    ]);

    const result = await readResult(manager, 2);

    expect(result.content).toBe("本轮回答");
    expect(result.reasoningContent).toBeUndefined();
  });

  it("本轮只有 reasoning：返回 reasoning 兜底，不返回上一轮正文", async () => {
    const manager = makeManager([
      assistant("a1", "上一轮回答"),
      userMessage("u2", "补充"),
      assistantReasoningOnly("a3", "本轮思考"),
    ]);

    const result = await readResult(manager, 2);

    expect(result.content).toBe("");
    expect(result.reasoningContent).toBe("本轮思考");
  });
});
