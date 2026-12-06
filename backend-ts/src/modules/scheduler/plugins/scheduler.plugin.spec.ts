/**
 * SchedulerPlugin 工具回归测试
 *
 * 回归点：`scheduler_create_task` 原先要求 `ctx.session.userId`，而单账户模型下
 * 该字段恒为 undefined，导致 AI 建定时任务**恒失败**（抛「无法获取用户ID」）。
 * userId 维度移除后，只要 sessionId 存在即应创建成功。
 */
import { SchedulerPlugin } from './scheduler.plugin';

/** 捕获 registerToolKit 注册的工具，返回 name → tool 映射 */
function captureTools(plugin: SchedulerPlugin): Promise<Record<string, any>> {
  const tools: Record<string, any> = {};
  const api: any = {
    registerNls: jest.fn(),
    registerToolKit: () => ({
      registerTool: (tool: any) => {
        tools[tool.name] = tool;
      },
      registerPrompt: jest.fn(),
    }),
  };
  return plugin.onLoad(api).then(() => tools);
}

describe('SchedulerPlugin 定时任务工具', () => {
  it('scheduler_create_task 在只有 sessionId 的上下文下创建成功（不因 userId 缺失抛错）', async () => {
    const createTask = jest.fn().mockResolvedValue({
      id: 'task-1',
      name: '每日早报',
      nextRunAt: '2026-09-15T00:00:00.000Z',
    });
    const plugin = new SchedulerPlugin({ createTask } as any);
    const tools = await captureTools(plugin);

    const ctx: any = { session: { sessionId: 'sess-1' } };
    const raw = await tools['scheduler_create_task'].execute(
      {
        name: '每日早报',
        prompt: '写一份今天的早报',
        schedule_type: 'cron',
        cron_expression: '0 8 * * *',
      },
      ctx,
    );

    const result = JSON.parse(raw);
    expect(result.success).toBe(true);
    expect(result.task.id).toBe('task-1');
    expect(createTask).toHaveBeenCalledTimes(1);
    // 任务归属当前会话（不再有 userId 维度）
    expect(createTask.mock.calls[0][0]).toMatchObject({
      name: '每日早报',
      scheduleType: 'cron',
      targetMode: 'existing_session',
      targetSessionId: 'sess-1',
      enabled: true,
    });
  });

  it('缺少 sessionId 时仍拒绝创建（会话归属是唯一必需维度）', async () => {
    const createTask = jest.fn();
    const plugin = new SchedulerPlugin({ createTask } as any);
    const tools = await captureTools(plugin);

    await expect(
      tools['scheduler_create_task'].execute(
        {
          name: '无会话任务',
          prompt: 'x',
          schedule_type: 'cron',
          cron_expression: '0 8 * * *',
        },
        { session: {} } as any,
      ),
    ).rejects.toThrow(/Unable to get the session ID/);
    expect(createTask).not.toHaveBeenCalled();
  });

  it('scheduler_update_task 只透传发生变更的字段', async () => {
    const updateTask = jest.fn().mockResolvedValue({
      id: 'task-1',
      name: '每日早报',
      scheduleType: 'cron',
      cronExpression: '0 9 * * *',
      executeAt: null,
      enabled: true,
      nextRunAt: null,
    });
    const plugin = new SchedulerPlugin({ updateTask } as any);
    const tools = await captureTools(plugin);

    const raw = await tools['scheduler_update_task'].execute(
      { task_id: 'task-1', name: '每日早报（新）', cron_expression: '0 9 * * *' },
      {} as any,
    );

    const result = JSON.parse(raw);
    expect(result.success).toBe(true);
    expect(updateTask).toHaveBeenCalledWith('task-1', {
      name: '每日早报（新）',
      cronExpression: '0 9 * * *',
    });
  });

  it('scheduler_update_task 切换到 once 时清空 cron 并要求 execute_at', async () => {
    const updateTask = jest.fn().mockResolvedValue({
      id: 'task-1',
      name: '提醒',
      scheduleType: 'once',
      cronExpression: '',
      executeAt: '2030-01-01T00:00:00.000Z',
      enabled: true,
      nextRunAt: null,
    });
    const plugin = new SchedulerPlugin({ updateTask } as any);
    const tools = await captureTools(plugin);

    await expect(
      tools['scheduler_update_task'].execute({ task_id: 'task-1', schedule_type: 'once' }, {} as any),
    ).rejects.toThrow(/execute_at/);

    await tools['scheduler_update_task'].execute(
      {
        task_id: 'task-1',
        schedule_type: 'once',
        execute_at: '2030-01-01T00:00:00.000Z',
      },
      {} as any,
    );
    expect(updateTask).toHaveBeenCalledWith('task-1', {
      scheduleType: 'once',
      executeAt: '2030-01-01T00:00:00.000Z',
      cronExpression: '',
    });
  });

  it('scheduler_update_task 没有变更字段时拒绝', async () => {
    const updateTask = jest.fn();
    const plugin = new SchedulerPlugin({ updateTask } as any);
    const tools = await captureTools(plugin);

    await expect(
      tools['scheduler_update_task'].execute({ task_id: 'task-1' }, {} as any),
    ).rejects.toThrow(/Provide at least one field to change/);
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('side_chat 会话整包不注入定时任务工具（loadMode → none）', async () => {
    const plugin = new SchedulerPlugin({} as any);
    let kitDef: any;
    const api: any = {
      registerNls: jest.fn(),
      registerToolKit: (def: any) => {
        kitDef = def;
        return { registerTool: jest.fn(), registerPrompt: jest.fn() };
      },
    };
    await plugin.onLoad(api);

    expect(kitDef.loadMode).toBe('lazy');
    // 辅助对话：整包等价于从未注册（工具/懒加载目录/activator/prompt 全部不可见）
    await expect(
      kitDef.handler({ session: { sessionType: 'side_chat' } }),
    ).resolves.toEqual({ loadMode: 'none' });
    // 其它会话保持原 lazy 行为
    await expect(
      kitDef.handler({ session: { sessionType: 'web' } }),
    ).resolves.toEqual({});
  });
});
