import type { Message } from '../../src/common/types/conversation.types';
import {
  TIME_CONTEXT_REFRESH_MS,
  findLatestTimeReading,
  formatElapsed,
  formatTimestamp,
  isTimeReading,
  latestMessageAt,
  readingAt,
  resolveTimeZone,
  createTimeContextReminderProvider,
} from '../../src/modules/plugins/builtins/time-reminder';

const T = Date.UTC(2026, 11, 6, 10, 30, 5); // 2026-12-06T10:30:05Z

function userMessage(createdAt: number): Message {
  return {
    id: `u-${createdAt}`,
    role: 'user',
    kind: 'user',
    source: { kind: 'user' },
    metadata: {},
    content: [{ type: 'text', text: 'hi' }],
    createdAt,
  } as Message;
}

function reading(sampledAt: number): Message {
  return {
    id: `tc-${sampledAt}`,
    role: 'user',
    kind: 'model',
    source: { kind: 'plugin', plugin: 'time' },
    metadata: { timeContextReminder: true, sampledAt },
    content: [
      { type: 'text', text: '<system_reminder>\nread\n</system_reminder>' },
    ],
    createdAt: sampledAt,
  } as Message;
}

function context() {
  return { generateMessageId: jest.fn(() => 'm-new') } as any;
}

describe('time-reminder formatting', () => {
  it('formats timestamps with numeric offset and IANA zone', () => {
    expect(formatTimestamp(T, 'Asia/Shanghai')).toBe(
      '2026-12-06T18:30:05+08:00[Asia/Shanghai]',
    );
    expect(formatTimestamp(T, 'UTC')).toBe('2026-12-06T10:30:05+00:00[UTC]');
  });

  it('formats elapsed as compact whole seconds and clamps negatives', () => {
    expect(formatElapsed(0)).toBe('0s');
    expect(formatElapsed(65_000)).toBe('1m 5s');
    expect(formatElapsed(90_061_000)).toBe('1d 1h 1m 1s');
    expect(formatElapsed(-5_000)).toBe('0s');
  });

  it('resolves a process time zone', () => {
    expect(resolveTimeZone().length).toBeGreaterThan(0);
  });
});

describe('time-reminder history helpers', () => {
  it('detects reading messages by metadata marker', () => {
    expect(isTimeReading(reading(T))).toBe(true);
    expect(isTimeReading(userMessage(T))).toBe(false);
  });

  it('finds the latest reading and its sampled instant', () => {
    const history = [reading(T - 10), userMessage(T - 5), reading(T - 1)];
    const found = findLatestTimeReading(history);
    expect(found?.id).toBe(`tc-${T - 1}`);
    expect(readingAt(found!)).toBe(T - 1);
  });

  it('falls back to createdAt when the marker has no sampledAt', () => {
    const legacy = {
      ...reading(T - 3),
      metadata: { timeContextReminder: true },
    } as Message;
    expect(readingAt(legacy)).toBe(T - 3);
  });

  it('ignores readings when looking for the latest message time', () => {
    const history = [userMessage(T - 20), reading(T - 10)];
    expect(latestMessageAt(history)).toBe(T - 20);
  });
});

describe('time-context provider', () => {
  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(T);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const makeProvider = (over: Record<string, unknown> = {}) =>
    createTimeContextReminderProvider({ timeZone: 'Asia/Shanghai', ...over });

  const build = (
    provider: ReturnType<typeof makeProvider>,
    history: Message[],
    iterationCount = 1,
  ) =>
    provider.build({
      sessionContext: context(),
      iterationCount,
      history,
    }) as any;

  it('injects a durable reading when history has no marker', () => {
    const result = build(makeProvider(), [userMessage(T - 5_000)], 1);
    expect(result.persist).toHaveLength(1);
    const message = result.persist[0];
    expect(message.source).toEqual({ kind: 'plugin', plugin: 'time' });
    expect(message.metadata).toMatchObject({
      hidden: true,
      timeContextReminder: true,
      sampledAt: T,
      step: 1,
    });
    const text = message.content[0].text as string;
    expect(text.startsWith('<system_reminder>')).toBe(true);
    expect(text).toContain(
      'Time sampled while preparing step 1: 2026-12-06T18:30:05+08:00[Asia/Shanghai]',
    );
    expect(text).toContain('Time zone: Asia/Shanghai.');
    expect(text).toContain('Elapsed since the preceding message: 5s');
    expect(result.transient ?? []).toHaveLength(0);
  });

  it('skips while the latest reading is inside the refresh interval', () => {
    const result = build(makeProvider(), [reading(T - 60_000)], 2);
    expect(result.persist ?? []).toHaveLength(0);
  });

  it('injects once the interval has elapsed, with a reading baseline', () => {
    const result = build(
      makeProvider(),
      [userMessage(T - 40 * 60_000), reading(T - 31 * 60_000)],
      2,
    );
    expect(result.persist).toHaveLength(1);
    expect(result.persist[0].content[0].text).toContain(
      'Elapsed since the preceding time reading: 31m 0s',
    );
  });

  it('falls back to the message baseline on later steps without a reading', () => {
    const result = build(makeProvider(), [userMessage(T - 2_000)], 3);
    expect(result.persist).toHaveLength(1);
    expect(result.persist[0].content[0].text).toContain(
      'Elapsed since the preceding message: 2s',
    );
  });

  it('reports unavailable when no baseline exists', () => {
    const result = build(makeProvider(), [], 1);
    expect(result.persist).toHaveLength(1);
    expect(result.persist[0].content[0].text).toContain(
      'Elapsed since the preceding message: unavailable',
    );
  });

  it('re-injects when the marker was shadowed by compaction', () => {
    const result = build(makeProvider(), [userMessage(T - 3_000)], 1);
    expect(result.persist).toHaveLength(1);
  });

  it('treats a backward wall clock as due and clamps elapsed to zero', () => {
    const result = build(
      makeProvider(),
      [reading(T + 1_000), userMessage(T - 3_000)],
      2,
    );
    expect(result.persist).toHaveLength(1);
    expect(result.persist[0].content[0].text).toContain(
      'Elapsed since the preceding time reading: 0s',
    );
  });

  it('honors a custom refresh interval', () => {
    const provider = makeProvider({ refreshIntervalMs: 1_000 });
    expect(build(provider, [reading(T - 500)], 1).persist ?? []).toHaveLength(0);
    expect(build(provider, [reading(T - 2_000)], 1).persist).toHaveLength(1);
  });

  it('uses the 30-minute default interval', () => {
    expect(TIME_CONTEXT_REFRESH_MS).toBe(30 * 60 * 1000);
  });
});
