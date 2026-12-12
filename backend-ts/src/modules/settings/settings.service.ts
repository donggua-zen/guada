import { Injectable, Logger, BadRequestException, OnModuleInit } from "@nestjs/common";
import { SettingsStorage } from '../../common/utils/settings-storage.util';
import { isValidChatUploadSubdir, normalizeChatUploadSubdir } from '../../common/utils/attachment-subdir.util';
import { ProviderFileStore } from '../llm-core/provider-file.store';
import { assertResolvableModelRef } from '../llm-core/utils/model-reference.util';
import { assertUsableKbRoot } from '../knowledge-base/kb-database.service';
import { SG_SPEECH, SPEECH_SECRET_KEEP } from '../speech/speech.types';
import {
  SG_SYSTEM,
  SG_MODELS,
  SG_PLUGINS,
  SG_OCR,
  SG_APPEARANCE,
  SK_SYS_WORKSPACE_BASE_DIR,
  SK_SYS_CHAT_UPLOAD_SUBDIR,
  DEFAULT_CHAT_UPLOAD_SUBDIR,
  SK_SYS_KB_STORAGE_ROOT,
  SK_SYS_KEEP_AWAKE_MODE,
  KEEP_AWAKE_MODES,
  SK_SYS_SHELL_BACKEND,
  SHELL_BACKENDS,
  SK_SYS_LLM_INCOMPLETE_OUTPUT_ACTION,
  INCOMPLETE_OUTPUT_ACTIONS,
  LEGACY_SK_MOD_CHAT,
  MODEL_ID_KEYS,
} from '../../constants/settings.constants';

@Injectable()
export class SettingsService implements OnModuleInit {
  private readonly logger = new Logger(SettingsService.name);

  constructor(
    private readonly storage: SettingsStorage,
    private readonly modelStore: ProviderFileStore,
  ) {}

  /** 启动清理：全局默认对话模型已移除，删掉 models.json 里的历史残留键 */
  async onModuleInit(): Promise<void> {
    try {
      const settings = await this.storage.getSettings(SG_MODELS);
      if (settings && Object.prototype.hasOwnProperty.call(settings, LEGACY_SK_MOD_CHAT)) {
        await this.storage.deleteSettingValue(SG_MODELS, LEGACY_SK_MOD_CHAT);
      }
    } catch (error) {
      this.logger.warn(`清理历史默认对话模型配置失败: ${(error as Error)?.message ?? error}`);
    }
  }

  /**
   * 获取分组内所有设置
   *
   * speech 分组含插件引擎的私有密钥（engineConfigs.*.apiKey 等），
   * 而该端点默认 @Public —— 返回前统一脱敏，真实密钥只经
   * /speech/catalog 的 engineConfigs 路径由宿主使用，不下发前端。
   */
  async getGroupSettings(group: string): Promise<any> {
    const data = await this.storage.getSettings(group);
    if (group !== SG_SPEECH) return data;
    return redactSpeechSecrets(data);
  }

  /**
   * 按分组批量读取（仅用于初始化）：启动期一次带回多个分组，替代逐组请求。
   * 每组仍走 getGroupSettings，脱敏与单组读取一致。
   */
  async getGroupsSettings(rawGroups: string[]): Promise<Record<string, any>> {
    const seen = new Set<string>();
    const entries: Array<[string, any]> = [];
    for (const raw of rawGroups) {
      const group = raw.trim();
      if (!group) continue;
      // 分组名直接拼进设置文件路径（`${group}.json`），只放行安全的名字
      if (!SETTINGS_GROUP_NAME_RE.test(group)) {
        throw new BadRequestException(`非法的设置分组名: ${group}`);
      }
      if (seen.has(group)) continue;
      seen.add(group);
      entries.push([group, await this.getGroupSettings(group)]);
    }
    return Object.fromEntries(entries);
  }

