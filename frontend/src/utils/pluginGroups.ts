/**
 * 插件 / 技能列表分区工具（纯函数，UI 只负责渲染）。
 *
 * 分区 key 与 i18n 文案一一对应：
 * - 插件：plugins.localTools.groups.{system|core|extended|user|other}
 * - 技能：plugins.skills.groups.{builtin|plugin|user|shared|workspace}
 */

import { ASSISTANT_CAPABILITY_PLUGIN_ID } from '@/constants'
import type { PluginQueryPlugin } from '@/services/modules/settings.api'
import type { Skill } from '@/types/skills'

export interface ItemGroup<T> {
  key: string
  items: T[]
}

/**
 * 实验室开关关闭时不展示的内置插件。
 *
 * 个人助理能力包随「个人助理」入口一起属于实验功能：开关关闭时入口不显示，
 * 插件页也不列出它，避免出现一个没有对应功能的插件。
 */
export function isLabHiddenPlugin(plugin: PluginQueryPlugin, labAssistantEnabled: boolean): boolean {
  return plugin.pluginId === ASSISTANT_CAPABILITY_PLUGIN_ID && !labAssistantEnabled
}

/**
 * 插件是否被锁定（不可启停）。
 *
 * 与后端 `PluginManager.setPluginEnabled` 的保护条件保持一致：
 * `category === "system"` 或 `essential === true` 的插件拒绝禁用。
 */
export function isPluginLocked(plugin: PluginQueryPlugin): boolean {
  return plugin.category === 'system' || plugin.essential === true
}

/**
 * 插件按 category 分区：
 * system → 系统；core → 核心；extended → 扩展；category=user 或 source=user/dev → 用户安装；其余 → 其他。
 * 空分区不返回，分区顺序固定（system 置顶，因为其恒启用且不可操作）。
 */
export function groupPlugins(plugins: PluginQueryPlugin[]): ItemGroup<PluginQueryPlugin>[] {
  const buckets: Record<string, PluginQueryPlugin[]> = {
    system: [],
    core: [],
    extended: [],
    user: [],
    other: [],
  }

  for (const plugin of plugins) {
    if (plugin.category === 'system') {
      buckets.system.push(plugin)
    } else if (plugin.category === 'core') {
      buckets.core.push(plugin)
    } else if (plugin.category === 'extended') {
      buckets.extended.push(plugin)
    } else if (
      plugin.category === 'user' ||
      plugin.source === 'user' ||
      plugin.source === 'dev'
    ) {
      buckets.user.push(plugin)
    } else {
      buckets.other.push(plugin)
    }
  }

  return Object.entries(buckets)
    .filter(([, items]) => items.length > 0)
    .map(([key, items]) => ({ key, items }))
}

/**
 * 本地技能按来源分区（插件托管优先，避免插件技能散落到工作区/全局组）：
 * provider=plugin:* → 插件提供；system → 内置；global → 用户安装；
 * agents → 共享目录；workspace → 工作区；未知兜底到用户安装。
 */
export function groupSkills(skills: Skill[]): ItemGroup<Skill>[] {
  const buckets: Record<string, Skill[]> = {
    builtin: [],
    plugin: [],
    user: [],
    shared: [],
    workspace: [],
  }

  for (const skill of skills) {
    if (skill.provider) {
      buckets.plugin.push(skill)
    } else if (skill.source === 'system') {
      buckets.builtin.push(skill)
    } else if (skill.source === 'global') {
      buckets.user.push(skill)
    } else if (skill.source === 'agents') {
      buckets.shared.push(skill)
    } else if (skill.source === 'workspace') {
      buckets.workspace.push(skill)
    } else {
      buckets.user.push(skill)
    }
  }

  return Object.entries(buckets)
    .filter(([, items]) => items.length > 0)
    .map(([key, items]) => ({ key, items }))
}
