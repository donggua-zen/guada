/**
 * 插件安装「使用镜像」偏好（全局记忆，不按插件隔离）。
 *
 * 国内直连 github.com 常握手超时，GitHub 源的安装可走镜像前缀加速；
 * 该开关随上次选择全局记住：装过一次偏好后，市场一键安装也会沿用。
 *
 * 存储：localStorage `gd:plugin-install-mirror`（'0' = 关闭，缺省/其他 = 开启）。
 * 语义与后端一致：只对 GitHub 源生效，非 GitHub 源（gitee/gitcode/local）忽略。
 */
import { ref, readonly } from 'vue'

export const PLUGIN_MIRROR_STORAGE_KEY = 'gd:plugin-install-mirror'

/** 读取偏好的纯函数版本（非组件环境 / 测试直接用） */
export function readPluginMirrorPref(): boolean {
  try {
    return localStorage.getItem(PLUGIN_MIRROR_STORAGE_KEY) !== '0'
  } catch {
    return true // localStorage 不可用（隐私模式/SSR）时按默认开启
  }
}

/** 写入偏好；localStorage 失败不影响本次会话生效 */
export function writePluginMirrorPref(value: boolean): void {
  try {
    localStorage.setItem(PLUGIN_MIRROR_STORAGE_KEY, value ? '1' : '0')
  } catch {
    /* 忽略：内存态仍然生效 */
  }
}

// 模块级单例：弹窗、市场、更新按钮共用同一份状态
const useMirror = ref(readPluginMirrorPref())

export function usePluginMirrorPref() {
  function setUseMirror(value: boolean) {
    useMirror.value = value
    writePluginMirrorPref(value)
  }
  return { useMirror: readonly(useMirror), setUseMirror }
}