  /**
   * 设置变更时的校验钩子：kbStorageRoot 必须可用（本地绝对路径），
   * 否则整组设置有被反复持久化的风险（前端表单会原样回写）。
   */
  async updateGroupSettings(group: string, data: Record<string, any>): Promise<void> {
    if (group === SG_MODELS) {
      for (const [key, value] of Object.entries(data)) {
        if (MODEL_ID_KEYS.has(key)) {
          assertResolvableModelRef(this.modelStore, value as string | null, key);
        }
      }
    }
    if (group === SG_SYSTEM && SK_SYS_KB_STORAGE_ROOT in data) {
      const incoming = data[SK_SYS_KB_STORAGE_ROOT];
      const current = await this.getKbStorageRoot();
      const next = typeof incoming === "string" && incoming.trim() ? incoming.trim() : null;

      if (next) assertUsableKbRoot(next);

      // 只在实际变更时提示：设置页是自动保存的，且每次都会回写整组，
      // 无条件告警会在每次改动任何 system 设置时刷一条毫无信息量的日志。
      if (next !== current) {
        // 不热切换根：存储根在进程内只解析一次（见 kb-database.service 的读设置逻辑），
        // 已打开的句柄也仍在旧根——热切换会出现半个进程读新根的半程状态。
        this.logger.warn(
          next
            ? `知识库存储根已改为 ${next}，重启后生效；原位置的库目录需要你手动移动过去（知识库不会自动搬迁）。`
            : `知识库存储根已清空，重启后回到默认位置（数据目录下的 data/kb）。`,
        );
      }
    }
    if (group === SG_SYSTEM && SK_SYS_CHAT_UPLOAD_SUBDIR in data) {
      // 附件子目录会被拼进会话工作目录路径，拒绝含分隔符/盘符/上跳的值。
      // 这里用「抛错」而不是像运行时那样静默回退：设置页需要立刻知道这个值不接受，
      // 否则用户以为改了子目录、实际还在写默认目录。
      const incoming = data[SK_SYS_CHAT_UPLOAD_SUBDIR];
      if (typeof incoming === "string" && incoming.trim() && !isValidChatUploadSubdir(incoming)) {
        throw new BadRequestException(
          "附件子目录名只能是单层目录名（不能包含路径分隔符、盘符或 ..）",
        );
      }
    }
    if (group === SG_SYSTEM && SK_SYS_KEEP_AWAKE_MODE in data) {
      // 该值经 bridge 驱动 Electron 主进程的 powerSaveBlocker，非法值会让主进程静默回退，
      // 用户以为改成了却仍按缺省跑 —— 与 chatUploadSubdir 同理，这里直接拒。
      const incoming = data[SK_SYS_KEEP_AWAKE_MODE];
      if (!KEEP_AWAKE_MODES.includes(incoming)) {
        throw new BadRequestException(
          `keepAwakeMode 只能是 ${KEEP_AWAKE_MODES.join(' / ')}`,
        );
      }
    }
    if (group === SG_SYSTEM && SK_SYS_SHELL_BACKEND in data) {
      // shell 后端非法值会在启动期被静默当作 auto（readShellBackendPreference 的兜底），
      // 用户以为切了壳实际没切 —— 与 keepAwakeMode 同理，这里直接拒。
      const incoming = data[SK_SYS_SHELL_BACKEND];
      if (incoming !== '' && !SHELL_BACKENDS.includes(incoming)) {
        throw new BadRequestException(
          `shellBackend 只能是 ${SHELL_BACKENDS.join(' / ')}`,
        );
      }
    }
    if (group === SG_SYSTEM && SK_SYS_LLM_INCOMPLETE_OUTPUT_ACTION in data) {
      // 只接受 retry / error，非法值静默回退会让用户以为改了行为实际没改
      const incoming = data[SK_SYS_LLM_INCOMPLETE_OUTPUT_ACTION];
      if (incoming !== '' && !INCOMPLETE_OUTPUT_ACTIONS.includes(incoming)) {
        throw new BadRequestException(
          `llmIncompleteOutputAction 只能是 ${INCOMPLETE_OUTPUT_ACTIONS.join(' / ')}`,
        );
      }
    }
    await this.storage.updateSettings(group, data);
  }

