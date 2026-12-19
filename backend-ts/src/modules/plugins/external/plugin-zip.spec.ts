import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import AdmZip from "adm-zip";
import { parsePluginSource } from "./plugin-source";
import {
  archiveZipUrl,
  buildZipCandidates,
  downloadZipCandidates,
  extractZipToDir,
} from "./plugin-zip";

function makeZip(entries: Record<string, string>): Buffer {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(entries)) {
    zip.addFile(name, Buffer.from(content, "utf8"));
  }
  return zip.toBuffer();
}

describe("plugin-zip（无 git 时的 ZIP 安装兜底）", () => {
  describe("archiveZipUrl / buildZipCandidates", () => {
    it("github 源：ref 缺省用 HEAD，带 ref 用 ref", () => {
      expect(archiveZipUrl(parsePluginSource("github:owner/repo"))).toBe(
        "https://github.com/owner/repo/archive/HEAD.zip",
      );
      expect(archiveZipUrl(parsePluginSource("github:owner/repo#main"))).toBe(
        "https://github.com/owner/repo/archive/main.zip",
      );
    });

    it("gitee 源走 repository/archive，ref 缺省 master", () => {
      expect(archiveZipUrl(parsePluginSource("gitee:owner/repo"))).toBe(
        "https://gitee.com/owner/repo/repository/archive/master.zip",
      );
      expect(archiveZipUrl(parsePluginSource("gitee:owner/repo#dev"))).toBe(
        "https://gitee.com/owner/repo/repository/archive/dev.zip",
      );
    });

    it("git: 自定义地址没有归档直链（返回空候选）", () => {
      const parsed = parsePluginSource("git:https://gitlab.example.com/team/plugin.git");
      expect(archiveZipUrl(parsed)).toBeNull();
      expect(buildZipCandidates(parsed, true)).toEqual([]);
    });

    it("镜像在前、直连兜底；关闭镜像只留直连", () => {
      const parsed = parsePluginSource("github:owner/repo#main");
      const withMirror = buildZipCandidates(parsed, true, [
        "https://ghfast.top/",
        "https://gh-proxy.com/",
      ]);
      expect(withMirror.map((c) => c.url)).toEqual([
        "https://ghfast.top/https://github.com/owner/repo/archive/main.zip",
        "https://gh-proxy.com/https://github.com/owner/repo/archive/main.zip",
        "https://github.com/owner/repo/archive/main.zip",
      ]);
      expect(withMirror.filter((c) => c.viaMirror)).toHaveLength(2);

      const directOnly = buildZipCandidates(parsed, false, ["https://ghfast.top/"]);
      expect(directOnly).toEqual([
        { url: "https://github.com/owner/repo/archive/main.zip", label: "github.com", viaMirror: false },
      ]);
    });

    it("gitee 源不套 GitHub 镜像", () => {
      const parsed = parsePluginSource("gitee:owner/repo#main");
      const list = buildZipCandidates(parsed, true, ["https://ghfast.top/"]);
      expect(list).toHaveLength(1);
      expect(list[0].viaMirror).toBe(false);
    });
  });

  describe("extractZipToDir", () => {
    let tmp: string;

    beforeEach(() => {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), "guada-plugin-zip-"));
    });

    afterEach(() => {
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    it("剥掉归档的顶层目录（{repo}-{ref}/）", async () => {
      const buf = makeZip({
        "demo-main/manifest.json": '{"id":"demo"}',
        "demo-main/index.js": "module.exports = class {};",
        "demo-main/skills/a.md": "# A",
      });
      const dest = path.join(tmp, "out");
      await extractZipToDir(buf, dest);

      expect(fs.readFileSync(path.join(dest, "manifest.json"), "utf8")).toContain("demo");
      expect(fs.existsSync(path.join(dest, "skills", "a.md"))).toBe(true);
      // 没有残留的顶层目录
      expect(fs.existsSync(path.join(dest, "demo-main"))).toBe(false);
    });

    it("归档没有唯一顶层目录时保持原结构", async () => {
      const buf = makeZip({
        "manifest.json": '{"id":"demo"}',
        "index.js": "x",
      });
      const dest = path.join(tmp, "out");
      await extractZipToDir(buf, dest);
      expect(fs.existsSync(path.join(dest, "manifest.json"))).toBe(true);
      expect(fs.existsSync(path.join(dest, "index.js"))).toBe(true);
    });

    it("拒绝路径穿越（zip slip）", async () => {
      // AdmZip.addFile 会把 `..` 归一掉，这里造好条目后直接把名字字节改成 `../`
      // （文件名不进 CRC，等长替换不破坏归档）
      const buf = makeZip({
        "demo-main/manifest.json": "{}",
        "ab/evil.txt": "boom",
      });
      // AdmZip 写 zip 时名字出现两次（本地文件头 + 中央目录），两处都要换
      const evil = Buffer.from(
        buf.toString("latin1").split("ab/evil.txt").join("../evil.txt"),
        "latin1",
      );
      await expect(extractZipToDir(evil, path.join(tmp, "out"))).rejects.toThrow(
        /非法路径/,
      );
      expect(fs.existsSync(path.join(tmp, "evil.txt"))).toBe(false);
    });
  });

  describe("downloadZipCandidates", () => {
    let server: http.Server;
    let baseUrl: string;
    let tmp: string;

    beforeAll(async () => {
      const zipBuf = makeZip({
        "demo-main/manifest.json": '{"id":"demo","name":"Demo"}',
        "demo-main/index.js": "module.exports = class {};",
      });
      server = http.createServer((req, res) => {
        if (req.url === "/good.zip") {
          res.writeHead(200, { "Content-Type": "application/zip" });
          res.end(zipBuf);
        } else {
          res.writeHead(404);
          res.end("not found");
        }
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      baseUrl = `http://127.0.0.1:${port}`;
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    beforeEach(() => {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), "guada-plugin-zip-dl-"));
    });

    afterEach(() => {
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    it("第一档失败自动换下一档，成功落地并剥离顶层目录", async () => {
      const logs: string[] = [];
      const dest = path.join(tmp, "out");
      await downloadZipCandidates(
        [
          { url: `${baseUrl}/bad.zip`, label: "mirror-a", viaMirror: true },
          { url: `${baseUrl}/good.zip`, label: "127.0.0.1", viaMirror: false },
        ],
        dest,
        { onLog: (l) => logs.push(l) },
      );

      expect(fs.existsSync(path.join(dest, "manifest.json"))).toBe(true);
      expect(fs.existsSync(path.join(dest, "demo-main"))).toBe(false);
      expect(logs.join("\n")).toMatch(/mirror-a 失败/);
      expect(logs.join("\n")).toMatch(/切换下载源/);
    });

    it("全部候选失败时抛错并汇总每档原因", async () => {
      const dest = path.join(tmp, "out");
      await expect(
        downloadZipCandidates(
          [{ url: `${baseUrl}/bad.zip`, label: "a", viaMirror: false }],
          dest,
        ),
      ).rejects.toThrow(/ZIP 下载均失败.*a（HTTP 404）/);
    });
  });
});
