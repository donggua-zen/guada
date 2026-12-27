import { fileURLToPath } from 'node:url'
import vue from '@vitejs/plugin-vue'
import svgLoader from 'vite-svg-loader'

// 开发、生产和测试共用源码解析规则；构建清理和声明文件生成只在 vite.config.ts 注册。
export const srcAlias = { '@': fileURLToPath(new URL('./src', import.meta.url)) }

export function vuePlugin() {
  return vue({
    template: {
      compilerOptions: {
        isCustomElement: (tag) => tag === 'webview',
      },
    },
  })
}

export function svgPlugin() {
  // 裸 .svg 作为 URL，?component 编译为 Vue 组件；保留 viewBox 和 transform，避免小图标裁切。
  return svgLoader({ svgo: false, defaultImport: 'url' })
}
