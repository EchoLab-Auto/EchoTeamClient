import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

// 后端默认跑在 8787（见 EchoTeamServer 的 config 默认值）。
// 开发期用 vite 代理，前端代码里只写同源路径 `/api` 与 `/ws`，
// 生产构建后由服务端托管 web/dist，同源假设在两种模式下都成立。
const BACKEND = process.env.ECHOTEAM_BACKEND ?? 'http://127.0.0.1:8787'

export default defineConfig({
  plugins: [vue()],
  resolve: {
    // ui-frame 以 file: 依赖引入（它的 dist 已构建）。
    // dedupe 保证 vue 只有一份实例——否则注入的 provide/inject 会失效。
    dedupe: ['vue'],
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
    proxy: {
      '/api': { target: BACKEND, changeOrigin: true },
      '/ws': { target: BACKEND, ws: true, changeOrigin: true },
    },
  },
  // `npm run preview` 与 dev 使用同一套代理：本地验收生产构建时，
  // /api 与 /ws 仍然打到同一个后端，不需要另起反向代理。
  preview: {
    host: '0.0.0.0',
    port: 4173,
    proxy: {
      '/api': { target: BACKEND, changeOrigin: true },
      '/ws': { target: BACKEND, ws: true, changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
  },
})
