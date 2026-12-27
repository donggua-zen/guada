import { RequestMethod } from "@nestjs/common";
import { HEADERS_METADATA, METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import type { SettingsStorage } from "../../common/utils/settings-storage.util";
import { IS_PUBLIC_KEY } from "../auth/public.decorator";
import { RemoteWorkspaceController } from "./remote-workspace.controller";
import { RemoteWorkspaceService } from "./remote-workspace.service";
import { decryptSecret, encryptSecret } from "./secret-crypto.util";

jest.mock("./secret-crypto.util", () => ({
  decryptSecret: jest.fn(),
  encryptSecret: jest.fn(),
}));

describe("GET remote-workspace/connections/summaries", () => {
  function setup(rows: unknown) {
    const storage = {
      getSettingValue: jest.fn().mockResolvedValue(rows),
      updateSettings: jest.fn(),
      deleteSettingValue: jest.fn(),
    };
    const service = new RemoteWorkspaceService(storage as unknown as SettingsStorage);
    const forbidden = jest.fn(() => {
      throw new Error("摘要不得读取完整连接或探测目标");
    });
    for (const method of [
      "getConnections", "testConnection", "deployConnection", "browsePath",
      "listContainers", "listWslDistros",
    ] as const) {
      jest.spyOn(service, method).mockImplementation(forbidden);
    }
    return { controller: new RemoteWorkspaceController(service), storage, forbidden };
  }

  it("静态 GET 保留全局登录守卫且禁止缓存", () => {
    const handler = RemoteWorkspaceController.prototype.getConnectionSummaries;
    expect(Reflect.getMetadata(PATH_METADATA, RemoteWorkspaceController)).toBe("remote-workspace");
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe("connections/summaries");
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.GET);
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, RemoteWorkspaceController)).toBeUndefined();
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBeUndefined();
    expect(Reflect.getMetadata(HEADERS_METADATA, handler)).toContainEqual({
      name: "Cache-Control", value: "no-store",
    });
  });

  it("保序投影五个字段，兼容旧 SSH 与目标默认路径，不解密、不写入、不连接", async () => {
    const sensitive = jest.fn(() => {
      throw new Error("摘要不应访问白名单外的字段");
    });
    const { controller, storage, forbidden } = setup([
      Object.freeze({
        id: "a", name: "旧连接", get unknown() { return sensitive(); },
        config: Object.freeze({
          path: "/home/project", host: "private-host", username: "private-user", port: 22,
          get password() { return sensitive(); },
          privateKeyPath: "/private/key", extra: { secret: "private-extra" },
        }),
      }),
      {
        id: "b", name: "开发机", password: "private-top-level",
        config: { kind: "ssh", path: "/src", perm: "readonly", password: "enc:private" },
      },
      {
        id: "c", name: "容器",
        config: { kind: "docker", container: "private-target", dockerHost: "private-daemon" },
      },
      {
        id: "d", name: "发行版",
        config: { kind: "wsl", distro: "private-distro", perm: "unrestricted" },
      },
    ]);

    expect(await controller.getConnectionSummaries()).toStrictEqual({
      items: [
        { id: "a", name: "旧连接", kind: "ssh", path: "/home/project", perm: "workspace" },
        { id: "b", name: "开发机", kind: "ssh", path: "/src", perm: "readonly" },
        { id: "c", name: "容器", kind: "docker", path: "", perm: "workspace" },
        { id: "d", name: "发行版", kind: "wsl", path: "", perm: "unrestricted" },
      ],
    });
    expect(storage.getSettingValue).toHaveBeenCalledTimes(1);
    expect(storage.getSettingValue).toHaveBeenCalledWith("remote-workspace", "connections", []);
    expect(storage.updateSettings).not.toHaveBeenCalled();
    expect(storage.deleteSettingValue).not.toHaveBeenCalled();
    expect(forbidden).not.toHaveBeenCalled();
    expect(sensitive).not.toHaveBeenCalled();
    expect(decryptSecret).not.toHaveBeenCalled();
    expect(encryptSecret).not.toHaveBeenCalled();
  });

  it("逐行忽略无效配置、错误类型和未知枚举，不把错误值强转为文本或默认权限", async () => {
    const valid = { id: "a", name: "有效连接", config: { kind: "docker", path: "/app" } };
    const { controller } = setup([
      null, "bad", [], {},
      { ...valid, id: 1 }, { ...valid, id: "  " },
      { ...valid, name: { password: "private" } }, { ...valid, name: "" },
      { ...valid, config: null }, { ...valid, config: [] }, { ...valid, config: {} },
      { ...valid, config: { kind: "future", path: "/" } },
      { ...valid, config: { kind: null, path: "/" } },
      { ...valid, config: { path: "/", perm: "admin" } },
      { ...valid, config: { path: "/", perm: null } },
      { ...valid, config: { kind: "wsl", path: { password: "private" } } },
      valid,
    ]);
    expect(await controller.getConnectionSummaries()).toStrictEqual({
      items: [{ id: "a", name: "有效连接", kind: "docker", path: "/app", perm: "workspace" }],
    });
  });

  it("空清单或损坏的非数组存储返回空 items", async () => {
    for (const rows of [[], null, { password: "private" }]) {
      const { controller } = setup(rows);
      expect(await controller.getConnectionSummaries()).toStrictEqual({ items: [] });
    }
  });
});
