import { describe, expect, it } from 'vitest'
import {
  canDeleteAgent,
  isAvatarEditable,
  isPluginReadOnly,
  isPromptLocked,
  showPluginBadge,
} from './agentPolicy'

describe('agentPolicy', () => {
  it('普通磁盘智能体：提示词/头像可编辑、可删除（默认助手除外）', () => {
    const normal = { id: 'custom' }
    expect(isPluginReadOnly(normal)).toBe(false)
    expect(showPluginBadge(normal)).toBe(false)
    expect(isPromptLocked(normal)).toBe(false)
    expect(isAvatarEditable(normal)).toBe(true)
    expect(canDeleteAgent(normal)).toBe(true)
    expect(canDeleteAgent({ id: 'assistant-agent' })).toBe(false)
  })

  it('普通插件智能体：只读、能力锁、不能删、头像不可改', () => {
    const legacyPlugin = {
      id: 'plugin-demo-helper',
      pluginId: 'demo',
      pluginPromptLocked: true,
      pluginCapabilitiesLocked: true,
      pluginAvatarEditable: false,
    }
    expect(isPluginReadOnly(legacyPlugin)).toBe(true)
    expect(showPluginBadge(legacyPlugin)).toBe(true)
    expect(isPromptLocked(legacyPlugin)).toBe(true)
    expect(isAvatarEditable(legacyPlugin)).toBe(false)
    expect(canDeleteAgent(legacyPlugin)).toBe(false)
  })

  it('默认助手（系统插件智能体）：仅提示词锁定，其余可配置', () => {
    const defaultAssistant = {
      id: 'assistant-agent',
      pluginId: 'default-assistant',
      pluginPromptLocked: true,
      pluginCapabilitiesLocked: false,
      pluginAvatarEditable: true,
    }
    expect(isPluginReadOnly(defaultAssistant)).toBe(false)
    expect(showPluginBadge(defaultAssistant)).toBe(false)
    expect(isPromptLocked(defaultAssistant)).toBe(true)
    expect(isAvatarEditable(defaultAssistant)).toBe(true)
    expect(canDeleteAgent(defaultAssistant)).toBe(false)
  })
})
