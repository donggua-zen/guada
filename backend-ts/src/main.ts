import { NestFactory } from "@nestjs/core";
import { ValidationPipe, INestApplication } from "@nestjs/common";
import { WinstonModule } from 'nest-winston';
import { AppModule } from "./app.module";
import { WorkRegistryService } from "./modules/work/work-registry.service";
import { AllExceptionsFilter } from "./common/filters/all-exceptions.filter";
import { resolveAttachmentResponseHeaders } from "./common/utils/attachment-serving.util";
import { createWinstonConfig } from './common/logger/winston.config';
import { RequestTimingInterceptor } from "./common/interceptors/request-timing.interceptor";
import { createHttpCompression } from "./common/middleware/http-compression.middleware";
import { createCsrfMiddleware } from "./common/middleware/csrf.middleware";
import { allowedOriginsFromEnv } from "./common/utils/origin.util";
import { SESSION_COOKIE_NAME } from "./modules/auth/session-cookie.service";
import { resolveSessionsBasePath } from "./common/utils/session-path.util";
import { stripElectronRunAsNodeEnv } from "./common/utils/electron-env.util";
import * as express from "express";
import * as path from "path";
import * as fs from "fs";

// 打包态后端由 Electron 以 ELECTRON_RUN_AS_NODE=1 启动（见 electron/main.ts 生产分支）。
// 该变量只在 Electron 启动瞬间决定运行模式，对已进入 Node 模式的当前进程无用，但会被所有
// 子进程继承（run_command / 终端 / MCP / git 等），使其中任何 Electron 可执行文件退化成
// 纯 Node。这里在入口尽早剔除，只影响下游；当前进程仍是 Electron 内置 Node。
stripElectronRunAsNodeEnv();

// 日志目录基于 __dirname 解析（backend-ts/logs），不依赖 cwd：全局异常处理器
// 在 bootstrap 的 chdir 之前注册，必须现在就能拿到日志目录
const logsDir = process.env.LOGS_DIR || path.join(__dirname, "..", "logs");
if (!fs.existsSync(logsDir)) {
  fs.mkdirSync(logsDir, { recursive: true });
}
const logger = WinstonModule.createLogger(createWinstonConfig(logsDir));

/**
 * 进程级致命错误兜底。
 * 不兜底的后果：进程级异常只打 stderr，Electron 又只监控 npx 包装进程（不触发崩溃弹窗
 * /backend-crash.log），现场即丢失。这里落盘 winston error 日志后保持 Node 默认的退出语义。
 * 注意：ts-node-dev 不会因为子进程退出而重启它（lib/index.js 的 child.on('exit') 只清空引用），
 * 只有文件变更触发 restart() 才会再 start() —— 所以本函数的每次退出在 dev 下都可能表现为
 * 「后端长时间不可用」，直到下次改文件或重启应用。
 */
function logFatal(kind: string, err: unknown): void {
  const error = err instanceof Error ? err : new Error(String(err));
  console.error(`[FATAL] ${kind}: ${error.stack || error.message}`);
  try {
    logger.error(`进程级 ${kind}: ${error.message}`, { stack: error.stack });
  } catch {
    // 日志系统自身异常时以 stderr 为准
  }
  // winston 是异步流，紧跟 process.exit(1) 的 error 条目可能来不及落盘（"现场丢失"）。
  // 这里同步追加一行 last-breath（含 uptime/rss/原因），保证每次 logFatal 都留下痕迹。
  lastBreath(`logFatal ${kind}: ${String(error.message).slice(0, 300)}`);
  process.exit(1);
}

process.on("uncaughtException", (err) => logFatal("uncaughtException", err));
process.on("unhandledRejection", (reason) => logFatal("unhandledRejection", reason));

/**
 * stdout/stderr 管道断裂不算致命错误。
 * dev 模式下后端 stdout 是 Electron 持有的命名管道（经 cmd/npx/ts-node-dev 继承），
 * 包装链任一环退出后，下一次 console 写入即抛 EPIPE；该错误以 uncaughtException 形式
 * 冒泡，被 logFatal 当成致命错误 process.exit(1)，导致整个后端静默自杀（2026-09-21
 * 06:16 现场：error 日志只有 3 条 "进程级 uncaughtException: EPIPE: broken pipe, write"，
 * 栈顶是 winston Console 传输）。服务本身与此无关，吞掉流错误即可继续运行。
 */
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (err: NodeJS.ErrnoException) => {
    if (err?.code === "EPIPE" || err?.code === "EOF") return;
    logFatal("stdioError", err);
  });
}

