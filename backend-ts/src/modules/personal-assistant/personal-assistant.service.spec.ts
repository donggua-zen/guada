import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { AgentFileStore } from '../agents/agent-file.store';
import { PersonalAssistantService } from './personal-assistant.service';
import {
  ASSISTANT_AGENT_ID,
  ASSISTANT_AVATAR_SOURCE,
  ASSISTANT_AVATAR_STORAGE_PATH,
  ASSISTANT_SESSION_ID,
  ASSISTANT_TITLE,
} from './personal-assistant.constants';

describe('PersonalAssistantService 头像复用智能体头像机制', () => {
  let tempRoot: string;
  let agentsDir: string;
  let workspaceRoot: string;
  let previousAgentsDir: string | undefined;

  beforeAll(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guada-assistant-'));
    agentsDir = path.join(tempRoot, 'agents');
    workspaceRoot = path.join(tempRoot, 'workspaces');
    fs.mkdirSync(agentsDir, { recursive: true });
    previousAgentsDir = process.env.AGENTS_DATA_DIR;
    process.env.AGENTS_DATA_DIR = agentsDir;
  });

  afterAll(() => {
    if (previousAgentsDir === undefined) {
      delete process.env.AGENTS_DATA_DIR;
    } else {
      process.env.AGENTS_DATA_DIR = previousAgentsDir;
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  function setup() {
    const agentStore = new AgentFileStore({
      getSettings: async () => ({}),
    } as any);
    const session = {
      id: ASSISTANT_SESSION_ID,
      title: ASSISTANT_TITLE,
      agentId: ASSISTANT_AGENT_ID,
      modelId: null,
      workspacePath: path.join(workspaceRoot, 'assistant'),
    };
    const sessionStore = {
      get: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (data: any) => data),
      update: jest.fn(),
    };
    const sessionService = {
      getSessionById: jest.fn().mockResolvedValue(session),
    };
    const service = new PersonalAssistantService(
      { get: jest.fn().mockReturnValue(undefined) } as any,
      { getEffectiveBaseDir: jest.fn().mockResolvedValue(workspaceRoot) } as any,
      agentStore,
      sessionService as any,
      {} as any,
      sessionStore as any,
      { ensureSession: jest.fn() } as any,
      { toResourceAbsoluteUrl: (value: string) => `/resolved/${value}` } as any,
    );
    return { service, session };
  }

  it('创建隐藏智能体时写入豆豆机头像，并让快照返回绝对头像地址', async () => {
    const { service, session } = setup();

    const snapshot = await service.ensureAssistant();

    const avatarFile = path.join(
      agentsDir,
      ASSISTANT_AGENT_ID,
      path.basename(ASSISTANT_AVATAR_STORAGE_PATH),
    );
    const sourceFile = path.resolve(__dirname, '../../..', 'static', ASSISTANT_AVATAR_SOURCE);
    expect(fs.existsSync(avatarFile)).toBe(true);
    expect(fs.readFileSync(avatarFile)).toEqual(fs.readFileSync(sourceFile));
    expect(snapshot.agent.avatarUrl).toBe(
      `/resolved/${ASSISTANT_AVATAR_STORAGE_PATH}`,
    );
    expect(snapshot.session).toBe(session);
  });

  it('已存在旧的 avatar.jpg 时替换为固定 avatar.png', async () => {
    const agentDir = path.join(agentsDir, ASSISTANT_AGENT_ID);
    fs.writeFileSync(path.join(agentDir, 'avatar.jpg'), Buffer.from('old-avatar'));
    const { service } = setup();

    const snapshot = await service.ensureAssistant();

    expect(fs.existsSync(path.join(agentDir, 'avatar.jpg'))).toBe(false);
    expect(fs.existsSync(path.join(agentDir, 'avatar.png'))).toBe(true);
    expect(snapshot.agent.avatarUrl).toBe(
      `/resolved/${ASSISTANT_AVATAR_STORAGE_PATH}`,
    );
  });
});
