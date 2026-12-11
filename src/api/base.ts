/**
 * 服务端地址（API 基点）。
 *
 * 为什么需要它：本项目最初只跑一种形态——服务端同源托管前端产物，
 * 页面里的 `/api/...` 与 `/ws` 直接打到同一个 origin。这个假设在浏览器里
 * 永远成立，但在**桌面壳与手机壳里不成立**：
 *
 * ```text
 * 浏览器：  页面 https://host:8788/   → /api 打到 host:8788     ✅
 * Tauri ：  页面 tauri://localhost    → /api 打到壳自己，没有后端 ❌
 * Android： 页面 http://tauri.localhost → 同上                  ❌
 * ```
 *
 * parse 顺序（先到先得）：
 * 1. 编译期 `VITE_ECHOTEAM_API`（桌面/APK 打包时注入，写死在这份产物里）
 * 2. 运行期 `localStorage['echoteam.api']`（调试用，改完刷新即生效，不用重新构建）
 * 3. 空字符串 = 同源（浏览器形态的默认，行为与改造前完全一致）
 *
 * 基点允许写成 `http://192.168.31.151:8788` 或 `http://host:8788/`（尾斜杠会被去掉），
 * 也允许带路径前缀（`https://example.com/echoteam`），反向代理挂在子路径时用得上。
 */

const STORAGE_KEY = 'echoteam.api'

/** 去掉尾部斜杠（含多个），保证 `BASE + '/api/x'` 不会出现双斜杠。 */
function normalize(value: string): string {
  return value.trim().replace(/\/+$/, '')
}

function readCompiled(): string {
  // import.meta.env 在 Vite 里由构建期替换；非 Vite 环境（如直接跑源码）拿不到就回落空串
  try {
    const raw = import.meta.env.VITE_ECHOTEAM_API
    return typeof raw === 'string' ? normalize(raw) : ''
  } catch {
    return ''
  }
}

function readOverride(): string | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    return raw === null ? null : normalize(raw)
  } catch {
    // 隐私模式 / 存储被禁用：忽略 override，用编译期值
    return null
  }
}

let cached: string | null = null

/** 当前 API 基点；空串表示同源（相对路径）。 */
export function apiBase(): string {
  if (cached !== null) return cached
  const override = readOverride()
  cached = override !== null ? override : readCompiled()
  return cached
}

/**
 * 把相对路径拼到基点上。
 *
 * - 已是绝对 URL（`http://` / `https://` / `ws://` / `wss://`）→ 原样返回，
 *   服务端可能直接返回绝对地址（例如将来接对象存储），不能二次拼接；
 * - 基点为空 → 原样返回相对路径，浏览器形态走同源；
 * - 其余 → 去掉多余斜杠后拼接。
 */
export function resolveUrl(path: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) return path
  const base = apiBase()
  if (base === '') return path
  const suffix = path.startsWith('/') ? path : `/${path}`
  return `${base}${suffix}`
}

/**
 * 调试用：改基点并清缓存。传 `null` 清除 override（回到编译期值）。
 *
 * 不提供 UI 入口——桌面/APK 的服务器地址应当在打包时确定；这个函数是给
 * 开发者在 WebView 控制台里临时改地址用的。
 */
export function setApiBase(value: string | null): void {
  cached = null
  if (typeof window === 'undefined') return
  try {
    if (value === null) window.localStorage.removeItem(STORAGE_KEY)
    else window.localStorage.setItem(STORAGE_KEY, normalize(value))
  } catch {
    // 存不下就只影响下次刷新
  }
}
