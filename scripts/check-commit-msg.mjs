#!/usr/bin/env node
/**
 * 提交信息校验：由 git 的 commit-msg 钩子调用，不符合「提交规范」就以非 0 退出中止提交。
 *
 * 规则与仓库近期提交的实际约定一致（见 CONTRIBUTING.md 的「提交规范」）：
 *   <type>(<scope>)?: <简短描述>
 *   - type   feat | fix | docs | style | refactor | perf | test | build | ci | chore | revert
 *   - scope  可选，括号里写受影响的模块，如 chat、plugins、markdown
 *   - !      可选，标在冒号前，表示破坏性变更
 *   - 标题（首行）不超过 MAX_HEADER_LENGTH 个字符
 * 描述用中文还是英文不校验，正文不校验；git 自动生成的 Merge / Revert / fixup! 提交直接放行。
 *
 * 用法：
 *   node scripts/check-commit-msg.mjs <提交信息文件>      # 钩子用法
 *   node scripts/check-commit-msg.mjs --history <数量>   # 自检：按同一规则校验最近的提交
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";

const TYPES = ["feat", "fix", "docs", "style", "refactor", "perf", "test", "build", "ci", "chore", "revert"];
/** 提交历史上标题长度的 p99 约为 80 个字符，100 只用来拦真正的长篇大论 */
const MAX_HEADER_LENGTH = 100;

/** git 自动生成的提交信息，不是人写的，不校验 */
const GENERATED_PATTERNS = [
  /^Merge /i, // Merge branch 'x' into y / Merge remote-tracking branch … / Merge pull request #…
  /^Revert "/i, // git revert 生成的 Revert "<原提交标题>"
  /^(fixup|squash|amend)! /i, // git commit --fixup / --squash 生成
];

const HEADER_PATTERN = new RegExp(`^(${TYPES.join("|")})(\\([^()\\r\\n]+\\))?!?: (.+)$`);

/** 取提交信息的首行：git 模板里的注释行（# 开头）和剪刀线之后的内容都不属于提交信息 */
function extractHeader(message) {
  for (const line of message.split(/\r?\n/)) {
    if (/^# ------------------------ >8 ------------------------/.test(line)) break;
    if (/^#/.test(line)) continue;
    if (line.trim() !== "") return line.trim();
  }
  return "";
}

/** @returns {string | null} 不合规时返回原因，合规返回 null */
function findViolation(header) {
  if (header === "") return null; // 空提交信息由 git 自己报错，这里不重复拦
  if (GENERATED_PATTERNS.some((pattern) => pattern.test(header))) return null;

  if (!HEADER_PATTERN.test(header)) {
    return `首行应是 <type>(<scope>)?: <简短描述>，type 取其中之一：${TYPES.join(" | ")}`;
  }
  const length = [...header].length;
  if (length > MAX_HEADER_LENGTH) {
    return `标题（首行）${length} 个字符，超过上限 ${MAX_HEADER_LENGTH}，细节请放到正文里`;
  }
  return null;
}

/** 自检：用同一套规则校验最近 count 条提交，确认规则没有拦住仓库里正常的提交 */
function checkHistory(count) {
  const subjects = execFileSync("git", ["-c", "core.quotepath=false", "log", "-n", String(count), "--format=%s"], {
    encoding: "utf8",
  })
    .split("\n")
    .filter(Boolean);
  const failed = subjects.filter((subject) => findViolation(subject) !== null);

  console.log(`最近 ${subjects.length} 条提交：${subjects.length - failed.length} 条符合，${failed.length} 条不符合`);
  for (const subject of failed.slice(0, 10)) console.log(`  不符合：${subject}`);
  return 0;
}

function main() {
  const [arg, count] = process.argv.slice(2);

  if (arg === "--history") return checkHistory(Number(count) || 200);
  if (!arg || arg.startsWith("-")) {
    console.error("用法：node scripts/check-commit-msg.mjs <提交信息文件> | --history <数量>");
    return 1;
  }

  const header = extractHeader(fs.readFileSync(arg, "utf8"));
  const violation = findViolation(header);
  if (violation === null) return 0;

  console.error(
    [
      "提交信息不符合「提交规范」（CONTRIBUTING.md）：",
      "",
      `    ${header}`,
      "",
      "期望的格式：",
      "",
      "    <type>(<scope>)?: <简短描述>",
      "",
      `    type    ${TYPES.join(" | ")}`,
      "    scope   可选，写受影响的模块，如 chat、plugins、markdown",
      "    示例    fix(chat): 流式输出在切换会话后重复结束",
      "",
      `不合规之处：${violation}`,
      "确需跳过校验：git commit --no-verify",
    ].join("\n"),
  );
  return 1;
}

process.exit(main());