/**
 * 「临终呼吸」同步记录：判定死亡性质的最后一块拼图。
 * winston 是异步流，进程被杀时必然丢日志；这里用 appendFileSync 直写，
 * 四种结果分别对应四种死法：
 *   - 有 exit(N) 行          → 走的是正常/半正常退出路径（含 logFatal 的 exit(1)）
 *   - 有 beforeExit 行       → 事件循环被抽空（所有句柄被关），不是被杀
 *   - 有 signal SIGxxx 行    → 收到可捕获信号（ts-node-dev 重启 / SIGBREAK 关窗）
 *   - 什么都没有             → TerminateProcess 强杀或原生 AV，句柄级退出，无任何 JS 执行机会
 */
const lastBreathPath = path.join(logsDir, "backend-last-breath.log");
function lastBreath(why: string): void {
  try {
    const mem = process.memoryUsage();
    fs.appendFileSync(
      lastBreathPath,
      `${new Date().toISOString()} pid=${process.pid} ${why}` +
        ` uptime=${process.uptime().toFixed(1)}s rss=${Math.round(mem.rss / 1048576)}MB\n`,
    );
  } catch {
    // 临终记录不得改变退出语义
  }
}
let nestApp: INestApplication | null = null;
let shuttingDown = false;

/**
 * 信号/宿主退出统一收尾：先 app.close() 触发 Nest shutdown 钩子（进程 reaper、
 * PTY/远程 job 清理），最多等 5s；超时或重复信号才强制退出。
 */
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    lastBreath(`signal ${signal} (forced)`);
    process.exit(1);
  }
  shuttingDown = true;
  lastBreath(`signal ${signal}`);
  const timer = setTimeout(() => process.exit(1), 5_000);
  timer.unref();
  try {
    // 先静默 Registry 通知，再跑各模块 reaper。
    nestApp?.get(WorkRegistryService, { strict: false }).beginShutdown();
  } catch {
    // 应用尚未初始化完成
  }
  try {
    await nestApp?.close();
  } catch (error) {
    console.error("关闭应用时出错:", error);
  }
  clearTimeout(timer);
  process.exit(0);
}

process.on("exit", (code) => lastBreath(`exit(${code})`));
process.on("beforeExit", (code) => lastBreath(`beforeExit(${code}) 事件循环耗尽`));
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP", "SIGBREAK"] as const) {
  process.on(sig, () => {
    void shutdown(sig);
  });
}

/**
 * 旧 Prisma 主库提示：新版本不再读取 ai_chat.db。
 * 仅当「旧库存在且 _meta.db 不存在」时告警，避免已迁移用户误报。
 * 不引入任何 Prisma 依赖，只做文件存在性检查。
 */
function warnIfLegacyDatabaseUnmigrated(): void {
  const sessionsBase = resolveSessionsBasePath();
  if (fs.existsSync(path.join(sessionsBase, "_meta.db"))) return;

  const dataRoots = new Set(
    [
      process.env.USERDATA_DIR,
      process.env.SESSION_DATA_DIR,
      path.dirname(sessionsBase),
      process.cwd(),
    ].filter((value): value is string => !!value),
  );
  const candidates = [...dataRoots].flatMap((root) => [
    path.join(root, "data", "ai_chat.db"),
    path.join(root, "ai_chat.db"),
  ]);
  const legacy = candidates.find((candidate) => fs.existsSync(candidate));
  if (!legacy) return;

  logger.warn(
    `检测到旧版 Prisma 主库但尚未完成文件化迁移: ${legacy}\n` +
      `当前版本不再读取 ai_chat.db。请先安装 v1.0.8 启动一次完成迁移，` +
      `再升级到当前版本。旧库文件不会被删除。`,
  );
}

