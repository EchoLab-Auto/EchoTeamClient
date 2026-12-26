/**
 * 开发辅助工具：截图悬浮球开关 + 内置图库（IndexedDB）。
 *
 * 为什么图库不放 localStorage：一张 2560×1800 的 PNG 有几 MB，localStorage
 * 的 5MB 配额一放就满；IndexedDB 能直接存 Blob，配额也大得多。
 *
 * 为什么单独一个库（`echoteam-shot-gallery`）：截图是「开发辅助」的东西，
 * 与 E2EE 私钥那种"丢了就完了"的数据分开，清掉图库不会伤到身份。
 */
import { reactive } from 'vue'
import { capturePage } from '../utils/screenshot'

// ─────────────────────────── 悬浮球开关 ───────────────────────────

const BALL_KEY = 'echoteam.devFloatBall'

function readBallEnabled(): boolean {
  try {
    return window.localStorage.getItem(BALL_KEY) === '1'
  } catch {
    return false
  }
}

export const devToolsState = reactive({
  /** 页面上是否显示截图悬浮球 */
  ballEnabled: readBallEnabled(),
  /** 最近一次截图失败的原因（面板 / toast 用） */
  error: '',
})

export function setBallEnabled(enabled: boolean): void {
  devToolsState.ballEnabled = enabled
  try {
    window.localStorage.setItem(BALL_KEY, enabled ? '1' : '0')
  } catch {
    // 存不下就只留内存态：下次启动回到默认关闭，可接受
  }
}

// ─────────────────────────── 内置图库 ───────────────────────────

const DB_NAME = 'echoteam-shot-gallery'
const DB_VERSION = 1
const STORE = 'shots'

/** 截图文件名：`screenshot-YYYYMMDD-HHMMSS.png`（按本地时间，方便认）。 */
export function shotFileName(shot: { createdAt: number }): string {
  const date = new Date(shot.createdAt)
  const pad = (value: number): string => (value < 10 ? `0${value}` : String(value))
  return (
    `screenshot-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.png`
  )
}

export interface Shot {
  id: string
  blob: Blob
  /** 像素尺寸（已含设备像素比） */
  width: number
  height: number
  createdAt: number
  /** 给 <img> 用的 object URL（进内存时建，删时回收） */
  url: string
}

interface StoredShot {
  id: string
  blob: Blob
  width: number
  height: number
  createdAt: number
}

export const shotGallery = reactive<{
  shots: Shot[]
  loaded: boolean
  loading: boolean
  error: string
}>({
  shots: [],
  loaded: false,
  loading: false,
  error: '',
})

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('当前环境没有 IndexedDB，内置图库不可用'))
      return
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'id' })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('打开内置图库失败'))
  })
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('内置图库操作失败'))
  })
}

function decorate(stored: StoredShot): Shot {
  return {
    id: stored.id,
    blob: stored.blob,
    width: stored.width,
    height: stored.height,
    createdAt: stored.createdAt,
    url: URL.createObjectURL(stored.blob),
  }
}

/** 读整个图库（按时间倒序）。重复调用是安全的：已加载就不再读。 */
export async function loadShots(force = false): Promise<void> {
  if (shotGallery.loading) return
  if (shotGallery.loaded && !force) return
  shotGallery.loading = true
  shotGallery.error = ''
  try {
    const db = await openDb()
    try {
      const stored = await requestToPromise(
        db.transaction(STORE, 'readonly').objectStore(STORE).getAll() as IDBRequest<StoredShot[]>
      )
      for (const shot of shotGallery.shots) URL.revokeObjectURL(shot.url)
      shotGallery.shots = stored
        .map(decorate)
        .sort((a, b) => b.createdAt - a.createdAt)
      shotGallery.loaded = true
    } finally {
      db.close()
    }
  } catch (cause) {
    shotGallery.error = cause instanceof Error ? cause.message : '读取内置图库失败'
  } finally {
    shotGallery.loading = false
  }
}

async function putShot(stored: StoredShot): Promise<void> {
  const db = await openDb()
  try {
    await requestToPromise(db.transaction(STORE, 'readwrite').objectStore(STORE).put(stored))
  } finally {
    db.close()
  }
}

/** 存一张截图（截图 + 入库一条龙）；失败返回 null，原因在 devToolsState.error。 */
export async function captureToGallery(): Promise<Shot | null> {
  devToolsState.error = ''
  try {
    const shot = await capturePage()
    const record: StoredShot = {
      id: `shot-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      blob: shot.blob,
      width: shot.width,
      height: shot.height,
      createdAt: Date.now(),
    }
    await putShot(record)
    const decorated = decorate(record)
    shotGallery.shots = [decorated, ...shotGallery.shots]
    shotGallery.loaded = true
    return decorated
  } catch (cause) {
    devToolsState.error = cause instanceof Error ? cause.message : '截图失败'
    return null
  }
}

export async function removeShot(id: string): Promise<void> {
  const target = shotGallery.shots.find(shot => shot.id === id)
  try {
    const db = await openDb()
    try {
      await requestToPromise(db.transaction(STORE, 'readwrite').objectStore(STORE).delete(id))
    } finally {
      db.close()
    }
    if (target !== undefined) URL.revokeObjectURL(target.url)
    shotGallery.shots = shotGallery.shots.filter(shot => shot.id !== id)
  } catch (cause) {
    shotGallery.error = cause instanceof Error ? cause.message : '删除截图失败'
  }
}

export async function clearShots(): Promise<void> {
  try {
    const db = await openDb()
    try {
      await requestToPromise(db.transaction(STORE, 'readwrite').objectStore(STORE).clear())
    } finally {
      db.close()
    }
    for (const shot of shotGallery.shots) URL.revokeObjectURL(shot.url)
    shotGallery.shots = []
  } catch (cause) {
    shotGallery.error = cause instanceof Error ? cause.message : '清空图库失败'
  }
}
