/// <reference types="jest" />

/**
 * 内容安全终止（上游 finish_reason=content_filter 等）在 AgentEngine 的收口语义。
 *
 * 约定：
 * - 回合以业务原因 content_filtered 收尾（不是 stop），并带 finish_reason=<原值> 的 error；
 * - 空正文：不落 assistant 消息（toMessage 返回 null），回合照常闭合；
 * - 半截正文：正文保留落库、照常展示，消息 metadata 保留上游原值；
 * - 含 tool_calls：工具不执行，由 closeToolPairing 补「未派发」桩保证配对完整；
 * - 正常 stop 不被误判。
 */
import { AgentEngine } from '../../src/modules/chat/agent-engine.service';
import { createAllMocks } from './helpers/mock-factories';

function makeEngine(mocks: ReturnType<typeof createAllMocks>) {
  return new AgentEngine(
    mocks.toolExecutor as any,
    mocks.llmService as any,
    {
      serial: jest.fn(async (_e: string, _p: unknown, fallback: () => unknown) => fallback()),
      parallel: jest.fn(async () => []),
    } as any,
  );
}

function appendedMessages(mocks: ReturnType<typeof createAllMocks>): any[] {
  return (mocks.sessionContext.appendMessages as jest.Mock).mock.calls.flatMap(
    (call) => call[0] ?? [],
  );
}

describe('AgentEngine - content_filter 终止', () => {
  it('零正文 + content_filter：不落 assistant 消息，turn_end 为 content_filtered 且带原始原因', async () => {
    const mocks = createAllMocks({
      llmChunks: [{ type: 'finish', finishReason: 'content_filter' } as any],
    });

    await makeEngine(mocks).run(mocks.sessionContext as any, { content: 'hi' });

    const turnEnd = mocks.publishedEvents.find((e) => e.type === 'turn_end') as any;
    expect(turnEnd).toBeDefined();
    expect(turnEnd.finishReason).toBe('content_filtered');
    expect(turnEnd.error).toContain('finish_reason=content_filter');

    // 空正文不成消息：只有 user 消息入库，没有任何 assistant/tool 消息
    const appended = appendedMessages(mocks);
    expect(appended.filter((m) => m.role !== 'user')).toHaveLength(0);
  });

  it('半截正文 + content_filter：正文保留落库，元数据留上游原值，回合以 content_filtered 收尾', async () => {
    const mocks = createAllMocks({
      llmChunks: [
        { type: 'block_start', index: 0, blockType: 'text' },
        { type: 'text_delta', index: 0, text: '被拦前半截' },
        { type: 'finish', finishReason: 'content_filter' },
      ] as any,
    });

    await makeEngine(mocks).run(mocks.sessionContext as any, { content: 'hi' });

    const turnEnd = mocks.publishedEvents.find((e) => e.type === 'turn_end') as any;
    expect(turnEnd.finishReason).toBe('content_filtered');
    expect(turnEnd.error).toContain('finish_reason=content_filter');

    const assistant = appendedMessages(mocks).find((m) => m.role === 'assistant');
    expect(assistant).toBeDefined();
    expect(assistant.metadata.finishReason).toBe('content_filter');
    const text = assistant.content.find((b: any) => b.type === 'text');
    expect(text?.text).toBe('被拦前半截');

    // 文本照常广播给前端展示
    expect(
      mocks.publishedEvents.some((e: any) => e.type === 'text_delta' && e.text === '被拦前半截'),
    ).toBe(true);
  });

  it('tool_call + content_filter：工具不执行，补「未派发」桩并保持配对完整', async () => {
    const mocks = createAllMocks({
      llmChunks: [
        { type: 'block_start', index: 0, blockType: 'tool-call' },
        {
          type: 'tool_call_delta',
          index: 0,
          toolCallId: 'call_1',
          name: 'tool_load',
          argumentsDelta: '{}',
        },
        {
          type: 'block_end',
          index: 0,
          block: {
            type: 'tool-call',
            toolCallId: 'call_1',
            name: 'tool_load',
            arguments: '{}',
            argumentsComplete: true,
          },
        },
        { type: 'finish', finishReason: 'content_filter' },
      ] as any,
    });

    await makeEngine(mocks).run(mocks.sessionContext as any, { content: 'hi' });

    // 副作用不发生
    expect((mocks.toolExecutor.executeBatch as jest.Mock).mock.calls).toHaveLength(0);

    const turnEnd = mocks.publishedEvents.find((e) => e.type === 'turn_end') as any;
    expect(turnEnd.finishReason).toBe('content_filtered');

    // 落库配对仍然完整：assistant(tool-call) + 合成 tool 消息（isError）
    const appended = appendedMessages(mocks);
    const assistant = appended.find((m) => m.role === 'assistant');
    const toolResult = appended.find((m) => m.role === 'tool');
    expect(assistant).toBeDefined();
    expect(assistant.metadata.finishReason).toBe('content_filter');
    expect(toolResult).toBeDefined();
    const resultBlock = toolResult.content.find((b: any) => b.type === 'tool-result');
    expect(resultBlock.toolCallId).toBe('call_1');
    expect(resultBlock.isError).toBe(true);
  });

  it('回归：正常 stop 仍以 stop 收尾且无 error', async () => {
    const mocks = createAllMocks({
      llmChunks: [
        { type: 'block_start', index: 0, blockType: 'text' },
        { type: 'text_delta', index: 0, text: '正常回答' },
        { type: 'finish', finishReason: 'stop' },
      ] as any,
    });

    await makeEngine(mocks).run(mocks.sessionContext as any, { content: 'hi' });

    const turnEnd = mocks.publishedEvents.find((e) => e.type === 'turn_end') as any;
    expect(turnEnd.finishReason).toBe('stop');
    expect(turnEnd.error).toBeUndefined();
  });
});
