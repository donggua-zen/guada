/**
 * SettingsService —— 此前零测试。
 *
 * 它的价值集中在「设置变更时的校验钩子」：模型引用必须可解析、知识库根必须合法、
 * 附件子目录必须单层。这些校验失败若漏掉，会被设置页的自动保存反复持久化，
 * 所以逐条钉住。
 *
 * 手法：用真实的 SettingsStorage + 临时 SETTINGS_DIR（仓库主流范式：真文件系统隔离），
 * 只把 ProviderFileStore 换成替身；断言落在「是否真的写盘」，而不是「有没有调用某方法」。
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BadRequestException, Logger } from "@nestjs/common";
import { SettingsStorage } from "../../src/common/utils/settings-storage.util";
import { SettingsController } from "../../src/modules/settings/settings.controller";
import { SettingsService } from "../../src/modules/settings/settings.service";
import { SG_SPEECH, SPEECH_SECRET_KEEP } from "../../src/modules/speech/speech.types";
import {
  DEFAULT_CHAT_UPLOAD_SUBDIR,
  SG_APPEARANCE,
  SG_MODELS,
  SG_OCR,
  SG_PLUGINS,
  SG_SYSTEM,
  LEGACY_SK_MOD_CHAT,
  SK_MOD_TITLE_MODEL,
  SK_SYS_CHAT_UPLOAD_SUBDIR,
  SK_SYS_KB_STORAGE_ROOT,
  SK_SYS_KEEP_AWAKE_MODE,
  SK_SYS_LLM_INCOMPLETE_OUTPUT_ACTION,
  SK_SYS_WORKSPACE_BASE_DIR,
} from "../../src/constants/settings.constants";

describe("SettingsService", () => {
  let tmpRoot: string;
  let settingsDir: string;
  let storage: SettingsStorage;
  let service: SettingsService;
  let knownModels: Set<string>;
  let warnSpy: jest.SpyInstance;

  beforeEach(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "settings-service-"));
    settingsDir = path.join(tmpRoot, "settings");
    storage = new SettingsStorage({ get: (k: string) => (k === "SETTINGS_DIR" ? settingsDir : undefined) } as any);
    await storage.onModuleInit();

    knownModels = new Set(["model-a"]);
    const modelStore = {
      findModel: (id: string) => (knownModels.has(id) ? { id } : null),
    };
    service = new SettingsService(storage, modelStore as any);

    jest.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    warnSpy = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  describe("updateGroupSettings：模型引用校验", () => {
    it("引用已知模型 → 写盘成功", async () => {
      await service.updateGroupSettings(SG_MODELS, { [SK_MOD_TITLE_MODEL]: "model-a" });

      await expect(service.getSettingValue(SG_MODELS, SK_MOD_TITLE_MODEL)).resolves.toBe("model-a");
    });

    it("引用不存在的模型 → 抛 BadRequestException 且不落盘", async () => {
      await expect(
        service.updateGroupSettings(SG_MODELS, { [SK_MOD_TITLE_MODEL]: "ghost-model" }),
      ).rejects.toThrow(BadRequestException);

      await expect(service.getSettingValue(SG_MODELS, SK_MOD_TITLE_MODEL)).resolves.toBeNull();
    });

    it("置空模型引用（清选择）→ 允许", async () => {
      await expect(service.updateGroupSettings(SG_MODELS, { [SK_MOD_TITLE_MODEL]: null })).resolves.toBeUndefined();
    });

    it("非模型键（如上下文长度）不做模型解析", async () => {
      await expect(
        service.updateGroupSettings(SG_MODELS, { searchPromptContextLength: 5 }),
      ).resolves.toBeUndefined();
    });

    it("非 models 分组即使值看起来像模型 id 也不校验", async () => {
      await expect(
        service.updateGroupSettings(SG_SYSTEM, { someOtherKey: "ghost-model" }),
      ).resolves.toBeUndefined();
    });
  });

  describe("updateGroupSettings：知识库存储根校验", () => {
    const absKbRoot = () => path.join(tmpRoot, "kb-root");

    it("相对路径 → 抛错且不落盘", async () => {
      await expect(
        service.updateGroupSettings(SG_SYSTEM, { [SK_SYS_KB_STORAGE_ROOT]: "relative/kb" }),
      ).rejects.toThrow(/必须是绝对路径/);

      await expect(service.getKbStorageRoot()).resolves.toBeNull();
    });

    it("UNC 网络路径 → 抛错（SQLite WAL 在网络共享上锁不可靠）", async () => {
      await expect(
        service.updateGroupSettings(SG_SYSTEM, { [SK_SYS_KB_STORAGE_ROOT]: "\\\\server\\share" }),
      ).rejects.toThrow(/知识库存储根/);
    });

    it("绝对路径 → 落盘并可读回（首尾空白被裁掉）", async () => {
      await service.updateGroupSettings(SG_SYSTEM, { [SK_SYS_KB_STORAGE_ROOT]: `  ${absKbRoot()}  ` });

      await expect(service.getKbStorageRoot()).resolves.toBe(absKbRoot());
    });

    it("根发生变更 → 告警一次（提示重启后生效、需手动搬迁）", async () => {
      await service.updateGroupSettings(SG_SYSTEM, { [SK_SYS_KB_STORAGE_ROOT]: absKbRoot() });

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toContain("重启后生效");
    });

    it("根未变更（同值重复保存）→ 不刷无信息量日志", async () => {
      await service.updateGroupSettings(SG_SYSTEM, { [SK_SYS_KB_STORAGE_ROOT]: absKbRoot() });
      warnSpy.mockClear();

      await service.updateGroupSettings(SG_SYSTEM, { [SK_SYS_KB_STORAGE_ROOT]: absKbRoot() });

      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("清空根 → 写入 null 并提示回退默认位置", async () => {
      await service.updateGroupSettings(SG_SYSTEM, { [SK_SYS_KB_STORAGE_ROOT]: absKbRoot() });
      warnSpy.mockClear();

      await service.updateGroupSettings(SG_SYSTEM, { [SK_SYS_KB_STORAGE_ROOT]: "" });

      await expect(service.getKbStorageRoot()).resolves.toBeNull();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toContain("默认位置");
    });

    it("其它 system 键不触发知识库根校验（空值不被当作变更）", async () => {
      await service.updateGroupSettings(SG_SYSTEM, { [SK_SYS_WORKSPACE_BASE_DIR]: "/some/dir" });

      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  describe("updateGroupSettings：附件子目录校验", () => {
    it.each(["a/b", "..", "a\\b", "C:", "sub/dir"])("非法子目录 %s → 抛 BadRequestException", async (bad) => {
      await expect(
        service.updateGroupSettings(SG_SYSTEM, { [SK_SYS_CHAT_UPLOAD_SUBDIR]: bad }),
      ).rejects.toThrow(BadRequestException);
    });

    it("合法单层目录名 → 落盘并可读回", async () => {
      await service.updateGroupSettings(SG_SYSTEM, { [SK_SYS_CHAT_UPLOAD_SUBDIR]: "thumbs" });

      await expect(service.getChatUploadSubdir()).resolves.toBe("thumbs");
    });

    it("置空 → 读回时回退默认 uploads", async () => {
      await service.updateGroupSettings(SG_SYSTEM, { [SK_SYS_CHAT_UPLOAD_SUBDIR]: "thumbs" });

      await service.setChatUploadSubdir("");

      await expect(service.getChatUploadSubdir()).resolves.toBe(DEFAULT_CHAT_UPLOAD_SUBDIR);
    });

    it("setChatUploadSubdir 会裁剪空白", async () => {
      await service.setChatUploadSubdir("  files  ");

      await expect(service.getChatUploadSubdir()).resolves.toBe("files");
    });
  });

  describe("updateGroupSettings：防休眠模式校验", () => {
    it.each(["off", "busy", "always"])("合法模式 %s → 落盘并可读回", async (mode) => {
      await service.updateGroupSettings(SG_SYSTEM, { [SK_SYS_KEEP_AWAKE_MODE]: mode });

      await expect(service.getGroupSettings(SG_SYSTEM)).resolves.toMatchObject({
        [SK_SYS_KEEP_AWAKE_MODE]: mode,
      });
    });

    it.each(["sometimes", "", 1, null, true])("非法模式 %p → 抛 BadRequestException 且不落盘", async (bad) => {
      await expect(
        service.updateGroupSettings(SG_SYSTEM, { [SK_SYS_KEEP_AWAKE_MODE]: bad }),
      ).rejects.toThrow(BadRequestException);

      const saved = await service.getGroupSettings(SG_SYSTEM);
      expect(saved[SK_SYS_KEEP_AWAKE_MODE]).toBeUndefined();
    });
  });

  describe("updateGroupSettings：不完整输出处理方式校验", () => {
    it.each(["retry", "error"])("合法值 %s → 落盘并可读回", async (action) => {
      await service.updateGroupSettings(SG_SYSTEM, {
        [SK_SYS_LLM_INCOMPLETE_OUTPUT_ACTION]: action,
      });

      await expect(service.getGroupSettings(SG_SYSTEM)).resolves.toMatchObject({
        [SK_SYS_LLM_INCOMPLETE_OUTPUT_ACTION]: action,
      });
    });

    it.each(["stop", "discard", 1, null, true])(
      "非法值 %p → 抛 BadRequestException 且不落盘",
      async (bad) => {
        await expect(
          service.updateGroupSettings(SG_SYSTEM, {
            [SK_SYS_LLM_INCOMPLETE_OUTPUT_ACTION]: bad,
          }),
        ).rejects.toThrow(BadRequestException);

        const saved = await service.getGroupSettings(SG_SYSTEM);
        expect(saved[SK_SYS_LLM_INCOMPLETE_OUTPUT_ACTION]).toBeUndefined();
      },
    );
  });

  describe("启动清理已移除的默认对话模型配置", () => {
    it("删除 models.json 中的旧键", async () => {
      await storage.updateSettings(SG_MODELS, {
        [LEGACY_SK_MOD_CHAT]: "legacy-model",
      });

      await service.onModuleInit();

      const settings = await service.getGroupSettings(SG_MODELS);
      expect(settings[LEGACY_SK_MOD_CHAT]).toBeUndefined();
      expect(settings[SK_MOD_TITLE_MODEL]).toBeUndefined();
    });

    it("键不存在时静默 no-op", async () => {
      await expect(service.onModuleInit()).resolves.toBeUndefined();
    });
  });

  describe("getGroupsSettings 批量读取", () => {
    it("按分组名归档返回，没写过的分组是空对象", async () => {
      await storage.updateSettings(SG_APPEARANCE, { language: "zh-CN" });
      await storage.updateSettings("lab", { assistantEnabled: true });

      await expect(
        service.getGroupsSettings(["appearance", "lab", "pet"]),
      ).resolves.toEqual({
        appearance: { language: "zh-CN" },
        lab: { assistantEnabled: true },
        pet: {},
      });
    });

    it("重复项去重、空白项跳过、首尾空白裁掉，每组只读一次", async () => {
      const getSpy = jest.spyOn(service, "getGroupSettings");

      const result = await service.getGroupsSettings([
        " appearance ",
        "appearance",
        "",
        "pet",
      ]);

      expect(Object.keys(result)).toEqual(["appearance", "pet"]);
      expect(getSpy).toHaveBeenCalledTimes(2);
    });

    it("非法分组名抛 BadRequestException", async () => {
      await expect(service.getGroupsSettings(["../appearance"])).rejects.toThrow(
        BadRequestException,
      );
      await expect(service.getGroupsSettings(["a/b"])).rejects.toThrow(
        BadRequestException,
      );
    });

    it("speech 分组沿用单组读取的密钥脱敏", async () => {
      await storage.updateSettings(SG_SPEECH, {
        asrEnabled: true,
        engineConfigs: { demo: { apiKey: "sk-secret", baseUrl: "http://x" } },
      });

      const result = await service.getGroupsSettings([SG_SPEECH]);

      expect(result[SG_SPEECH].engineConfigs.demo.apiKey).toBe(SPEECH_SECRET_KEEP);
      expect(result[SG_SPEECH].engineConfigs.demo.baseUrl).toBe("http://x");
      expect(result[SG_SPEECH].asrEnabled).toBe(true);
    });
  });

  describe("GET /settings 的 groups 参数（controller 接线）", () => {
    const createController = () => new SettingsController(service, {} as any, {} as any);

    it("带 groups：走批量读取，响应按分组名归档", async () => {
      await storage.updateSettings("lab", { assistantEnabled: true });

      await expect(createController().getSettings("appearance,lab")).resolves.toEqual({
        appearance: {},
        lab: { assistantEnabled: true },
      });
    });

    it("不带 groups：保持旧的合并格式", async () => {
      await storage.updateSettings(SG_APPEARANCE, { blurRadius: 8 });

      const all = await createController().getSettings();

      expect(all.appearance).toEqual({ blurRadius: 8 });
      expect(all).not.toHaveProperty("lab");
    });
  });

  describe("getSettings 分组映射", () => {
    it("plugins_config/ocr/appearance 归入独立键，system 与 models 平铺", async () => {
      await storage.updateSettings(SG_SYSTEM, { [SK_SYS_WORKSPACE_BASE_DIR]: "/ws" });
      await storage.updateSettings(SG_MODELS, { [SK_MOD_TITLE_MODEL]: "model-a" });
      await storage.updateSettings(SG_PLUGINS, { plugins: ["p1"] });
      await storage.updateSettings(SG_OCR, { provider: "umi" });
      await storage.updateSettings(SG_APPEARANCE, { blurRadius: 8 });

      const all = await service.getSettings();

      expect(all.plugins).toEqual({ plugins: ["p1"] });
      expect(all.ocr).toEqual({ provider: "umi" });
      expect(all.appearance).toEqual({ blurRadius: 8 });
      expect(all[SK_SYS_WORKSPACE_BASE_DIR]).toBe("/ws");
      expect(all[SK_MOD_TITLE_MODEL]).toBe("model-a");
      // 注意：ocr / appearance 的结果键与分组名恰好同名，属有意为之；
      // 只有 plugins_config 才是「分组名 ≠ 结果键」的那个，不能把分组名泄漏出去。
      expect(all).not.toHaveProperty(SG_PLUGINS);
    });
  });

  describe("工作目录基路径", () => {
    it("未设置时返回 null", async () => {
      await expect(service.getWorkspaceBaseDir()).resolves.toBeNull();
    });

    it("设置后可读回，也可置空", async () => {
      await service.setWorkspaceBaseDir("/data/ws");
      await expect(service.getWorkspaceBaseDir()).resolves.toBe("/data/ws");

      await service.setWorkspaceBaseDir(null);
      await expect(service.getWorkspaceBaseDir()).resolves.toBeNull();
    });
  });

  describe("getSettingValue 默认值", () => {
    it("键不存在时返回传入的默认值", async () => {
      await expect(service.getSettingValue(SG_SYSTEM, "nope", "fallback")).resolves.toBe("fallback");
    });

    it("键存在时返回真实值（即使是 falsy）", async () => {
      await storage.updateSettings(SG_SYSTEM, { zero: 0 });

      await expect(service.getSettingValue(SG_SYSTEM, "zero", 99)).resolves.toBe(0);
    });
  });
});