  /**
   * 获取单个设置项的值
   */
  async getSettingValue(group: string, key: string, defaultValue: any = null): Promise<any> {
    return this.storage.getSettingValue(group, key, defaultValue);
  }

  /**
   * 获取所有设置（合并所有分组，仅用于前端初始化）
   */
  async getSettings() {
    const result: Record<string, any> = {};
    const groups = [SG_SYSTEM, SG_MODELS, SG_PLUGINS, SG_OCR, SG_APPEARANCE];

    for (const group of groups) {
      const groupData = await this.getGroupSettings(group);
      if (group === SG_PLUGINS) {
        result['plugins'] = groupData;
      } else if (group === SG_OCR) {
        result['ocr'] = groupData;
      } else if (group === SG_APPEARANCE) {
        result['appearance'] = groupData;
      } else {
        Object.assign(result, groupData);
      }
    }
    return result;
  }

  /**
   * 获取全局工作目录基路径
   */
  async getWorkspaceBaseDir(): Promise<string | null> {
    return this.getSettingValue(SG_SYSTEM, SK_SYS_WORKSPACE_BASE_DIR, null);
  }

  /**
   * 设置全局工作目录基路径
   */
  async setWorkspaceBaseDir(dirPath: string | null): Promise<void> {
    await this.updateGroupSettings(SG_SYSTEM, { [SK_SYS_WORKSPACE_BASE_DIR]: dirPath });
  }

  /** 知识库存储根设置（空 = 用默认位置） */
  async getKbStorageRoot(): Promise<string | null> {
    const value = await this.getSettingValue(SG_SYSTEM, SK_SYS_KB_STORAGE_ROOT, null);
    return typeof value === "string" && value.trim() ? value.trim() : null;
  }

  /**
   * 聊天附件子目录名（会话工作目录下，非图片附件的落点）。
   * 单层目录名；空/非法值回退默认 'uploads'（运行时容错，见 attachment-subdir.util）。
   */
  async getChatUploadSubdir(): Promise<string> {
    const value = await this.getSettingValue(SG_SYSTEM, SK_SYS_CHAT_UPLOAD_SUBDIR, null);
    return normalizeChatUploadSubdir(typeof value === "string" ? value : null);
  }

  /** 更新聊天附件子目录名（传空则清除，恢复默认 'uploads'） */
  async setChatUploadSubdir(subdir: string | null): Promise<void> {
    const normalized = typeof subdir === "string" && subdir.trim() ? subdir.trim() : null;
    await this.updateGroupSettings(SG_SYSTEM, {
      [SK_SYS_CHAT_UPLOAD_SUBDIR]: normalized,
    });
  }
}

const SPEECH_SECRET_KEY_RE = /(apikey|api_key|secret|token|password)/i;

/** 设置分组名：字母/数字/下划线/连字符（会拼进设置文件路径，不能含分隔符或上跳） */
const SETTINGS_GROUP_NAME_RE = /^[A-Za-z0-9_-]+$/;

/**
 * 语音设置的密钥脱敏。
 *
 * 只处理 engineConfigs 下的值；顶层键目前没有密钥字段。
 * 返回深拷贝，避免调用方修改缓存对象。
 */
function redactSpeechSecrets(data: any): any {
  if (!data || typeof data !== "object") return data;
  const copied = JSON.parse(JSON.stringify(data));
  const configs = copied.engineConfigs;
  if (!configs || typeof configs !== "object") return copied;
  for (const values of Object.values(configs)) {
    if (!values || typeof values !== "object") continue;
    for (const [key, value] of Object.entries(
      values as Record<string, unknown>,
    )) {
      if (
        SPEECH_SECRET_KEY_RE.test(key) &&
        typeof value === "string" &&
        value.length > 0
      ) {
        (values as Record<string, unknown>)[key] = SPEECH_SECRET_KEEP;
      }
    }
  }
  return copied;
}
