import * as fs from "fs";
import * as path from "path";

/**
 * 防漂移：v6 PluginContext 的服务名与文档必须同步。
 * v5 的 docs-api-contract 只覆盖 plugin-api.md；本测试覆盖 plugin-runtime-v6.md。
 */
describe("plugin-runtime-v6 docs contract", () => {
  const docPath = path.resolve(__dirname, "../../../../docs/plugin-runtime-v6.md");
  const contextPath = path.resolve(__dirname, "runtime/plugin-context.ts");

  it("documents every service exposed on PluginContext", () => {
    const doc = fs.readFileSync(docPath, "utf-8");
    const source = fs.readFileSync(contextPath, "utf-8");

    const services = [
      "plugin",
      "config",
      "storage",
      "logger",
      "events",
      "tools",
      "prompts",
      "slots",
      "routes",
      "rpc",
      "skills",
      "nls",
      "hooks",
      "commands",
      "agents",
      "themes",
      "ui",
      "attachments",
      "workspaces",
      "speech",
      "providers",
      "turnReminders",
      "jobs",
      "llm",
      "providerHttp",
    ];

    const missingInSource = services.filter(
      (name) => !new RegExp(`readonly\\s+${name}\\s*:`).test(source),
    );
    expect(missingInSource).toEqual([]);

    const missingInDoc = services.filter((name) => !doc.includes(`ctx.${name}`));
    expect(missingInDoc).toEqual([]);
    expect(doc).toContain("ctx.apiVersion");
    expect(doc).toContain("ctx.jobs.startWork");
  });
});
