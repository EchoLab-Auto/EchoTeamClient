/**
 * Tauri v2 壳内 API 探测（`window.__TAURI_INTERNALS__`）。
 *
 * 两个 store 都要用：
 * - `stores/update.ts`：自更新（`update_identity` / `update_progress` / `install_update`）
 * - `stores/desktop-notify.ts`：系统通知（`notify`）
 *
 * 它们都要先判断"是不是跑在壳里"，再通过 `invoke` 调 Rust 侧注册的自定义命令。
 * 这段探测只保留一份，避免两处拷贝各自漂移。
 *
 * 为什么直接用它而不是装 `@tauri-apps/api`：本仓库的桌面壳刻意保持"零运行时
 * 依赖"（见 src-tauri/src/lib.rs 的说明），多装一个包就多一条版本要跟随的
 * 依赖。`invoke` 的形状在 v2 内是稳定的——官方 JS 包本身也只是在它外面薄薄
 * 包一层。真要换成官方包时，改这一个文件就够了。
 */
export interface TauriInternals {
  invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>
}

export function tauriInternals(): TauriInternals | null {
  if (typeof window === 'undefined') return null
  const raw = (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
  if (typeof raw !== 'object' || raw === null) return null
  const invoke = (raw as { invoke?: unknown }).invoke
  if (typeof invoke !== 'function') return null
  return raw as TauriInternals
}

/** 当前是否跑在 Tauri 壳里（桌面壳 / Android 壳），而不是普通浏览器标签页。 */
export function isTauriShell(): boolean {
  return tauriInternals() !== null
}

/**
 * 窗口是不是"红绿灯浮在网页上"的形态（macOS 桌面壳）。
 *
 * `src-tauri/tauri.conf.json` 把窗口设成了 `titleBarStyle: Overlay` +
 * `hiddenTitle`：macOS 不再给独立的标题栏，网页从窗口最上沿铺下来，三个窗口
 * 按钮压在左上角。于是 UI 有两件事要做，且只有这个形态才需要做：
 *
 * - 顶栏左侧让出红绿灯那块横向空位（`.shell--titlebar-inset`）；
 * - 自己标出可拖动的区域（`data-tauri-drag-region`）—— 原生标题栏没了，
 *   不标就整扇窗口都拖不动。
 *
 * 判据是 UA 而不是 Rust 的 `platform` 值：后者要异步 invoke 一次，而这两个
 * 决定都发生在首帧渲染时（与 `stores/update.ts` 里 `isAndroid` 同一个理由）。
 */
export function isMacOverlayTitlebar(): boolean {
  if (!isTauriShell()) return false
  if (typeof navigator === 'undefined') return false
  return /Macintosh|Mac OS X/i.test(navigator.userAgent)
}
