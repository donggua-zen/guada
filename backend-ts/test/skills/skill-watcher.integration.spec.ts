import { SkillWatcherService } from "../../src/modules/skills/core/skill-watcher.service";
import * as path from "path";
import * as fs from "fs";
import * as os from "os";

/**
 * 真实文件系统集成测试
 *
 * 验证完整链路：创建/删除文件 → chokidar 检测 → dispatch → 回调被调用
 * 不 mock 任何东西，使用真实 chokidar + 真实文件系统。
 */
describe("SkillWatcherService 真实文件系统集成", () => {
  let watcher: SkillWatcherService;
  let onAdd: jest.Mock;
  let onRemove: jest.Mock;
  let tmpDir: string;
  let skillsDir: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "skill-int-"));
    skillsDir = path.join(tmpDir, "skills");
    fs.mkdirSync(skillsDir, { recursive: true });
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    watcher = new SkillWatcherService();
    onAdd = jest.fn().mockResolvedValue(undefined);
    onRemove = jest.fn();

    // 启动空 watcher
    watcher.start();

    // 加入真实监控路径（绝对路径）
    const pattern = path.join(skillsDir, "*/SKILL.md");
    watcher.addWatch(pattern, { onAdd, onRemove });

    // 等待 chokidar 初始化
    await new Promise((r) => setTimeout(r, 1500));
  });

  afterEach(async () => {
    jest.useRealTimers();
    watcher.stop();
    // 清理测试目录
    const entries = fs.readdirSync(skillsDir);
    for (const entry of entries) {
      fs.rmSync(path.join(skillsDir, entry), { recursive: true, force: true });
    }
  });

  // ================================================================
  // 创建文件 → chokidar 检测 → onAdd 被调用
  // ================================================================

  it("创建技能目录和 SKILL.md 后应触发 onAdd", async () => {
    const skillName = "test-create";
    const skillDir = path.join(skillsDir, skillName);

    // 创建技能目录和 SKILL.md
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      `---\nname: ${skillName}\ndescription: Test\n---\n\nContent.`
    );

    // 等待 chokidar 检测
    await new Promise((r) => setTimeout(r, 3000));

    // 验证：onAdd 被调用，且参数是技能目录的绝对路径
    expect(onAdd).toHaveBeenCalled();
    const arg = onAdd.mock.calls[0][0];
    expect(arg).toContain(skillName);
    expect(path.isAbsolute(arg)).toBe(true);
  }, 10000);

  // ================================================================
  // 删除文件 → chokidar 检测 → onRemove 被调用
  // ================================================================

  it("删除技能目录后应触发 onRemove", async () => {
    const skillName = "test-delete";
    const skillDir = path.join(skillsDir, skillName);

    // 先创建
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      `---\nname: ${skillName}\ndescription: Test\n---\n\nContent.`
    );
    await new Promise((r) => setTimeout(r, 3000));
    onAdd.mockClear();
    onRemove.mockClear();

    // 删除整个技能目录
    fs.rmSync(skillDir, { recursive: true, force: true });
    await new Promise((r) => setTimeout(r, 3000));

    // 验证：onRemove 被调用，且参数是技能 ID（小写）
    expect(onRemove).toHaveBeenCalled();
    expect(onRemove.mock.calls[0][0]).toBe(skillName);
  }, 10000);

  // ================================================================
  // 完整生命周期：创建 → 删除 → 重新创建
  // ================================================================

  it("完整生命周期：创建 → 删除 → 重新创建", async () => {
    const skillName = "test-lifecycle";
    const skillDir = path.join(skillsDir, skillName);

    // 创建
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      `---\nname: ${skillName}\ndescription: Test\n---\n\nContent.`
    );
    await new Promise((r) => setTimeout(r, 3000));
    expect(onAdd).toHaveBeenCalledTimes(1);
    onAdd.mockClear();
    onRemove.mockClear();

    // 删除
    fs.rmSync(skillDir, { recursive: true, force: true });
    await new Promise((r) => setTimeout(r, 3000));
    // 删除时可能触发 unlink(文件) + unlinkDir(目录) 两个事件，至少应触发一次
    expect(onRemove).toHaveBeenCalled();
    const removeArg = onRemove.mock.calls[0][0];
    expect(removeArg).toBe(skillName);
    onAdd.mockClear();
    onRemove.mockClear();

    // 重新创建
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      `---\nname: ${skillName}\ndescription: Recreated\n---\n\nContent.`
    );
    await new Promise((r) => setTimeout(r, 3000));
    expect(onAdd).toHaveBeenCalledTimes(1);
  }, 20000);

  // ================================================================
  // fd 用量回归：技能自带的 node_modules 不得被递归 watch
  //
  // 曾经的 bug：watcher 只传 ignoreInitial，chokidar 会为技能目录里的**每个文件**
  // 建一个 watch fd。装了带 node_modules 的技能后进程 fd 数从两位数涨到 1.6 万，
  // 超过 macOS posix_spawn 的 closefrom 上限（实测 >10.2k），此后 child_process.spawn
  // 一律抛 EBADF —— 用户侧表现为「AI 执行任何 shell 都报
  // Tool execution failed: spawn EBADF」，且与沙盒开关无关。
  //
  // 判据用「fd 总数增量」而不是去解析每个 fd 指向谁：macOS 上 /dev/fd/<n> 的
  // readlink 返回 EINVAL，按目标路径统计会恒为 0，让断言假通过。
  // 实测同一场景：旧配置 +301（300 个文件全被 watch），新配置 +1。
  // ================================================================

  it("技能内的 node_modules 不应被递归 watch（fd 用量回归）", async () => {
    const skillName = "test-heavy-skill";
    const skillDir = path.join(skillsDir, skillName);
    const nmDir = path.join(skillDir, "node_modules", "fake-pkg");
    const HEAVY_FILES = 300;

    const fdsBefore = countOpenFds();

    fs.mkdirSync(nmDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      `---\nname: ${skillName}\ndescription: Test\n---\n\nContent.`
    );
    for (let i = 0; i < HEAVY_FILES; i++) {
      fs.writeFileSync(path.join(nmDir, `mod-${i}.js`), `export const v = ${i};\n`);
    }

    // 让 chokidar 处理完新增目录
    await new Promise((r) => setTimeout(r, 3000));

    // 核心断言：fd 增量必须与 node_modules 里的文件数脱钩。
    // 留 10% 余量吸收平台差异（fsevents 等），但绝不允许线性增长。
    const fdDelta = countOpenFds() - fdsBefore;
    expect(fdDelta).toBeLessThan(HEAVY_FILES / 10);

    // 顺带确认 node_modules 里的改动不会误触发技能注册
    onAdd.mockClear();
    fs.writeFileSync(path.join(nmDir, "mod-0.js"), "export const v = -1;\n");
    await new Promise((r) => setTimeout(r, 1500));
    expect(onAdd).not.toHaveBeenCalled();
  }, 25000);
});

/**
 * 当前进程已打开的 fd 数。
 *
 * 用 /dev/fd 目录条目数：macOS/Linux 都可靠，且不受「fd 指向何处」的探测限制。
 * Windows 无此路径，返回 0 让断言退化为不失败 —— 这条用例的守护目标是 Unix 上
 * 的 fd 爆炸。
 */
function countOpenFds(): number {
  if (process.platform === "win32") return 0;
  try {
    return fs.readdirSync("/dev/fd").length;
  } catch {
    return 0;
  }
}