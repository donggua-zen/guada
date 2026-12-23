import * as path from "path";

/** 用户可写智能体根目录 */
export function resolveAgentsDir(): string {
  return (
    process.env.AGENTS_DATA_DIR ||
    (process.env.USERDATA_DIR
      ? path.join(process.env.USERDATA_DIR, "agents")
      : path.join(process.cwd(), "data", "agents"))
  );
}

/** 随包发布的只读默认助手模板根 */
export function resolveBundledAgentsDir(): string {
  return (
    process.env.BUNDLED_AGENTS_DIR || path.join(process.cwd(), "bundled-agents")
  );
}
