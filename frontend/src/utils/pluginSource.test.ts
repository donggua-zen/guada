import { describe, expect, it } from 'vitest'
import { isGithubPluginSource } from './pluginSource'

describe('isGithubPluginSource（决定是否显示「使用镜像」开关）', () => {
  it.each([
    'github:owner/repo',
    'github:owner/repo#v1.2.0',
    'github://owner/repo',
    'GitHub:owner/repo',
    'https://github.com/owner/repo',
    'https://github.com/owner/repo.git',
    'https://github.com/owner/repo/tree/main',
    'https://www.github.com/owner/repo',
    'owner/repo',
    'owner/repo#main',
  ])('识别为 GitHub 源：%s', (input) => {
    expect(isGithubPluginSource(input)).toBe(true)
  })

  it.each([
    '',
    '   ',
    'gitee:owner/repo',
    'https://gitee.com/owner/repo',
    'https://gitcode.com/owner/repo',
    'git:https://github.com/owner/repo', // 规范 git: 前缀不套镜像（与后端一致）
    'local:/home/user/plugin',
    'D:/plugins/demo',
    'D:\\plugins\\demo',
    '/opt/plugins/demo',
    'abc',
  ])('不识别为 GitHub 源：%s', (input) => {
    expect(isGithubPluginSource(input)).toBe(false)
  })
})
