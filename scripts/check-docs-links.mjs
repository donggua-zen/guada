#!/usr/bin/env node
/**
 * 文档路径校验：docs/**\/*.md 里引用的文件路径必须真实存在。
 *
 * 动机：本轮文档审计发现大量「文档写了、代码里没有」的引用（已删除的
 * scheduler-tool.provider.ts、azure-openai.adapter.ts、scripts/kb-reembed.ts…）。
 * 这类漂移机器能查，不该靠人工肉眼对比。
 *
 * 检查两类引用：
 *   1. Markdown 链接        [文案](相对路径)
 *   2. 反引号包裹的路径      `backend-ts/src/modules/xxx/yyy.ts`
 *
 * 判定：
 *   status: current（或缺省）的文档 → 失效引用计为 FAIL，进程退出码 1
 *   status: plan / historical      → 计为 WARN，不影响退出码
 *   （方案与历史文档本来就允许引用尚未存在/已删除的路径）
 *
 * 用法：
 *   node scripts/check-docs-links.mjs            # 检查 docs/
 *   node scripts/check-docs-links.mjs --all      # 连同仓库根 *.md
 *   node scripts/check-docs-links.mjs --verbose  # 打印全部通过项
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOCS_DIR = path.join(ROOT, "docs");

const argv = new Set(process.argv.slice(2));
const VERBOSE = argv.has("--verbose");
const SCAN_ROOT_MD = argv.has("--all");

/** 这些路径是示例/占位/产物/外部仓库，不参与校验 */
const IGNORED_PATTERNS = [
  /^[a-z]+:\/\//i, // http:// file:// 等任意 scheme
  /^mailto:/,
  /^#/,
  /^\/(?!\/)/, // 以 / 开头的是网页路由或绝对路径，不是仓库内相对路径
  /^\/\//,
  /^<.*>$/, // <数据目录>/xxx 这类占位
  /\.\.\./, // .../rpc.ts 这种省略写法
  /\*/, // 通配符
  /\s/, // 含空格（多为命令行片段）
  /\{\{/, // 模板占位
  /<[^>]*>/, // 任意占位符：<kbId> / <Component> / <数据目录>
  /^frontend\/dist\//, // 构建产物，不进仓库
  /^feedback\//, // 运行时 memory 目录结构，非仓库路径
  /\/\.[^/]+$/, // 隐藏文件（多为运行时产物，如 backend-ts/.wsl-test-config.json）
];

/** 反引号里只认这些扩展名，避免把 npm 包名/命令当路径 */
const PATH_EXTENSIONS = [
  ".ts", ".tsx", ".js", ".mjs", ".cjs", ".vue",
  ".json", ".yaml", ".yml", ".md", ".css", ".scss",
  ".py", ".sh", ".bat", ".ps1", ".html",
];

/**
 * 反引号路径必须**以**仓库内根目录开头。
 * 用 startsWith 而非 includes：挡住 external 仓库的 core/src/xxx.ts、
 * packages/ui/xxx.tsx 这类本仓库不存在的路径，避免刷屏假阳性。
 */
const PATH_ROOT_PREFIXES = [
  "backend-ts/", "frontend/", "electron/", "scripts/", "docs/",
  "plugins/", "build-resources/", "sandbox/", "data/", "nginx/",
  "test/", "./", "../",
];

/** docs/ 内部使用的相对前缀（相对 docs 目录解析） */
const DOCS_RELATIVE_PREFIXES = ["design/", "plugin-market/", "releases/"];

/** `a/{b,c}/d.ts` → [`a/b/d.ts`, `a/c/d.ts`]（只展开一层，够用） */
function expandBraces(ref) {
  const m = ref.match(/^(.*?)\{([^{}]+)\}(.*)$/);
  if (!m) return [ref];
  return m[2].split(",").map((part) => `${m[1]}${part.trim()}${m[3]}`);
}

function walkMarkdown(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      walkMarkdown(full, out);
    } else if (entry.name.endsWith(".md")) {
      out.push(full);
    }
  }
  return out;
}

/** 读取文档头部的 status（简易 frontmatter 解析，不引依赖） */
function readStatus(content) {
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return "current";
  const line = m[1].match(/^status:\s*(\S+)/m);
  return line ? line[1].trim() : "current";
}

function looksLikePath(candidate) {
  if (candidate.length < 3 || candidate.length > 200) return false;
  if (!candidate.includes("/")) return false;
  if (IGNORED_PATTERNS.some((re) => re.test(candidate))) return false;
  const hasExt = PATH_EXTENSIONS.some((ext) => candidate.endsWith(ext));
  if (!hasExt) return false;
  // 必须以仓库根目录开头（或 docs 内部相对前缀），否则视为外部仓库/包路径
  const rooted = PATH_ROOT_PREFIXES.some((p) => candidate.startsWith(p));
  const docsRelative = DOCS_RELATIVE_PREFIXES.some((p) => candidate.startsWith(p));
  return rooted || docsRelative;
}

