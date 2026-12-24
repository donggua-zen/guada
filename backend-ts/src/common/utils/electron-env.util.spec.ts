import { stripElectronRunAsNodeEnv } from "./electron-env.util";

describe("electron-env.util", () => {
  it("原地删除 ELECTRON_RUN_AS_NODE 并保留其他变量", () => {
    const env: NodeJS.ProcessEnv = {
      ELECTRON_RUN_AS_NODE: "1",
      PATH: "/usr/bin",
      CUSTOM_FLAG: "1",
    };

    const result = stripElectronRunAsNodeEnv(env);

    expect(result).toBe(env);
    expect(result).not.toHaveProperty("ELECTRON_RUN_AS_NODE");
    expect(result.PATH).toBe("/usr/bin");
    expect(result.CUSTOM_FLAG).toBe("1");
  });

  it("按大小写不敏感删除（Windows 环境变量名不区分大小写）", () => {
    const env: NodeJS.ProcessEnv = {
      electron_run_as_node: "1",
      Electron_Run_As_Node: "0",
      KEEP: "1",
    };

    stripElectronRunAsNodeEnv(env);

    expect(Object.keys(env)).toEqual(["KEEP"]);
  });

  it("变量不存在时是无操作", () => {
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };

    expect(stripElectronRunAsNodeEnv(env)).toEqual({ PATH: "/usr/bin" });
  });
});
