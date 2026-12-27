import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'
import svgLoader from 'vite-svg-loader'
import { fileURLToPath } from 'node:url'

// Targeted regression runner: do not load the application build's clean/d.ts plugins.
export default defineConfig({
  plugins: [vue(), svgLoader({ svgo: false, defaultImport: 'url' })],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    cache: false,
  },
})
