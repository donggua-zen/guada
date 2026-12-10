/**
 * 助理专属能力包的一次性默认值迁移。
 *
 * 目标：已有助理在升级后也能看到「会话管家」；但不覆盖用户的显式关闭。
 * 只处理版本变化时的一次合并，版本号随 settings 落 AGENT.md，后续 UI 保存会保留。
 */
import {
  ASSISTANT_CAPABILITY_KIT_ID,
  ASSISTANT_CAPABILITY_PLUGIN_ID,
  ASSISTANT_AGENT_SKILL_ID,
  ASSISTANT_CAPABILITY_SKILL_ID,
  ASSISTANT_CAPABILITY_VERSION,
  ASSISTANT_MCP_SKILL_ID,
} from './personal-assistant.constants';

function isRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export interface AssistantCapabilityDefaultsResult {
  settings: Record<string, any>;
  changed: boolean;
}

/**
 * 合并能力默认值：
 * - `deny_nonsystem` / 该插件 `deny_all` / `skills === false` 视为显式关闭，保持原样；
 * - allowlist（`__default:false`）补齐 kit/skill 的 allow 项；
 * - 黑名单/默认模式移除 kit 的 deny 项（默认本就放行）。
 */
export function applyAssistantCapabilityDefaults(
  settings: Record<string, any> | null | undefined,
): AssistantCapabilityDefaultsResult {
  const current = isRecord(settings) ? settings : {};
  const currentVersion = Number(current.assistantCapabilityVersion ?? 0);
  if (
    Number.isFinite(currentVersion) &&
    currentVersion >= ASSISTANT_CAPABILITY_VERSION
  ) {
    return { settings: current, changed: false };
  }

  const next: Record<string, any> = { ...current };

  // v1：会话管家能力包 + assistant-butler 技能。
  // 只在用户尚未进入 v1 时执行；v1→v2 不再触碰 kit 配置，避免把用户手动关闭的包重新打开。
  if (!Number.isFinite(currentVersion) || currentVersion < 1) {
    const plugins = isRecord(current.plugins) ? { ...current.plugins } : {};
    let pluginsChanged = false;

    if (plugins.__strategy !== 'deny_nonsystem') {
      const existing = plugins[ASSISTANT_CAPABILITY_PLUGIN_ID];
      if (isRecord(existing)) {
        if (existing.toolkits_filter === 'deny_all') {
          // 用户显式关闭该插件的全部能力包，尊重原样
        } else if (existing.toolkits_filter === 'allow') {
          const allow = Array.isArray(existing.toolkits_allow)
            ? existing.toolkits_allow.filter(
                (id: unknown): id is string => typeof id === 'string',
              )
            : [];
          if (!allow.includes(ASSISTANT_CAPABILITY_KIT_ID)) {
            plugins[ASSISTANT_CAPABILITY_PLUGIN_ID] = {
              ...existing,
              toolkits_allow: [...allow, ASSISTANT_CAPABILITY_KIT_ID],
            };
            pluginsChanged = true;
          }
        } else {
          const deny = Array.isArray(existing.toolkits_deny)
            ? existing.toolkits_deny.filter(
                (id: unknown): id is string => typeof id === 'string',
              )
            : [];
          if (deny.includes(ASSISTANT_CAPABILITY_KIT_ID)) {
            plugins[ASSISTANT_CAPABILITY_PLUGIN_ID] = {
              ...existing,
              toolkits_deny: deny.filter(
                (id: string) => id !== ASSISTANT_CAPABILITY_KIT_ID,
              ),
            };
            pluginsChanged = true;
          }
        }
      } else if (existing === undefined && plugins.__default === false) {
        // 白名单模式：没有条目 = 全拒，必须显式放行
        plugins[ASSISTANT_CAPABILITY_PLUGIN_ID] = {
          toolkits_filter: 'allow',
          toolkits_allow: [ASSISTANT_CAPABILITY_KIT_ID],
        };
        pluginsChanged = true;
      }
      // existing 为非对象（旧版布尔/非法形状）时保持原样，不覆盖用户旧配置
    }

    if (pluginsChanged) {
      next.plugins = plugins;
    }
  }

  if (current.skills !== false) {
    const skills = isRecord(current.skills) ? { ...current.skills } : {};
    let skillsChanged = false;

    const ensureSkill = (skillId: string) => {
      const explicit = skills[skillId];
      if (explicit === false) return;
      if (skills.__default === false || explicit === undefined) {
        skills[skillId] = true;
        skillsChanged = true;
      }
    };

    if (!Number.isFinite(currentVersion) || currentVersion < 1) {
      ensureSkill(ASSISTANT_CAPABILITY_SKILL_ID);
    }
    // v2：MCP 管理与智能体管理技能，独立于会话管家工具包。
    if (!Number.isFinite(currentVersion) || currentVersion < 2) {
      ensureSkill(ASSISTANT_MCP_SKILL_ID);
      ensureSkill(ASSISTANT_AGENT_SKILL_ID);
    }

    if (skillsChanged) {
      next.skills = skills;
    }
  }

  next.assistantCapabilityVersion = ASSISTANT_CAPABILITY_VERSION;
  return { settings: next, changed: true };
}
