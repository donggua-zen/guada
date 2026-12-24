import { SkillWatcherService } from "../../src/modules/skills/core/skill-watcher.service";
import * as path from "path";

// ===========================================================================
// 单元测试：验证 dispatch 的路径匹配逻辑
//
// 注意：这些测试直接调用 dispatch() 而非经过 chokidar，因为 chokidar
// 在 CI/Windows 上的行为不可预测。但 dispatch() 是 chokidar 事件触发的
// 实际处理函数，测试覆盖了所有生产场景的路径组合：
// 1. 相对 handler key + 相对 filePath（通用场景）
// 2. 绝对 handler key + 绝对 filePath（Windows addWatch 场景）
// 3. 绝对 handler key + 相对 filePath（chokidar 可能发出相对路径）
// 4. 混合分隔符（Windows path.join + 字面量 /*/）
// 5. unlink / unlinkDir 事件
// ===========================================================================

describe("SkillWatcherService.dispatch", () => {
  let watcher: SkillWatcherService;
  let onAdd: jest.Mock;
  let onRemove: jest.Mock;

  beforeEach(() => {
    jest.useFakeTimers();
    watcher = new SkillWatcherService();
    onAdd = jest.fn().mockResolvedValue(undefined);
    onRemove = jest.fn();

    // 注入 handlers（绕过 chokidar，直接测试 dispatch）
    (watcher as any).handlers.set("skills/*/SKILL.md", { onAdd, onRemove });
    (watcher as any).handlers.set("extra/*/SKILL.md", { onAdd, onRemove });
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  /** 触发 dispatch 并等待 debounce 完成 */
  async function dispatchAndSettle(event: string, filePath: string) {
    (watcher as any).dispatch(event, filePath);
    jest.advanceTimersByTime(500); // 超过 debounce 300ms
    await Promise.resolve(); // 让微任务队列执行
  }

  // ── add / change 事件 ──

  it("add 事件应触发 onAdd 并传递绝对路径", async () => {
    await dispatchAndSettle("add", "skills/my-skill/SKILL.md");

    expect(onAdd).toHaveBeenCalledTimes(1);
    const arg = onAdd.mock.calls[0][0];
    // 必须是绝对路径（以 / 或盘符开头）
    expect(arg).toMatch(/^(\/|[A-Za-z]:\\)/);
    // 必须以技能目录结尾（不含 SKILL.md）
    expect(arg).toMatch(/my-skill$/);
  });

  it("change 事件应触发 onAdd 并传递绝对路径", async () => {
    await dispatchAndSettle("change", "skills/my-skill/SKILL.md");

    expect(onAdd).toHaveBeenCalledTimes(1);
    const arg = onAdd.mock.calls[0][0];
    expect(arg).toMatch(/^(\/|[A-Za-z]:\\)/);
    expect(arg).toMatch(/my-skill$/);
  });

  // ── unlink 事件 ──

  it("unlink 事件应触发 onRemove 并传递小写 skill ID", () => {
    (watcher as any).dispatch("unlink", "skills/My-Skill/SKILL.md");

    expect(onRemove).toHaveBeenCalledTimes(1);
    expect(onRemove).toHaveBeenCalledWith("my-skill");
  });

  // ── unlinkDir 事件 ──

  it("unlinkDir 事件应触发 onRemove", () => {
    (watcher as any).dispatch("unlinkDir", "skills/My-Dir");

    expect(onRemove).toHaveBeenCalledTimes(1);
    expect(onRemove).toHaveBeenCalledWith("my-dir");
  });

  it("unlinkDir 绝对路径应触发 onRemove", () => {
    // 同「绝对路径 pattern」用例：按当前平台的绝对根拼路径，
    // 硬编码 Windows 盘符会让 path.resolve 在 macOS/Linux 上把盘符当成普通目录名。
    const skillsRoot = path.resolve(path.sep, "abs-skills");
    (watcher as any).handlers.set(path.join(skillsRoot, "*/SKILL.md"), {
      onAdd,
      onRemove,
    });
    (watcher as any).dispatch("unlinkDir", path.join(skillsRoot, "another-skill"));

    expect(onRemove).toHaveBeenCalledTimes(1);
    expect(onRemove).toHaveBeenCalledWith("another-skill");
  });

  // ── 多模式匹配 ──

  it("多个匹配模式时应选择最长前缀（防止嵌套误匹配）", async () => {
    const onAddSystem = jest.fn().mockResolvedValue(undefined);
    const onRemoveSystem = jest.fn();
    (watcher as any).handlers.set("skills/nested/test/*/SKILL.md", {
      onAdd: onAddSystem,
      onRemove: onRemoveSystem,
    });

    await dispatchAndSettle("add", "skills/nested/test/custom/SKILL.md");

    // 最长前缀 "skills/nested/test/" 优先于 "skills/" 和 "extra/"
    expect(onAddSystem).toHaveBeenCalledTimes(1);
    expect(onAdd).not.toHaveBeenCalled(); // 短的未触发
  });

  // ── 不匹配的事件 ──

  it("无关路径不应触发任何回调", async () => {
    await dispatchAndSettle("add", "other-dir/foo/SKILL.md");
    expect(onAdd).not.toHaveBeenCalled();
  });

  it("以点开头的目录应被忽略（隐藏目录）", async () => {
    await dispatchAndSettle("add", "skills/.hidden/SKILL.md");
    expect(onAdd).not.toHaveBeenCalled();
  });

  // ── debounce ──

  it("debounce 间隔内重复相同文件只触发一次 onAdd", () => {
    (watcher as any).dispatch("add", "skills/my-skill/SKILL.md");
    (watcher as any).dispatch("change", "skills/my-skill/SKILL.md");
    (watcher as any).dispatch("change", "skills/my-skill/SKILL.md");

    expect(onAdd).not.toHaveBeenCalled(); // debounce 300ms 内

    jest.advanceTimersByTime(300);
    expect(onAdd).toHaveBeenCalledTimes(1);
  });

  // ── 路径处理 ──

  it("add 后 onAdd 收到绝对路径可被 path.resolve 安全使用", async () => {
    await dispatchAndSettle("add", "skills/my-skill/SKILL.md");

    const dirArg = onAdd.mock.calls[0][0];
    expect(path.resolve(dirArg)).toBe(dirArg);
  });

  // ── 生产场景：绝对路径 pattern（addWatch 的实际行为） ──

  it("绝对路径 pattern + 绝对路径 filePath（标准 Windows 场景）", async () => {
    // 用 win32 语义在这里的 path 上手工拼绝对路径，而不是硬编码 "D:\..."：
    // dispatch 内部用当前平台的 path.resolve 归一化，在 macOS/Linux 上
    // path.resolve("D:\...") 会变成 "<cwd>/D:\..."，前缀匹配必然失败。
    // 需要验证的是「绝对路径 pattern 能匹配绝对路径 filePath」这个行为，
    // 与盘符字面量无关，所以按当前平台取绝对根。
    const skillsRoot = path.resolve(path.sep, "abs-skills");
    const pattern = path.join(skillsRoot, "*/SKILL.md");
    (watcher as any).handlers.set(pattern, { onAdd, onRemove });
    await dispatchAndSettle(
      "add",
      path.join(skillsRoot, "my-skill", "SKILL.md")
    );

    expect(onAdd).toHaveBeenCalledTimes(1);
    const arg = onAdd.mock.calls[0][0];
    expect(arg).toMatch(/my-skill$/);
  });

  it("绝对路径 pattern + 相对 filePath（chokidar 可能发出相对路径）", async () => {
    // dispatch 用 path.resolve 把相对 filePath 补成绝对路径，因此 handler key
    // 必须用当前 cwd 下的绝对路径才能命中；硬编码 Windows 盘符在其他平台不成立。
    const skillsRoot = path.resolve("skills");
    const pattern = path.join(skillsRoot, "*/SKILL.md");
    (watcher as any).handlers.set(pattern, { onAdd, onRemove });
    await dispatchAndSettle("add", "skills/my-skill/SKILL.md");

    expect(onAdd).toHaveBeenCalledTimes(1);
    const arg = onAdd.mock.calls[0][0];
    expect(arg).toMatch(/my-skill$/);
  });

  it("绝对路径 pattern + 相对 unlink 路径", async () => {
    const skillsRoot = path.resolve("skills");
    const pattern = path.join(skillsRoot, "*/SKILL.md");
    (watcher as any).handlers.set(pattern, { onAdd, onRemove });
    (watcher as any).dispatch("unlink", "skills/My-Skill/SKILL.md");

    expect(onRemove).toHaveBeenCalledTimes(1);
    expect(onRemove).toHaveBeenCalledWith("my-skill");
  });
});