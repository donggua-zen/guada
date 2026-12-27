import { policyRulesStub } from "../helpers/policy-rules-stub";
import { PolicyRulesService } from "../../src/common/services/policy-rules.service";
import { Test, TestingModule } from '@nestjs/testing';
import { ShellPlugin } from '../../src/modules/shell/shell.plugin';
import { ProcessManagerService } from '../../src/modules/shell/process-manager.service';
import { AskService } from '../../src/common/services/ask.service';
import { InteractionWaitService } from '../../src/common/services/interaction-wait.service';
import { WorkspaceToolRouter } from '../../src/modules/remote-workspace/workspace-router';

describe('ShellPlugin', () => {
  let plugin: ShellPlugin;
  let mockProcessManager: Record<string, any>;

  beforeEach(async () => {
    mockProcessManager = {
      kill: jest.fn(),
      writeToStdin: jest.fn(),
      drainCompleted: jest.fn(async () => []),
      listBySession: jest.fn(() => []),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ShellPlugin,
        { provide: ProcessManagerService, useValue: mockProcessManager },
        {
          provide: AskService,
          useValue: new AskService(new InteractionWaitService()),
        },
        { provide: PolicyRulesService, useValue: policyRulesStub() },
        {
          provide: WorkspaceToolRouter,
          useValue: {
            resolveRemoteTarget: () => Promise.resolve(null),
            drainRemoteProcesses: () => Promise.resolve([]),
            getTrackedRemoteProcesses: () => [],
            registerRemoteProcess: () => {},
            unregisterRemoteProcess: () => {},
          },
        },
      ],
    }).compile();

    plugin = module.get<ShellPlugin>(ShellPlugin);
  });

  it('should be defined', () => {
    expect(plugin).toBeDefined();
  });

  it('should have correct manifest', () => {
    expect(plugin.manifest.id).toBe('shell');
    // manifest 使用 NLS key，由 NlsService 按 locale 解析
    expect(plugin.manifest.name).toBe('%shell.name%');
    expect(plugin.manifest.category).toBe('core');
  });

  it('should define onLoad method', () => {
    expect(plugin.onLoad).toBeDefined();
  });

  it('should define handleStreamFinished method', () => {
    expect((plugin as any).handleStreamFinished).toBeDefined();
  });

  describe('run_command 壳提示（按检测到的 shell 分支）', () => {
    // 描述文本在 onLoad 时按平台能力生成：显式打开策略层，保证任意平台断言一致
    const originalFlag = process.env.GUADA_COMMAND_POLICY;
    beforeAll(() => {
      process.env.GUADA_COMMAND_POLICY = '1';
    });
    afterAll(() => {
      if (originalFlag === undefined) delete process.env.GUADA_COMMAND_POLICY;
      else process.env.GUADA_COMMAND_POLICY = originalFlag;
    });

    /** 以指定 shell 检测结果加载插件，返回注册进工具箱的 run_command 工具 */
    async function loadRunCommandTool(shell: { kind: string; info: string }) {
      const registeredTools: any[] = [];
      const mockShellManager = {
        kill: jest.fn(),
        writeToStdin: jest.fn(),
        drainCompleted: jest.fn(async () => []),
        listBySession: jest.fn(() => []),
        getShellKind: () => shell.kind,
        getShellInfo: () => shell.info,
      };
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          ShellPlugin,
          { provide: ProcessManagerService, useValue: mockShellManager },
          {
            provide: AskService,
            useValue: new AskService(new InteractionWaitService()),
          },
          { provide: PolicyRulesService, useValue: policyRulesStub() },
          {
            provide: WorkspaceToolRouter,
            useValue: {
              resolveRemoteTarget: () => Promise.resolve(null),
              drainRemoteProcesses: () => Promise.resolve([]),
              getTrackedRemoteProcesses: () => [],
              registerRemoteProcess: () => {},
              unregisterRemoteProcess: () => {},
            },
          },
        ],
      }).compile();

      const plugin = module.get<ShellPlugin>(ShellPlugin);
      const api = {
        registerNls: jest.fn(),
        registerToolKit: jest.fn(() => ({
          registerTool: jest.fn((tool: any) => registeredTools.push(tool)),
          registerPrompt: jest.fn(),
        })),
      };
      await plugin.onLoad(api as any);
      return registeredTools.find((tool) => tool.name === 'run_command');
    }

    it('Git Bash：给 POSIX 语法提示 + 命令审批说明（本平台无 OS 沙盒）', async () => {
      const tool = await loadRunCommandTool({
        kind: 'gitbash',
        info: 'Git Bash (C:\\Program Files\\Git\\bin\\bash.exe)',
      });

      expect(tool.description).toContain('Git Bash (C:\\Program Files\\Git\\bin\\bash.exe)');
      expect(tool.description).toContain('POSIX/bash syntax');
      expect(tool.description).toContain('Command approval (no OS sandbox on this platform)');
      // 不能给 PowerShell 的旧提示，否则模型会按 PS 语法写命令
      expect(tool.description).not.toContain('Use PowerShell syntax');
      // Windows 默认没有 OS 沙盒，不该再宣称"沙盒档位换壳"
      expect(tool.description).not.toContain('Sandboxed modes use a different shell');
      // 也不再教模型用 sandbox_permissions 提权
      expect(tool.description).not.toContain('Sandbox escalation');
      expect(tool.inputSchema.shape.command.description).toContain('Git Bash');
      expect(tool.inputSchema.shape.encoding.description).toContain('UTF-8');
    });

    it('PowerShell：保留 PS 语法提示，不含 Git Bash 提示与沙盒换壳说明', async () => {
      const tool = await loadRunCommandTool({
        kind: 'powershell',
        info: 'Windows PowerShell (C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe)',
      });

      expect(tool.description).toContain('Use PowerShell syntax');
      expect(tool.description).not.toContain('POSIX/bash syntax');
      expect(tool.description).not.toContain('Sandboxed modes use a different shell');
      expect(tool.inputSchema.shape.command.description).toContain('PowerShell command');
    });

    it('cmd.exe：保留多行命令警告', async () => {
      const tool = await loadRunCommandTool({ kind: 'cmd', info: 'cmd.exe' });

      expect(tool.description).toContain('cmd.exe only executes the first line');
      expect(tool.description).not.toContain('POSIX/bash syntax');
    });
  });

  describe('命令策略门（Windows 去沙盒）：白名单 / 审批 / 拒绝 / 无人值守', () => {
    const GIT_BASH_INFO = 'Git Bash (C:\\Program Files\\Git\\bin\\bash.exe)';

    async function setupPolicy(options: {
      mode?: string;
      plan?: boolean;
      answerSurface?: boolean;
      shellKind?: string;
      approval?: 'once' | 'project' | 'global' | 'deny';
    }) {
      const tools: any[] = [];
      const ask = {
        requestApproval: jest.fn(),
        requestCommandApproval: jest.fn(
          async (
            _session: unknown,
            _params: { command: string; reason?: string; toolCallId?: string },
          ): Promise<unknown> => {
            if (options.approval === 'deny') {
              throw new Error('AskDeniedError: 用户拒绝执行该命令');
            }
            if (options.approval === 'project') return { scope: 'project' };
            if (options.approval === 'global') return { scope: 'global' };
            return options.approval ?? 'once';
          },
        ),
      };
      const policyRules = policyRulesStub({ appendRule: jest.fn(async () => {}) });
      const pm = {
        kill: jest.fn(),
        writeToStdin: jest.fn(),
        drainCompleted: jest.fn(async () => []),
        listBySession: jest.fn(() => []),
        getShellKind: () => options.shellKind ?? 'gitbash',
        getShellInfo: () => GIT_BASH_INFO,
        isSandboxAvailable: jest.fn(async () => false),
        execute: jest.fn(async () => ({
          kind: 'completed',
          output: 'ok',
          exitCode: 0,
          uptimeMs: 3,
          truncated: false,
          processStatus: 'exited',
        })),
      };
      const session = {
        sessionId: 'sess-policy',
        sessionType: 'web',
        workspacePath: 'C:\\ws',
        getSandboxMode: () => options.mode ?? 'workspace-write',
        getPlanEnabled: () => options.plan === true,
        hasAnswerSurface: () => options.answerSurface !== false,
      };

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          ShellPlugin,
          { provide: ProcessManagerService, useValue: pm },
          { provide: AskService, useValue: ask },
          { provide: PolicyRulesService, useValue: policyRules },
          {
            provide: WorkspaceToolRouter,
            useValue: {
              resolveRemoteTarget: () => Promise.resolve(null),
              drainRemoteProcesses: () => Promise.resolve([]),
              getTrackedRemoteProcesses: () => [],
              registerRemoteProcess: () => {},
              unregisterRemoteProcess: () => {},
            },
          },
        ],
      }).compile();

      const plugin = module.get<ShellPlugin>(ShellPlugin);
      const api = {
        registerNls: jest.fn(),
        registerToolKit: jest.fn(() => ({
          registerTool: jest.fn((tool: any) => tools.push(tool)),
          registerPrompt: jest.fn(),
        })),
      };
      await plugin.onLoad(api as any);

      const tool = tools.find((t) => t.name === 'run_command');
      const ctx = { session, toolCallId: 'call-1' } as any;
      return { tool, ctx, ask, pm, session, policyRules };
    }

    const originalFlag = process.env.GUADA_COMMAND_POLICY;
    beforeAll(() => {
      // 策略层在 Windows 上默认生效；这里显式打开，保证 CI（Linux）行为一致
      process.env.GUADA_COMMAND_POLICY = '1';
    });
    afterAll(() => {
      if (originalFlag === undefined) delete process.env.GUADA_COMMAND_POLICY;
      else process.env.GUADA_COMMAND_POLICY = originalFlag;
    });
    beforeEach(async () => {
      const { commandApprovalMemory } = await import(
        '../../src/common/services/command-policy'
      );
      commandApprovalMemory.clear();
    });

    it('白名单命令直接执行，不打扰用户', async () => {
      const { tool, ctx, ask, pm } = await setupPolicy({});

      const result = await tool.execute({ command: 'git status' }, ctx, undefined);

      expect(pm.execute).toHaveBeenCalledTimes(1);
      expect(ask.requestCommandApproval).not.toHaveBeenCalled();
      expect(String(result.content)).toContain('[exit code: 0');
    });

    it.each([true, false])('本地进程转后台（background=%s）：保留地址，允许按需监控', async (background) => {
      const { tool, ctx, pm } = await setupPolicy({});
      (pm.execute as jest.Mock).mockResolvedValueOnce({
        kind: 'backgrounded', jobId: 'job-local', processId: 'p1', output: 'ready', uptimeMs: 61000,
      });
      const result = await tool.execute({ command: 'git status', background }, ctx);
      expect(result.content).toContain('Job ID: job-local, uptime: 1m 1s');
      expect(result.content).toContain('reported automatically');
      expect(result.content).toContain('Check progress');
      expect(result.content).toContain('Avoid rapid polling');
      expect(result.meta).toMatchObject({ backgrounded: true, jobId: 'job-local' });
    });

    it('工作档：普通命令（黑名单模式下）直接执行，不打扰用户', async () => {
      const { tool, ctx, ask, pm } = await setupPolicy({ approval: 'once' });

      await tool.execute({ command: 'npm install' }, ctx, undefined);

      expect(ask.requestCommandApproval).not.toHaveBeenCalled();
      expect(pm.execute).toHaveBeenCalledTimes(1);
    });

    it('工作档：越界破坏性命令 → 审批通过（本次允许）后执行', async () => {
      const { tool, ctx, ask, pm } = await setupPolicy({ approval: 'once' });

      await tool.execute({ command: 'rm -rf C:\\other\\data' }, ctx, undefined);

      expect(ask.requestCommandApproval).toHaveBeenCalledTimes(1);
      const request = ask.requestCommandApproval.mock.calls[0][1];
      expect(request.command).toBe('rm -rf C:\\other\\data');
      expect(request.toolCallId).toBe('call-1');
      expect(pm.execute).toHaveBeenCalledTimes(1);
    });

    it('工作档：工作区内的破坏性命令不问（黑名单 + 作用域）', async () => {
      const { tool, ctx, ask, pm } = await setupPolicy({});

      await tool.execute({ command: 'rm -rf build' }, ctx, undefined);

      expect(ask.requestCommandApproval).not.toHaveBeenCalled();
      expect(pm.execute).toHaveBeenCalledTimes(1);
    });

    it('工作档：灾难级命令直接拒绝，不弹窗也不可放通', async () => {
      const { tool, ctx, ask, pm } = await setupPolicy({ approval: 'once' });

      await expect(
        tool.execute({ command: 'mkfs.ext4 /dev/sdb1' }, ctx, undefined),
      ).rejects.toThrow(/cannot be approved/);
      expect(ask.requestCommandApproval).not.toHaveBeenCalled();
      expect(pm.execute).not.toHaveBeenCalled();
    });

    it('用户拒绝 → 不执行命令', async () => {
      const { tool, ctx, pm } = await setupPolicy({ approval: 'deny' });

      await expect(
        tool.execute({ command: 'rm -rf C:\\other\\data' }, ctx, undefined),
      ).rejects.toThrow(/用户拒绝/);
      expect(pm.execute).not.toHaveBeenCalled();
    });

    it('read-only 档：非白名单命令直接拒绝，不弹窗', async () => {
      const { tool, ctx, ask, pm } = await setupPolicy({ mode: 'read-only' });

      await expect(tool.execute({ command: 'npm install' }, ctx, undefined)).rejects.toThrow(
        /Read-only mode denied this command/,
      );
      expect(ask.requestCommandApproval).not.toHaveBeenCalled();
      expect(pm.execute).not.toHaveBeenCalled();
    });

    it('计划模式（正交开关）同样按只读判定', async () => {
      const { tool, ctx, pm } = await setupPolicy({ mode: 'workspace-write', plan: true });

      await expect(tool.execute({ command: 'rm -rf build' }, ctx, undefined)).rejects.toThrow(
        /Read-only mode denied this command/,
      );
      expect(pm.execute).not.toHaveBeenCalled();
    });

    it('无人可应答审批（子代理/无订阅者）→ 直接拒绝，不挂起', async () => {
      const { tool, ctx, ask, pm } = await setupPolicy({ answerSurface: false });

      await expect(
        tool.execute({ command: 'rm -rf C:\\other\\data' }, ctx, undefined),
      ).rejects.toThrow(/no approval prompt can be shown right now/);
      expect(ask.requestCommandApproval).not.toHaveBeenCalled();
      expect(pm.execute).not.toHaveBeenCalled();
    });

    it('danger-full-access 档不做判定', async () => {
      const { tool, ctx, ask, pm } = await setupPolicy({ mode: 'danger-full-access' });

      await tool.execute({ command: 'rm -rf build && npm run build' }, ctx, undefined);

      expect(ask.requestCommandApproval).not.toHaveBeenCalled();
      expect(pm.execute).toHaveBeenCalledTimes(1);
    });

    it('审批卡给用户中文说明，诊断细节（英文）只进模型可见文案', async () => {
      const outside = await setupPolicy({ approval: 'once' });
      await outside.tool.execute(
        { command: 'rm -rf C:\\other\\data' },
        outside.ctx,
        undefined,
      );
      const outsideParams = (outside.ask.requestCommandApproval.mock.calls[0] as any[])[1];
      expect(outsideParams.reason).toContain('工作区以外的路径');
      expect(outsideParams.reason).not.toMatch(/[A-Za-z]/);

      const host = await setupPolicy({ approval: 'once' });
      await host.tool.execute({ command: 'taskkill /F /IM node.exe' }, host.ctx, undefined);
      const hostParams = (host.ask.requestCommandApproval.mock.calls[0] as any[])[1];
      expect(hostParams.reason).toContain('进程');
      expect(hostParams.reason).not.toMatch(/[A-Za-z]/);
    });

    it('放通此类（本项目）：把推导出的规则写进项目 policy.yaml', async () => {
      const { tool, ctx, policyRules } = await setupPolicy({ approval: 'project' });

      await tool.execute({ command: 'ssh root@host "ls"' }, ctx, undefined);

      expect(policyRules.appendRule).toHaveBeenCalledWith(
        'project',
        { action: 'allow', match: 'ssh *' },
        'C:\\ws',
      );
    });

    it('越界类询问不推导放通规则（否则 `rm *` 会把越界删除也一并放通）', async () => {
      const { tool, ctx, ask, policyRules } = await setupPolicy({ approval: 'project' });

      await tool.execute({ command: 'rm -rf C:\\other\\data' }, ctx, undefined);

      expect(ask.requestCommandApproval).toHaveBeenCalledTimes(1);
      const params = (ask.requestCommandApproval.mock.calls[0] as any[])[1];
      expect(params.allowRule).toBeNull();
      expect(policyRules.appendRule).not.toHaveBeenCalled();
    });

    it('规则落盘失败 → 退回会话内记忆（同一命令本会话不再重复问）', async () => {
      const { tool, ctx, ask, policyRules } = await setupPolicy({ approval: 'global' });
      (policyRules.appendRule as jest.Mock).mockRejectedValueOnce(new Error('disk full'));

      await tool.execute({ command: 'ssh root@host "ls"' }, ctx, undefined);
      await tool.execute({ command: 'ssh root@host "ls"' }, ctx, undefined);

      expect(ask.requestCommandApproval).toHaveBeenCalledTimes(1);
    });

    it('提权参数已移除：模型不能自我提权（schema/描述均不再暴露）', async () => {
      const { tool, ctx, pm } = await setupPolicy({});

      expect(tool.inputSchema.shape.sandbox_permissions).toBeUndefined();
      expect(tool.inputSchema.shape.justification).toBeUndefined();
      expect(tool.description).not.toContain('sandbox_permissions');

      // 多余参数被 zod 丢弃：命令照常走策略门（白名单外 → 审批）后执行，不受未知字段影响
      await tool.execute(
        {
          command: 'npm install',
          sandbox_permissions: 'danger-full-access',
          justification: '需要安装依赖',
        },
        ctx,
        undefined,
      );
      expect(pm.execute).toHaveBeenCalledTimes(1);
    });
  });

  describe('远程后台 job 注册', () => {
    async function setupRemote(options: {
      supportsRemoteJobs?: boolean;
      execResult?: Record<string, any>;
      registeredJobId?: string;
    }) {
      const tools: any[] = [];
      const provider = {
        supportsRemoteJobs: options.supportsRemoteJobs !== false,
        execute: jest.fn(async () =>
          options.execResult ?? {
            kind: 'backgrounded',
            processId: 'r:conn:p1',
            // 0.7+ agent 对 execute 入参 jobId 的原样回显；后端未下发时为空
            jobId: '',
            output: '',
            uptimeMs: 10,
            waitMs: 10,
            logFilePath: '/tmp/guada-logs/p1.out',
          },
        ),
      };
      const registerRemoteProcess = jest.fn(() => options.registeredJobId);
      const pm = {
        kill: jest.fn(),
        writeToStdin: jest.fn(),
        drainCompleted: jest.fn(async () => []),
        listBySession: jest.fn(() => []),
        getShellKind: () => 'gitbash',
        getShellInfo: () => 'Git Bash',
        isSandboxAvailable: jest.fn(async () => false),
        execute: jest.fn(),
      };

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          ShellPlugin,
          { provide: ProcessManagerService, useValue: pm },
          {
            provide: AskService,
            useValue: new AskService(new InteractionWaitService()),
          },
          { provide: PolicyRulesService, useValue: policyRulesStub() },
          {
            provide: WorkspaceToolRouter,
            useValue: {
              resolveRemoteTarget: async () => ({
                connectionName: 'conn',
                basePath: '/remote',
                provider,
              }),
              registerRemoteProcess,
            },
          },
        ],
      }).compile();

      const plugin = module.get<ShellPlugin>(ShellPlugin);
      const api = {
        registerNls: jest.fn(),
        registerToolKit: jest.fn(() => ({
          registerTool: jest.fn((tool: any) => tools.push(tool)),
          registerPrompt: jest.fn(),
        })),
      };
      await plugin.onLoad(api as any);
      const tool = tools.find((t) => t.name === 'run_command');
      const ctx = {
        session: { sessionId: 'sess-remote', workspacePath: '/ws' },
      } as any;
      return { tool, ctx, provider, registerRemoteProcess };
    }

    it('0.7+ agent 未回显 jobId 也注册本地 job，Job ID 用 job-*', async () => {
      const { tool, ctx, registerRemoteProcess } = await setupRemote({
        registeredJobId: 'job-remote-1',
      });

      const result = await tool.execute(
        { command: 'sleep 100', background: true },
        ctx,
        undefined,
      );

      // 能力只看 agent 版本；不能因为 jobId 回显为空就跳过注册
      expect(registerRemoteProcess).toHaveBeenCalledWith(
        'sess-remote',
        'r:conn:p1',
        'conn',
        undefined,
        expect.objectContaining({
          command: 'sleep 100',
          logFilePath: '/tmp/guada-logs/p1.out',
        }),
      );
      expect(String(result.content)).toContain('Job ID: job-remote-1');
      expect(String(result.content)).not.toContain('Job ID: r:conn:p1');
      expect(result.content).toContain('reported automatically');
      expect(result.content).toContain('Check progress');
      expect(result.content).toContain('/tmp/guada-logs/p1.out');
      expect(result.meta.jobId).toBe('job-remote-1');
    });

    it('注册失败/旧 agent：回退 processId 文案，不冒充 Job ID', async () => {
      const { tool, ctx, registerRemoteProcess } = await setupRemote({
        supportsRemoteJobs: false,
        registeredJobId: undefined,
        execResult: {
          kind: 'backgrounded',
          processId: 'r:conn:p2',
          output: '',
          uptimeMs: 60_001,
          waitMs: 60_001,
          logFilePath: '/tmp/guada-logs/p2.out',
        },
      });

      const result = await tool.execute({ command: 'sleep 100' }, ctx, undefined);

      expect(registerRemoteProcess).toHaveBeenCalledWith(
        'sess-remote',
        'r:conn:p2',
        'conn',
        undefined,
        undefined,
      );
      expect(String(result.content)).toContain('processId: r:conn:p2');
      expect(String(result.content)).not.toContain('Job ID:');
      expect(result.content).not.toContain('reported automatically');
      expect(result.meta.jobId).toBeUndefined();
    });
  });

  // handleTurnStopping 已移除：回合续跑不再由 shell 插件承担。
  // job 完成改由 JobNotifier 的边界注入（回合内）+ 新回合兜底统一交付，
  // 覆盖见 src/modules/jobs/job-notifier.service.spec.ts。

});
