import { defineConfig } from 'vitest/config'
import { srcAlias, svgPlugin, vuePlugin } from './vite.shared'

// 宿主可能传入 NODE_ENV=production。必须在 Vite 解析配置时就切到测试模式，
// 否则 Vue 会按生产模式编译，影响组件替身和 Vue Test Utils 的 emitted()。
process.env.NODE_ENV = 'test'

export default defineConfig({
  plugins: [vuePlugin(), svgPlugin()],
  resolve: { alias: srcAlias },
  test: {
    // 需要 DOM 的组件测试在文件头用 @vitest-environment jsdom 单独启用。
    environment: 'node',
    include: ['src/**/*.test.ts'],
    cache: false,
  },
})