async function bootstrap() {
  // 修正工作目录到 backend-ts 根目录，确保 bundled-skills/、skills/ 等路径可预测
  const backendRoot = path.resolve(__dirname, '..');
  if (process.cwd() !== backendRoot) {
    process.chdir(backendRoot);
    console.log(`工作目录已修正: ${backendRoot}`);
  }

  warnIfLegacyDatabaseUnmigrated();

  // 创建应用实例并配置 Winston 日志
  const app = await NestFactory.create(AppModule, { logger });
  nestApp = app;

  // 设置全局 API 前缀
  app.setGlobalPrefix("api/v1");

  // 反向代理后还原协议与来源：nginx 会传 X-Forwarded-Proto；会话 Cookie 的 Secure
  // 属性与 CSRF 的同源判断都依赖它。由 TRUST_PROXY 显式开启（Docker 默认开）。
  const trustProxy = process.env.TRUST_PROXY;
  if (trustProxy && trustProxy !== "0" && trustProxy !== "false") {
    const instance = app.getHttpAdapter().getInstance() as unknown as {
      set: (key: string, value: unknown) => void;
    };
    instance.set(
      "trust proxy",
      trustProxy === "true"
        ? true
        : /^\d+$/.test(trustProxy)
          ? Number(trustProxy)
          : trustProxy,
    );
  }

  // 允许的来源：同源请求（无 Origin）始终放行；跨源的显式白名单由 ALLOWED_ORIGINS
  // 配置（非生产环境自动补 Vite 开发源）。CORS 与 CSRF 共用这一份列表。
  const allowedOrigins = allowedOriginsFromEnv();

  // JSON API 一律禁止浏览器/中间层缓存：移动端浏览器会对无 Cache-Control 的 GET 做
  // 启发式缓存，坏响应（中间层注入/截断）被缓存后用户刷新也无法自愈（曾致
  // "加载消息失败 Se.events is not iterable" 刷新无效）。controller 内后执行的
  // setHeader（资源 immutable / git no-cache 等）会覆盖此值，不受影响。
  app.use("/api/v1", (_req: express.Request, res: express.Response, next: express.NextFunction) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  // 增强对中文文件名的支持
  app.use(express.urlencoded({ extended: true, limit: "50mb" }));
  app.use(express.json({ limit: "50mb" }));

  // 响应压缩（br 优先 / gzip 兜底）：事件页与 SPA 产物体积大，低带宽访问
  // （手机经 SSH 反向隧道）靠它把下行字节降到 1/4~1/8。必须挂在所有
  // express.static 之前才能覆盖静态资源与 SPA 兜底路由。
  // HTTP_COMPRESSION=off 可整条旁路（出问题时的 kill switch）。
  app.use(createHttpCompression());

  // CSRF 纵深：会话 Cookie 已用 SameSite=Strict（跨站请求不带 Cookie），这里再校验
  // Origin / Sec-Fetch-Site，覆盖登录类端点与老浏览器的场景。
  app.use(
    createCsrfMiddleware({
      allowedOrigins,
      sessionCookieName: SESSION_COOKIE_NAME,
    }),
  );

  // 基础静态文件目录（程序自带资源，如图片、模型等）
  const staticPath = process.env.STATIC_DIR || path.join(__dirname, "..", "static");
  const staticPrefix = process.env.STATIC_URL || "/static";

  console.log(`基础静态目录: ${staticPath} -> ${staticPrefix}`);
  app.use(
    staticPrefix,
    express.static(staticPath, {
      setHeaders: (res, filePath) => {
        // 确保静态资源响应头支持 UTF-8
        res.setHeader("Content-Disposition", "inline; charset=utf-8");
      },
    }),
  );

  // 上传文件目录（用户数据，持久化存储）
  const uploadPhysicalRoot = process.env.UPLOAD_ROOT_DIR;
  const uploadPublicPrefix = process.env.UPLOAD_URL_PREFIX || "/uploads";

  if (uploadPhysicalRoot && uploadPublicPrefix) {
    const resolvedPath = path.resolve(uploadPhysicalRoot);

    // 确保上传目录存在
    if (!fs.existsSync(resolvedPath)) {
      fs.mkdirSync(resolvedPath, { recursive: true });
      console.log(`创建上传目录: ${resolvedPath}`);
    }

    console.log(`上传文件目录: ${resolvedPath} -> ${uploadPublicPrefix}`);
    app.use(
      uploadPublicPrefix,
      express.static(resolvedPath, {
        setHeaders: (res, filePath) => {
          // 只有位图 inline，其余强制下载（见 attachment-serving.util 的说明）
          const headers = resolveAttachmentResponseHeaders(filePath);
          for (const [key, value] of Object.entries(headers)) {
            res.setHeader(key, value);
          }
        },
      }),
    );
  } else {
    console.warn("⚠️  上传目录配置未设置（UPLOAD_ROOT_DIR 或 UPLOAD_URL_PREFIX），跳过挂载");
  }

  // 智能体目录（智能体定义与头像的权威来源）：只暴露目录内资源（头像等），
  // AGENT.md 由 API 提供，无需静态直出
  const agentsPhysicalRoot =
    process.env.AGENTS_DATA_DIR ||
    (process.env.USERDATA_DIR
      ? path.join(process.env.USERDATA_DIR, "agents")
      : path.join(process.cwd(), "data", "agents"));
  const agentsPublicPrefix = process.env.AGENTS_URL_PREFIX || "/agents";
  try {
    fs.mkdirSync(agentsPhysicalRoot, { recursive: true });
    console.log(`智能体目录: ${agentsPhysicalRoot} -> ${agentsPublicPrefix}`);
    app.use(
      agentsPublicPrefix,
      express.static(path.resolve(agentsPhysicalRoot), {
        index: false,
        setHeaders: (res) => {
          res.setHeader("Content-Disposition", "inline; charset=utf-8");
        },
      }),
    );
  } catch (err) {
    console.warn(`⚠️  智能体目录挂载失败: ${String(err)}`);
  }

  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalInterceptors(new RequestTimingInterceptor());

  // 全局 ValidationPipe：whitelist=true 自动剔除 DTO 未声明的字段
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
    }),
  );

  // Cookie 会话要求来源边界收紧：同源请求（浏览器不发 Origin 或发自身 origin）放行；
  // 跨源只认显式白名单。原来的 `origin: true` 会把任意站点反射成允许来源，配合
  // credentials 等于对会话 Cookie 门户洞开。
  app.enableCors({
    origin: (
      origin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void,
    ) => {
      if (!origin) return callback(null, true);
      return callback(null, allowedOrigins.includes(origin));
    },
    credentials: true,
    maxAge: 600,
  });

  // 局域网访问（可选）：把打包的前端 SPA 也交给后端 serve，手机等局域网设备
  // 直接访问 http://<主机IP>:<端口>/ 即可使用，无需 nginx。必须挂在所有
  // API/静态路由之后，避免吞掉 /api、/uploads 等前缀。
  // Electron 端默认不传此变量，行为不变。
  const frontendDistDir = process.env.FRONTEND_DIST_DIR;
  if (frontendDistDir) {
    const indexHtml = path.join(frontendDistDir, "index.html");
    if (fs.existsSync(indexHtml)) {
      app.use(
        express.static(frontendDistDir, {
          index: false,
          // 移动端浏览器会对无 Cache-Control 的 HTML 做启发式缓存：发版后旧壳
          // 指向已删除的 hash chunk，刷新也无法自愈。HTML 一律走协商缓存。
          setHeaders: (res, filePath) => {
            if (filePath.endsWith("index.html")) {
              res.setHeader("Cache-Control", "no-cache");
            }
          },
        }),
      );
      // 路由兜底：无扩展名的 GET 一律返回 index.html。这里不能 sendFile 了事 ——
      // Electron 构建产物是 base './'（loadFile 需要相对路径），而浏览器端是
      // history 路由，刷新 /setting/general 时相对资源会被解析成
      // /setting/assets/... 导致白屏。注入 <base href="/"> 把资源锚回根路径。
      // 每次读盘不缓存：dev 下前端重新 build 后不用重启后端。
      app.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
        if (req.method !== "GET" || /^\/(api|static|uploads|agents)\//.test(req.path)) {
          return next();
        }
        if (path.extname(req.path)) {
          return next(); // 不存在的资产文件保持 404，不拿 HTML 顶替
        }
        let html: string;
        try {
          html = fs.readFileSync(indexHtml, "utf8");
        } catch (err) {
          console.error("读取前端 index.html 失败:", err);
          return res.status(500).send("frontend index.html unavailable");
        }
        if (!/<base\s/i.test(html)) {
          html = html.replace(/<head>/i, '<head><base href="/">');
        }
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        // 同上：SPA 壳不缓存，避免移动端拿到旧 index.html 后资源 404
        res.setHeader("Cache-Control", "no-cache");
        res.send(html);
      });
      console.log(`前端 SPA 目录: ${frontendDistDir}`);
    } else {
      console.warn(`⚠️  FRONTEND_DIST_DIR 配置了但找不到 index.html，跳过 SPA 挂载: ${frontendDistDir}`);
    }
  }

  // 监听地址：由宿主（Electron）通过 LISTEN_HOST 显式指定（局域网开启时 0.0.0.0，
  // 否则 127.0.0.1）。未指定时保持历史行为绑所有网卡（docker 等 Web 部署依赖）。
  const listenHost = process.env.LISTEN_HOST || "0.0.0.0";
  // 支持通过环境变量 PORT 指定端口，若未指定则使用 0 让系统自动分配可用端口
  const port = process.env.PORT ? parseInt(process.env.PORT, 10) : 0;
  await app.listen(port, listenHost);
  const address = app.getHttpServer().address();
  const actualPort = typeof address === 'string' ? address.split(':').pop() : address.port;

  // BASE_URL=__auto__ 时保持相对路径：资源地址由前端按同源解析（Web 与桌面协议代理
  // 都是同源），不再把 http://localhost:<动态端口> 写进响应体。显式配置 BASE_URL 的
  // 部署仍返回绝对地址。见 UrlService.toResourceAbsoluteUrl。

  console.log(`Application is running on: http://localhost:${actualPort} (host: ${listenHost})`);
  if (listenHost === "0.0.0.0") {
    console.log(`局域网访问已开启: http://<本机IP>:${actualPort}/`);
  }

  // 通过 Bridge 通道向 Electron 上报端口
  const bridgePipePath = process.env.GUADA_BRIDGE_PATH;
  if (bridgePipePath) {
    try {
      const { BridgeClient } = await import("./modules/bridge/bridge-client");
      // 获取已初始化的 BridgeClient 实例
      const bridgeClient = app.get(BridgeClient);
      await bridgeClient.ready;
      // pid：dev 模式下 Electron 持有的是 cmd/npx 包装进程，真实后端是孙进程，
      // 上报自身 pid 让 Electron 能为真正的进程挂上退出码监视
      // host：实际绑定地址，Electron 据此判断局域网访问是否真正生效（设置页 URL 展示）
      bridgeClient.emit("port_ready", { port: actualPort, pid: process.pid, host: listenHost });
      console.log(`已通过 Bridge 上报端口: ${actualPort}`);

      // 监听 Electron 退出信号，优雅关闭
      bridgeClient.on("shutdown", async () => {
        console.log("收到 Bridge shutdown 信号，正在优雅关闭...");
        try {
          // 先静默 Registry 通知，再跑各模块 reaper。
          try {
            app.get(WorkRegistryService, { strict: false }).beginShutdown();
          } catch {}
          // 强制关闭所有 HTTP 连接（包括 keep-alive），使 app.close() 不再挂起
          const server = app.getHttpServer();
          if (typeof (server as any).closeAllConnections === "function") {
            (server as any).closeAllConnections();
          }
          // app.close() 可能因残留连接挂起，设 5s 超时兜底（留给 shutdown reaper）
          await Promise.race([
            app.close(),
            new Promise((resolve) => setTimeout(resolve, 5000)),
          ]);
        } catch (e) {
          console.error("关闭应用时出错:", e);
        }
        process.exit(0);
      });
    } catch (err: any) {
      console.warn("通过 Bridge 上报端口失败:", err?.message || err);
    }
  } else {
    console.log("非 Electron 环境，跳过端口上报");
  }
}
bootstrap().catch((err) => logFatal("bootstrap", err));
