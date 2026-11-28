import { AskService } from "./ask.service";
import { InteractionWaitService } from "./interaction-wait.service";
import { sudoPasswordMemory } from "./sudo-password-memory";
import type { AskAnswerItem, AskRequestedEvent, AskResolvedEvent, AskSession } from "../types/ask.types";
import { AskDeniedError } from "../types/ask.types";

/**
 * AskService.requestSudoPassword：
 * - 卡片形态（password 输入 / secret / rememberLabel）
 * - 密码原样返回、不 trim
 * - 审计脱敏为 ********
 * - 拒绝 / 空答案 → AskDeniedError
 * - 「本轮内记住」只进内存，下一次直接复用、不建卡
 */
describe("AskService requestSudoPassword", () => {
  let service: AskService;
  let wait: InteractionWaitService;

  beforeEach(() => {
    wait = new InteractionWaitService();
    service = new AskService(wait);
    sudoPasswordMemory.clear();
  });

  afterEach(() => {
    sudoPasswordMemory.clear();
  });

  interface FakeSession extends AskSession {
    published: Array<AskRequestedEvent | AskResolvedEvent>;
    asked: any[];
    answered: any[];
  }

  function makeSession(): FakeSession {
    const session: FakeSession = {
      sessionId: "s1",
      published: [],
      asked: [],
      answered: [],
      async appendAskAsked(data: any) {
        session.asked.push(data);
      },
      async appendAskAnswered(data: any) {
        session.answered.push(data);
      },
      async publishStream(chunk: AskRequestedEvent | AskResolvedEvent) {
        session.published.push(chunk);
      },
    };
    return session;
  }

  async function waitForRequestId(session: FakeSession, skip = 0): Promise<string> {
    for (let i = 0; i < 100; i++) {
      const events = session.published.filter((e) => e.type === "ask_requested") as AskRequestedEvent[];
      if (events.length > skip) return events[skip].requestId;
      await new Promise((r) => setTimeout(r, 0));
    }
    throw new Error("ask_requested was not published");
  }

  function answer(requestId: string, answers: AskAnswerItem[]) {
    if (!wait.resolveAnswers("s1", requestId, answers)) {
      throw new Error("no pending waiter");
    }
  }

  it("生成 password 卡（secret/掩码/rememberLabel），密码原样返回并脱敏审计", async () => {
    const session = makeSession();
    const promise = service.requestSudoPassword(session, {
      connectionName: "prod",
      command: "sudo systemctl restart nginx",
      prompt: "[sudo] password for deploy:",
    });

    const requestId = await waitForRequestId(session);
    const requested = session.published.find((e) => e.type === "ask_requested") as AskRequestedEvent;

    expect(requested.cardKind).toBe("sudo-password");
    expect(requested.title).toContain("sudo");
    const q = requested.questions[0];
    expect(q.inputType).toBe("password");
    expect(q.rememberLabel).toBeTruthy();
    expect(q.options.map((o) => o.label)).toContain("拒绝");
    expect(q.detail).toContain("prod");
    expect(q.detail).toContain("sudo systemctl restart nginx");
    expect(q.detail).toContain("[sudo] password for deploy:");

    answer(requestId, [{ id: "sudo-password", selected: [], custom: "  p@ss word  " }]);
    await expect(promise).resolves.toBe("  p@ss word  ");

    // 审计：明文不落库
    expect(session.answered).toHaveLength(1);
    expect(session.answered[0].answers[0].custom).toBe("********");
  });

  it("拒绝 → AskDeniedError('rejected')，不写密码缓存", async () => {
    const session = makeSession();
    const promise = service.requestSudoPassword(session, {
      connectionName: "prod",
      command: "sudo id",
    });
    const requestId = await waitForRequestId(session);
    answer(requestId, [{ id: "sudo-password", selected: ["拒绝"] }]);

    await expect(promise).rejects.toBeInstanceOf(AskDeniedError);
    await expect(promise).rejects.toMatchObject({ outcome: "rejected" });
    expect(sudoPasswordMemory.take("s1", "prod")).toBeNull();
  });

  it("空答案（未输入密码）→ 拒绝", async () => {
    const session = makeSession();
    const promise = service.requestSudoPassword(session, {
      connectionName: "prod",
      command: "sudo id",
    });
    const requestId = await waitForRequestId(session);
    answer(requestId, [{ id: "sudo-password", selected: [] }]);

    await expect(promise).rejects.toBeInstanceOf(AskDeniedError);
  });

  it("勾选 remember → 下一次同连接直接复用，不再建卡", async () => {
    const session = makeSession();
    const first = service.requestSudoPassword(session, {
      connectionName: "prod",
      command: "sudo id",
    });
    const requestId = await waitForRequestId(session);
    answer(requestId, [{ id: "sudo-password", selected: [], custom: "pw-1", remember: true }]);
    await expect(first).resolves.toBe("pw-1");

    // 第二次：命中内存缓存，不产生新的 ask_requested
    await expect(
      service.requestSudoPassword(session, { connectionName: "prod", command: "sudo id" }),
    ).resolves.toBe("pw-1");
    expect(session.published.filter((e) => e.type === "ask_requested")).toHaveLength(1);

    // 不同连接不串用密码
    const other = service.requestSudoPassword(session, {
      connectionName: "staging",
      command: "sudo id",
    });
    const otherRequestId = await waitForRequestId(session, 1);
    expect(otherRequestId).toBeTruthy();
    answer(otherRequestId, [{ id: "sudo-password", selected: ["拒绝"] }]);
    await expect(other).rejects.toBeInstanceOf(AskDeniedError);
  });
});
