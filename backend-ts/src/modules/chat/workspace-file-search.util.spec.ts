import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { searchWorkspaceFilesBounded } from "./workspace-file-search.util";

describe("searchWorkspaceFilesBounded", () => {
  let root: string;
  let workspace: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-search-"));
    workspace = path.join(root, "workspace");
    fs.mkdirSync(workspace);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function file(relativePath: string, content = "") {
    const target = path.join(workspace, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }

  it("按文件名精确、前缀、子串、仅路径排列，同级按相对路径排序，不搜内容或返回目录", async () => {
    file("a/notes/other.md");
    file("b/my-notes.md");
    file("notes.txt");
    file("z/NOTES");
    file("m/notes");
    file("other.md", "notes");
    fs.mkdirSync(path.join(workspace, "notes"));

    expect(await searchWorkspaceFilesBounded(workspace, "Notes")).toEqual({
      paths: ["m/notes", "z/NOTES", "notes.txt", "b/my-notes.md", "a/notes/other.md"],
      truncated: false,
    });
  });

  it("完整路径优先，避免快速回车误开其他目录中的同名文件", async () => {
    file("a/src/index.ts");
    file("src/index.ts");
    file("index.ts");
    expect((await searchWorkspaceFilesBounded(workspace, "src/index.ts")).paths).toEqual([
      "src/index.ts", "a/src/index.ts",
    ]);
    expect((await searchWorkspaceFilesBounded(workspace, "index.ts")).paths[0]).toBe("index.ts");
  });

  it("支持 ./、Windows 分隔符、中文和空格，按字面量而非正则匹配", async () => {
    file("文档/资料/周 报[1].PDF");
    file("文档/资料/周 报1.pdf");
    expect(await searchWorkspaceFilesBounded(workspace, "  .\\资料\\周 报[1].pdf  ")).toEqual({
      paths: ["文档/资料/周 报[1].PDF"],
      truncated: false,
    });
  });

  it("空查询、重复参数、过长或越界路径不触发目录扫描", async () => {
    // 目录不存在：若尝试扫描，truncated 会为 true。
    const missing = path.join(root, "missing");
    for (const query of [undefined, ["a", "b"], "  ", "./", "x".repeat(257), "\0", "../a", "dir\\..\\a", "/etc", "C:\\a"]) {
      expect(await searchWorkspaceFilesBounded(missing, query)).toEqual({ paths: [], truncated: false });
    }
  });

  it("排除重型目录、目录链接和文件链接，保留普通隐藏文件", async () => {
    file(".git/hidden.txt");
    file("src/Node_Modules/dep.txt");
    file("dist/bundle.txt");
    file(".config/visible.txt");
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "secret.txt"), "");
    const link = path.join(workspace, "linked");
    fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    if (process.platform !== "win32") {
      fs.symlinkSync(path.join(outside, "secret.txt"), path.join(workspace, "link.txt"));
    }
    expect(await searchWorkspaceFilesBounded(workspace, ".txt")).toEqual({
      paths: [".config/visible.txt"],
      truncated: false,
    });
    expect(await searchWorkspaceFilesBounded(link, "secret")).toEqual({ paths: [], truncated: true });
  });

  it("恰好 30 条不截断；新增的深层精确命中能替换已收集的前缀匹配", async () => {
    const names = Array.from({ length: 30 }, (_, i) => `hit-${String(i).padStart(2, "0")}.md`);
    for (const name of names) file(name);
    expect(await searchWorkspaceFilesBounded(workspace, "hit")).toEqual({ paths: names, truncated: false });
    file("sub/hit");
    expect(await searchWorkspaceFilesBounded(workspace, "hit")).toEqual({
      paths: ["sub/hit", ...names.slice(0, 29)],
      truncated: true,
    });
  });

  it("无 Git 的工作区也优先搜索深层源码，临时目录不会耗尽目录预算", async () => {
    for (const dir of ["tmp", "output", "release", ".history", "snapshot-temp"]) {
      file(`${dir}/Panel.vue`);
    }
    file("client/docs/screenshots/Panel.vue");
    file("client/src/components/sidebar/Panel.vue");

    // 预算仅够根目录、client、src、components 和 sidebar。
    expect(await searchWorkspaceFilesBounded(workspace, "Panel.vue", undefined, 5)).toEqual({
      paths: ["client/src/components/sidebar/Panel.vue"],
      truncated: true,
    });
  });

  it("路径查询优先使用枚举出的同名目录，明确指定的临时目录也能命中", async () => {
    file("src/files/report.txt");
    file("docs/files/report.txt");
    file("tmp/Files/Report.txt");
    expect(await searchWorkspaceFilesBounded(workspace, ".\\TMP\\files\\report.txt", undefined, 3)).toEqual({
      paths: ["tmp/Files/Report.txt"],
      truncated: true,
    });
    expect(await searchWorkspaceFilesBounded(workspace, "report.txt")).toEqual({
      paths: ["docs/files/report.txt", "src/files/report.txt", "tmp/Files/Report.txt"],
      truncated: false,
    });
  });

  it("精确命中后可提前收尾并标记截断，未命中时仍会搜索后面的目录", async () => {
    file("quick.txt");
    for (let i = 0; i < 260; i++) fs.mkdirSync(path.join(workspace, `folder-${i}`));
    file("tmp/later.txt");
    expect(await searchWorkspaceFilesBounded(workspace, "quick.txt")).toEqual({
      paths: ["quick.txt"],
      truncated: true,
    });
    expect(await searchWorkspaceFilesBounded(workspace, "later.txt")).toEqual({
      paths: ["tmp/later.txt"],
      truncated: false,
    });
  }, 30_000);

  it("超过扫描深度时保留浅层命中，标记结果不完整", async () => {
    file("a.txt");
    file("d/".repeat(33) + "b.txt");
    expect(await searchWorkspaceFilesBounded(workspace, ".txt")).toEqual({
      paths: ["a.txt"],
      truncated: true,
    });
  });
});
