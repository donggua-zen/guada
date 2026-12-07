import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'
import path from 'path'
import tailwindcss from '@tailwindcss/vite'
import { visualizer } from 'rollup-plugin-visualizer'
import clean from 'vite-plugin-clean'

import AutoImport from 'unplugin-auto-import/vite'
import Components from 'unplugin-vue-components/vite'
import svgLoader from 'vite-svg-loader'
import type { PluginOption } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  // 页面源始终有真实 origin：Web 由 nginx/后端 serve，桌面为 guada-app://app/，
  // 因此资源一律用根绝对路径（不再为 file:// 生成 ./ 相对路径）。
  base: '/',
  plugins: [
    vue({
      template: {
        compilerOptions: {
          isCustomElement: (tag: string) => tag === 'webview',
        },
      },
    }),
    tailwindcss(),
    // 图标资源：import X from './x.svg?component' 编译为 Vue 组件（保留 currentColor 继承）。
    // 必须显式 defaultImport: 'url' —— 插件 v5 默认把裸 .svg 导入也当成组件，
    // 而 useFileIcon.ts 等 28 处裸导入期待 URL 字符串（<img :src>），否则请求会变成 [object Object]。
    // svgo 关闭：默认优化会删掉 viewBox —— 图标靠 CSS 覆盖成 16/18px，没有 viewBox 就不缩放，
    // 内容会被裁切；同时它会烘焙 transform 并改写 stroke-width（设置齿轮的 0.88 缩放）。
    svgLoader({ svgo: false, defaultImport: 'url' }),
    visualizer({
      open: false,
      gzipSize: true,
      brotliSize: true,
      filename: 'stats.html'
    }) as PluginOption,
    clean({ cleanOnceBeforeBuildPatterns: ['**/*', '!some-important-file.txt'] }) as PluginOption,
    AutoImport({
      dts: 'src/types/auto-imports.d.ts',
    }),
    Components({
      dts: 'src/types/components.d.ts',
    }),
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    // 允许局域网真机访问（手机联调移动端适配）；不影响桌面 localhost 访问
    host: true,
    // 端口固定 5173：dev 下移动访问（局域网/公网隧道）直接指向该端口，
    // 端口漂移会让设置页展示的地址失效；被占用时直接报错而不是静默换端口
    strictPort: true,
    // 公网隧道/域名反代过来时 Host 不是 IP，放行以免被 Vite 的 host 校验拦截
    allowedHosts: true,
    proxy: {
      '/api/v1': {
        target: 'http://localhost:3000',
        changeOrigin: true,
        ws: true,
      },
      '/static': {
        target: 'http://localhost:3000',
        changeOrigin: true
      },
      // 后端上传资源（FileRef.url 相对存储路径展示用）
      '/uploads': {
        target: 'http://localhost:3000',
        changeOrigin: true
      },
      // 智能体目录资源（头像等）；Web 部署缺这条会让智能体头像 404
      '/agents': {
        target: 'http://localhost:3000',
        changeOrigin: true
      }
    }
  },
  test: {
    // 纯逻辑/store 单测,node 环境即可;组件测试(如需要)再切 jsdom
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
})