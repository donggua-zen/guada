/**
 * Electron 运行模式变量的清理。
 *
 * 打包态后端由 Electron 主进程以 `ELECTRON_RUN_AS_NODE=1` 启动（见 electron/main.ts 生产分支：
 * `process.execPath` 是 GuaDa 可执行文件，必须靠该变量以 Node 模式跑 NestJS）。这个变量只在
 * Electron 可执行文件**启动瞬间**被读取，对已经进入 Node 模式的后端进程本身没有作用，但会随
 * `process.env` 继承给所有子进程（AI 的 run_command、集成终端、MCP、git 等）。
 *
 * 一旦出现在下游环境里，命令/终端里启动的任何 Electron 可执行文件都会退化成纯 Node：
 * `require("electron")` 返回二进制路径字符串，`app` / `BrowserWindow` 不可用。
 * 因此凡是会把后端 env 透传给子进程的地方，都要先把该变量剔除。
 *
 * 注意：Electron 按「变量是否存在」判断，赋空串（`cross-env ELECTRON_RUN_AS_NODE=`）同样生效，
 * 必须真正 delete。Windows 环境变量名大小写不敏感，这里按大写比较以覆盖大小写变体。
 */

const ELECTRON_RUN_AS_NODE_KEY = "ELECTRON_RUN_AS_NODE";

/**
 * 从 env 中原地删除 ELECTRON_RUN_AS_NODE，并返回同一个对象（便于链式调用）。
 * 默认作用于 process.env：进入 Node 模式后删除不影响当前进程，只影响之后 spawn 的子进程。
 */
export function stripElectronRunAsNodeEnv<T extends NodeJS.ProcessEnv>(
  env: T = process.env as T,
): T {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === ELECTRON_RUN_AS_NODE_KEY) {
      delete env[key];
    }
  }
  return env;
}
