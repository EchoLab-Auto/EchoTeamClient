import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

// 后端默认跑在 8787（见 EchoTeamServer 的 config 默认值）。
// 开发期用 vite 代理，前端代码里只写同源路径 `/api` 与 `/ws`，
// 生产构建后由服务端托管 web/dist，同源假设在两种模式下都成立。
const BACKEND = process.env.ECHOTEAM_BACKEND ?? 'http://127.0.0.1:8787'

/**
 * 客户端版本号：**唯一来源是 package.json**，不在任何别处手写。
 *
 * 为什么要注入而不是运行时读：桌面壳里的页面来自 `tauri://`，没有可 fetch 的
 * 自家 package.json；而"我是哪个版本"是自更新链路的起点——猜错就等于永远收
 * 不到更新（或每次启动都以为自己该更新）。构建期替换掉是最省事也最不可能错
 * 的做法。
 *
 * `__APP_BUILD__` 是给人看的：同一个版本号重复构建时，靠它分辨"我手里这个
 * 到底是哪一次构建的产物"。
 */
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version?: string
}
const APP_VERSION = pkg.version ?? '0.0.0'
const APP_BUILD = new Date().toISOString().slice(0, 19).replace('T', ' ')

export default defineConfig({
  plugins: [vue()],
  define: {
    __APP_VERSION__: JSON.stringify(APP_VERSION),
    __APP_BUILD__: JSON.stringify(APP_BUILD),
  },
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
    /*
     * 不监听构建产物目录。
     *
     * Vite 默认监听整个项目根目录，于是 `src-tauri/gen/android/app/build`
     * 里那些 Gradle 中间产物（几万个小文件）也被塞进 chokidar——实测触发
     * `ENOSPC: System limit for number of file watchers reached`，dev server
     * 直接崩掉，而且是在**没有任何源码改动**的情况下（只要跑过一次 Android
     * 构建就会留下这些文件）。
     *
     * 这些目录与前端源码无关，不监听它们不会有任何损失。
     */
    watch: {
      ignored: ['**/src-tauri/**', '**/dist/**', '**/dist-release/**', '**/node_modules/**'],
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