/**
 * 解析引用：相对文档目录 → docs/ → 仓库根 → 各子项目根。
 *
 * 子项目根是必要的：文档普遍用 `test/xxx.spec.ts`、`scripts/kb-eval.ts`、
 * `plugins/toolkit/toolkit.ts` 这类「省略 backend-ts/src 前缀」的简写，
 * 不补基座会全是假阳性。多个基座都命中/都不命中时以首个存在的为准。
 */
const RESOLVE_BASES = [
  ROOT,
  path.join(ROOT, "backend-ts"),
  path.join(ROOT, "backend-ts", "src"),
  path.join(ROOT, "backend-ts", "src", "modules"),
  path.join(ROOT, "frontend"),
  path.join(ROOT, "frontend", "src"),
  DOCS_DIR,
];

function resolveRef(docPath, ref) {
  const cleaned = ref.replace(/[#?].*$/, "").replace(/^\.\//, "");
  const bases = [path.dirname(docPath), ...RESOLVE_BASES];
  for (const base of bases) {
    const abs = path.resolve(base, cleaned);
    if (fs.existsSync(abs)) return abs;
  }
  return null;
}

function extractRefs(content) {
  /** @type {{ref: string, line: number, kind: string}[]} */
  const refs = [];
  const lines = content.split(/\r?\n/);

  lines.forEach((text, idx) => {
    const line = idx + 1;
    // 删除线内容视为「已移除」的历史说明，不参与校验
    const scanText = text.replace(/~~[\s\S]*?~~/g, "");

    // 1. markdown 链接
    const linkRe = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    let m;
    while ((m = linkRe.exec(scanText)) !== null) {
      const target = m[1];
      if (!IGNORED_PATTERNS.some((re) => re.test(target))) {
        if (target.endsWith(".md") || target.includes("/")) {
          refs.push({ ref: target, line, kind: "link" });
        }
      }
    }

    // 2. 反引号包裹的路径
    const codeRe = /`([^`\n]+)`/g;
    while ((m = codeRe.exec(scanText)) !== null) {
      const target = m[1].trim();
      if (looksLikePath(target)) {
        refs.push({ ref: target, line, kind: "code" });
      }
    }
  });

  return refs;
}

function main() {
  const files = walkMarkdown(DOCS_DIR);
  if (SCAN_ROOT_MD) {
    for (const entry of fs.readdirSync(ROOT, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".md")) {
        files.push(path.join(ROOT, entry.name));
      }
    }
  }

  const failures = [];
  const warnings = [];
  let checked = 0;

  for (const file of files) {
    const content = fs.readFileSync(file, "utf8");
    const status = readStatus(content);
    const strict = status === "current";
    const rel = path.relative(ROOT, file).split(path.sep).join("/");

    // 同一篇里同一路径只报一次（取首次出现的行号）
    const seen = new Map();
    for (const { ref, line, kind } of extractRefs(content)) {
      if (seen.has(ref)) continue;
      seen.set(ref, line);
      checked++;
      // 花括号展开：`{zh-CN,en-US}` 任一分支命中即算通过
      const resolved = expandBraces(ref).some((alt) => resolveRef(file, alt));
      if (resolved) {
        if (VERBOSE) console.log(`  ok   ${rel}:${line}  ${ref}`);
        continue;
      }
      const item = { doc: rel, line, ref, kind, status };
      (strict ? failures : warnings).push(item);
    }
  }

  const report = (title, items) => {
    if (!items.length) return;
    console.log(`\n${title}（${items.length}）`);
    let lastDoc = "";
    for (const it of items) {
      if (it.doc !== lastDoc) {
        console.log(`\n  ${it.doc}  [status: ${it.status}]`);
        lastDoc = it.doc;
      }
      console.log(`    :${it.line}  ${it.ref}`);
    }
  };

  report("✗ 失效引用", failures);
  report("⚠ 失效引用（方案/历史文档，仅提示）", warnings);

  console.log(
    `\n共校验 ${files.length} 篇文档 / ${checked} 处路径引用：` +
      `${failures.length} 处失效，${warnings.length} 处提示。`,
  );

  if (failures.length) {
    console.log("\n修复方式：改路径，或把文档 frontmatter 标为 status: plan / historical（若本就描述未来/历史形态）。");
    process.exit(1);
  }
}

main();
