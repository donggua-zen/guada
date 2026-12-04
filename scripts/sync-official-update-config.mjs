#!/usr/bin/env node
/**
 * 发版后同步官网 check_update 数据。
 *
 * 读取 GitCode release 上的 latest.yml（electron-builder 生成，含文件名 / sha512 / size），
 * 写入 ai_web 的 backend/config.json 的 downloads.win，供客户端就地下载使用。
 *
 * 用法：
 *   node scripts/sync-official-update-config.mjs
 *   node scripts/sync-official-update-config.mjs --version 1.0.6 --config ../ai_web/backend/config.json
 *   node scripts/sync-official-update-config.mjs --file ./release/latest.yml --dry-run
 *
 * 参数：
 *   --version <x.y.z>     默认读取根 package.json
 *   --config <path>       默认 ../ai_web/backend/config.json
 *   --file <path>         改用本地 latest.yml（默认从 GitCode 拉取）
 *   --mac-file <path>     可选：本地 latest-mac-arm64.yml，用于写入 downloads.mac（macOS 应用内更新）
 *   --linux-file <path>   可选：本地 latest-linux.yml，用于写入 downloads.linux（Linux deb 应用内更新）
 *   --version-code <n>    手动指定 versionCode（默认按 major*100 + minor*10 + patch 计算）
 *   --date <YYYY-MM-DD>   默认今天
 *   --description <text>  覆盖更新说明（默认保留 config 现有值）
 *   --mandatory           标记为强制更新（默认保留原值）
 *   --dry-run             只打印结果，不写文件
 *   --skip-verify         跳过下载地址可达性检查
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const GITCODE_REPO = "https://gitcode.com/donggua_sherlock/GuaDaAI";
const GITHUB_REPO = "donggua-zen/guada";

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    if (key === "dry-run" || key === "skip-verify" || key === "mandatory") {
      args[key] = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`参数 --${key} 缺少值`);
    }
    args[key] = value;
    i += 1;
  }
  return args;
}

function computeVersionCode(version) {
  const parts = version.split(".").map((part) => parseInt(part, 10) || 0);
  const [major = 0, minor = 0, patch = 0] = parts;
  return major * 100 + minor * 10 + patch;
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

async function fetchText(url) {
  const response = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`请求 ${url} 失败：HTTP ${response.status}`);
  }
  return response.text();
}

async function verifyDownloadUrl(url) {
  // GitCode 会 302 到预签名 CDN，fetch 会自动跟随。
  try {
    const head = await fetch(url, {
      method: "HEAD",
      redirect: "follow",
      signal: AbortSignal.timeout(20_000),
    });
    if (head.ok) return true;
  } catch {
    // HEAD 不被支持时继续用 Range 探测
  }

  try {
    const probe = await fetch(url, {
      method: "GET",
      headers: { Range: "bytes=0-0" },
      redirect: "follow",
      signal: AbortSignal.timeout(20_000),
    });
    await probe.body?.cancel().catch(() => undefined);
    return probe.ok || probe.status === 206;
  } catch {
    return false;
  }
}

async function waitForAsset(url, label, attempts = 12, delayMs = 10_000) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (await verifyDownloadUrl(url)) {
      console.log(`  ✓ ${label} 已就绪`);
      return true;
    }
    console.log(`  … ${label} 尚未就绪（${attempt}/${attempts}）：${url}`);
    if (attempt < attempts) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return false;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
  );
  const version = String(args.version || pkg.version).replace(/^v/, "");
  const latestYmlUrl = `${GITCODE_REPO}/releases/download/v${version}/latest.yml`;
  const configPath = path.resolve(
    repoRoot,
    args.config || path.join("..", "ai_web", "backend", "config.json"),
  );

  if (!fs.existsSync(configPath)) {
    throw new Error(`官网配置不存在：${configPath}`);
  }

  let ymlContent;
  if (args.file) {
    const ymlPath = path.resolve(repoRoot, args.file);
    if (!fs.existsSync(ymlPath)) {
      throw new Error(`latest.yml 不存在：${ymlPath}`);
    }
    ymlContent = fs.readFileSync(ymlPath, "utf8");
    console.log(`读取本地 latest.yml：${ymlPath}`);
    console.log("（仍会校验 GitCode 上的 latest.yml，避免客户端差量 feed 404）");
  } else {
    console.log(`拉取 GitCode latest.yml：${latestYmlUrl}`);
    ymlContent = await fetchText(latestYmlUrl);
  }

  const meta = yaml.load(ymlContent);
  const file = Array.isArray(meta?.files) ? meta.files[0] : null;
  if (!file?.url || !file?.sha512) {
    throw new Error("latest.yml 缺少 files[0].url 或 sha512");
  }

  const fileName = path.basename(decodeURIComponent(String(file.url)));
  // GitCode 附件名允许空格并保留原名；encodeURIComponent 保证 URL 可直接请求。
  const downloadUrl = `${GITCODE_REPO}/releases/download/v${version}/${encodeURIComponent(fileName)}`;
  // 差量更新依赖同目录的 .blockmap；electron-updater 也会按此规则推导。
  const blockmapUrl = `${downloadUrl}.blockmap`;
  const size = Number(file.size || 0);

  // macOS 应用内更新：downloads.mac 指向 arm64 dmg（Intel 实验版仍走官网手动安装）。
  // 元数据由 --mac-file 传入（通常是 arm64 job 的 latest-mac.yml），避免被 x64 job 的
  // latest-mac.yml 覆盖；未提供时保留旧值并提示。
  let macDownload = null;
  if (args["mac-file"]) {
    const macPath = path.resolve(repoRoot, args["mac-file"]);
    if (!fs.existsSync(macPath)) throw new Error(`latest-mac.yml 不存在：${macPath}`);
    const macMeta = yaml.load(fs.readFileSync(macPath, "utf8"));
    const macFile = Array.isArray(macMeta?.files) ? macMeta.files[0] : null;
    if (!macFile?.url || !macFile?.sha512) {
      throw new Error("latest-mac.yml 缺少 files[0].url 或 sha512");
    }
    const macName = path.basename(decodeURIComponent(String(macFile.url)));
    macDownload = {
      url: `${GITCODE_REPO}/releases/download/v${version}/${encodeURIComponent(macName)}`,
      fileName: macName,
      sha512: String(macFile.sha512),
      size: Number(macFile.size || 0),
    };
  }

  // Linux 应用内更新：downloads.linux 指向 deb（AppImage 暂不发、不自更新）。
  let linuxDownload = null;
  if (args["linux-file"]) {
    const linuxPath = path.resolve(repoRoot, args["linux-file"]);
    if (!fs.existsSync(linuxPath)) throw new Error(`latest-linux.yml 不存在：${linuxPath}`);
    const linuxMeta = yaml.load(fs.readFileSync(linuxPath, "utf8"));
    const linuxFile = Array.isArray(linuxMeta?.files) ? linuxMeta.files[0] : null;
    if (!linuxFile?.url || !linuxFile?.sha512) {
      throw new Error("latest-linux.yml 缺少 files[0].url 或 sha512");
    }
    const linuxName = path.basename(decodeURIComponent(String(linuxFile.url)));
    linuxDownload = {
      url: `${GITCODE_REPO}/releases/download/v${version}/${encodeURIComponent(linuxName)}`,
      fileName: linuxName,
      sha512: String(linuxFile.sha512),
      size: Number(linuxFile.size || 0),
    };
  }

  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const next = {
    ...config,
    version,
    versionCode: args["version-code"]
      ? Number(args["version-code"])
      : computeVersionCode(version),
    publishDate: args.date || today(),
    downloads: {
      ...(config.downloads || {}),
      win: {
        url: downloadUrl,
        fileName,
        sha512: String(file.sha512),
        size,
        blockmapUrl,
      },
      ...(macDownload ? { mac: macDownload } : {}),
      ...(linuxDownload ? { linux: linuxDownload } : {}),
    },
  };
  if (!macDownload && next.downloads.mac) {
    console.warn("⚠️  未提供 --mac-file，downloads.mac 保留旧值，请在发版时更新");
  }
  if (!linuxDownload && next.downloads.linux) {
    console.warn("⚠️  未提供 --linux-file，downloads.linux 保留旧值，请在发版时更新");
  }

  if (args.description) next.description = String(args.description);
  if (args.mandatory) next.mandatory = true;

  console.log("");
  console.log("将写入官网配置：");
  console.log(`  文件：${configPath}`);
  console.log(`  版本：${next.version}（versionCode ${next.versionCode}）`);
  console.log(`  安装包：${fileName}（${(size / 1024 / 1024).toFixed(1)} MB）`);
  console.log(`  下载地址：${downloadUrl}`);
  console.log(`  blockmap：${blockmapUrl}`);
  console.log(`  latest.yml：${latestYmlUrl}`);
  console.log(`  sha512：${String(file.sha512).slice(0, 24)}...`);
  console.log(`  GitHub 备用：https://github.com/${GITHUB_REPO}/releases/download/v${version}/${fileName}`);
  if (macDownload) {
    console.log(`  macOS 应用内更新：${macDownload.fileName}（${(macDownload.size / 1024 / 1024).toFixed(1)} MB）`);
    console.log(`    ${macDownload.url}`);
  }
  if (linuxDownload) {
    console.log(`  Linux 应用内更新：${linuxDownload.fileName}（${(linuxDownload.size / 1024 / 1024).toFixed(1)} MB）`);
    console.log(`    ${linuxDownload.url}`);
  }
  console.log("");

  if (args["dry-run"]) {
    console.log("--dry-run：未写入文件。");
    return;
  }

  if (!args["skip-verify"]) {
    // 差量下载需要三件套同时就绪：安装包、blockmap、latest.yml。
    // 上传脚本是串行的，实测在只传完安装包时就更新官网配置，会让客户端
    // 读 latest.yml 404 并回退整包，因此这里轮询等待（最多约 2 分钟）。
    console.log("等待安装包、blockmap 与 latest.yml 在 GitCode 就绪（最多约 2 分钟）...");
    const checks = [
      { label: "安装包", url: downloadUrl },
      { label: "blockmap", url: blockmapUrl },
      { label: "latest.yml", url: latestYmlUrl },
    ];
    const results = await Promise.all(
      checks.map((check) => waitForAsset(check.url, check.label)),
    );
    if (results.some((ok) => !ok)) {
      throw new Error(
        "GitCode 附件尚未全部就绪，已停止写入官网配置。\n" +
          "请确认 upload-gitcode-release.mjs 已上传安装包、.blockmap 和 latest.yml 后重试；" +
          "紧急情况下可显式加 --skip-verify，但客户端可能回退整包下载。",
      );
    }
    console.log("安装包、blockmap、latest.yml 均已就绪。");
  }

  fs.writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  console.log(`已写入 ${configPath}`);
  console.log("下一步：部署 ai_web 后端使 check_update 返回新数据。");
}

main().catch((error) => {
  console.error(`[sync-update-config] ${error.message || error}`);
  process.exit(1);
});
