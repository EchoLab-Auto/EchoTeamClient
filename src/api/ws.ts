/**
 * 人类客户端 WS（`/ws?token=...`）的传输层。
 *
 * 设计要点（都是"为什么"而不是"是什么"）：
 * - **不依赖任何框架**：这里只有原生 WebSocket + 订阅回调。Vue 只在 AppShell
 *   里把帧喂给 stores，传输层换成测试替身 / Node 端复用都不需要 Vue。
 * - **重连收敛在一处**：指数退避 500ms → 上限 10s。所有路径（error/close/
 *   心跳超时）都走 `scheduleReconnect`，避免"两处各自重连"导致连接翻倍。
 * - **心跳不只是 keepalive**：服务端支持 `{type:'ping'}` → `pong`。浏览器 WS
 *   没有 ping API，如果不主动探测，半开连接会一直显示"已连接"却收不到消息。
 *   超过 70s 没收到任何帧就主动 close，交给重连逻辑。
 * - **脏帧不抛异常**：`JSON.parse` + `isServerFrame` 双守卫，坏帧直接丢弃。
 *   一条格式错误的帧不应该让整个实时链路停摆。
 */

import type { ClientFrame, ServerFrame } from './types'
import { isServerFrame } from './types'
import { apiBase } from './base'

export type ConnectionStatus = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed'

export interface ConnectionState {
  status: ConnectionStatus
  /** 第几次重连尝试（0 = 首连） */
  attempt: number
  /** 下一次重连的等待时间（ms），仅 reconnecting 时有值 */
  retryInMs?: number
}

type FrameHandler = (frame: ServerFrame) => void
type StateHandler = (state: ConnectionState) => void

const BASE_BACKOFF_MS = 500
const MAX_BACKOFF_MS = 10_000
const HEARTBEAT_MS = 25_000
const DEAD_AFTER_MS = 70_000

/** 指数退避：500 → 1000 → 2000 … 封顶 10s（与服务端断开时长解耦）。 */
export function backoffDelay(attempt: number): number {
  return Math.min(BASE_BACKOFF_MS * 2 ** Math.max(0, attempt), MAX_BACKOFF_MS)
}

/**
 * 拼 WS 地址。
 *
 * 基点为空（浏览器同源形态）：沿用页面自身的 origin，与改造前一致；
 * 基点非空（桌面壳 / APK）：base 是 `http(s)://host:port`，换成对应的
 * `ws(s)://host:port` 再拼 `/ws`——壳里的页面 origin 是 `tauri://...`，
 * 拿它拼出来的 ws URL 根本连不到服务端。
 */
function buildWsUrl(token: string): string {
  const base = apiBase()
  const query = `?token=${encodeURIComponent(token)}`
  if (base === '') {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    // 开发期走 vite 代理（/ws → 8787），生产期服务端同源托管，两种模式 URL 一致
    return `${protocol}//${window.location.host}/ws${query}`
  }
  // http → ws，https → wss；其余（不该出现）按 ws 处理
  const scheme = base.startsWith('https://') ? 'wss://' : 'ws://'
  const rest = base.replace(/^https?:\/\//i, '')
  return `${scheme}${rest}/ws${query}`
}

export class EchoSocket {
  private socket: WebSocket | null = null
  private token = ''
  private attempt = 0
  private manualClose = false
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private lastFrameAt = 0
  private state: ConnectionState = { status: 'idle', attempt: 0 }

  private frameHandlers = new Set<FrameHandler>()
  private stateHandlers = new Set<StateHandler>()

  get connectionState(): ConnectionState {
    return this.state
  }

  get isOpen(): boolean {
    return this.socket !== null && this.socket.readyState === WebSocket.OPEN
  }

  /** 订阅下行帧；返回取消订阅函数（组件卸载时必须调用，否则闭包持有旧 store 引用）。 */
  onFrame(handler: FrameHandler): () => void {
    this.frameHandlers.add(handler)
    return () => {
      this.frameHandlers.delete(handler)
    }
  }

  /** 订阅连接状态；注册时立即回调一次当前状态，UI 不需要自己初始化。 */
  onState(handler: StateHandler): () => void {
    this.stateHandlers.add(handler)
    handler(this.state)
    return () => {
      this.stateHandlers.delete(handler)
    }
  }

  connect(token: string): void {
    if (token === '') return
    const readyState = this.socket?.readyState
    if (
      this.token === token &&
      (readyState === WebSocket.OPEN || readyState === WebSocket.CONNECTING)
    ) {
      return
    }
    this.token = token
    this.manualClose = false
    this.attempt = 0
    this.open()
  }

  disconnect(): void {
    this.manualClose = true
    this.clearReconnectTimer()
    this.stopHeartbeat()
    const socket = this.socket
    this.socket = null
    if (socket !== null) {
      socket.onopen = null
      socket.onmessage = null
      socket.onerror = null
      socket.onclose = null
      try {
        socket.close()
      } catch {
        // 已经关闭的连接再 close 会抛，忽略
      }
    }
    this.setState({ status: 'closed', attempt: this.attempt })
  }

  /** 发送上行帧；返回 false 表示当前不可发送（调用方据此提示"连接未就绪"）。 */
  send(frame: ClientFrame): boolean {
    const socket = this.socket
    if (socket === null || socket.readyState !== WebSocket.OPEN) return false
    try {
      socket.send(JSON.stringify(frame))
      return true
    } catch {
      return false
    }
  }

  // ─────────────────────────── 内部实现 ───────────────────────────

  private open(): void {
    this.clearReconnectTimer()
    this.detachSocket()

    let socket: WebSocket
    try {
      socket = new WebSocket(buildWsUrl(this.token))
    } catch {
      // 构造失败（例如 URL 非法）也走重连，保持单一恢复路径
      this.scheduleReconnect()
      return
    }

    this.socket = socket
    this.lastFrameAt = Date.now()
    this.setState({
      status: this.attempt === 0 ? 'connecting' : 'reconnecting',
      attempt: this.attempt,
    })

    socket.onopen = () => {
      if (this.socket !== socket) return
      this.attempt = 0
      this.setState({ status: 'open', attempt: 0 })
      this.startHeartbeat()
    }

    socket.onmessage = event => {
      if (this.socket !== socket) return
      this.lastFrameAt = Date.now()
      if (typeof event.data !== 'string') return
      let parsed: unknown
      try {
        parsed = JSON.parse(event.data)
      } catch {
        return
      }
      if (!isServerFrame(parsed)) return
      for (const handler of this.frameHandlers) handler(parsed)
    }

    // onerror 后浏览器一定会再触发 onclose；在这里重连会和 onclose 重复
    socket.onerror = () => {
      /* 交给 onclose 统一处理 */
    }

    socket.onclose = () => {
      if (this.socket !== socket) return
      this.socket = null
      this.stopHeartbeat()
      if (this.manualClose) {
        this.setState({ status: 'closed', attempt: this.attempt })
        return
      }
      this.scheduleReconnect()
    }
  }

  private scheduleReconnect(): void {
    if (this.manualClose) return
    const delay = backoffDelay(this.attempt)
    this.attempt += 1
    this.setState({ status: 'reconnecting', attempt: this.attempt, retryInMs: delay })
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.manualClose) return
      this.open()
    }, delay)
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      const socket = this.socket
      if (socket === null || socket.readyState !== WebSocket.OPEN) return
      // 长时间收不到任何帧（含 pong）说明是半开连接：主动断开触发重连
      if (Date.now() - this.lastFrameAt > DEAD_AFTER_MS) {
        socket.close()
        return
      }
      this.send({ type: 'ping' })
    }, HEARTBEAT_MS)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  /** 丢弃旧 socket（不触发 onclose 副作用），connect() 重复调用时用。 */
  private detachSocket(): void {
    const socket = this.socket
    if (socket === null) return
    socket.onopen = null
    socket.onmessage = null
    socket.onerror = null
    socket.onclose = null
    try {
      socket.close()
    } catch {
      // ignore
    }
    this.socket = null
  }

  private setState(state: ConnectionState): void {
    this.state = state
    for (const handler of this.stateHandlers) handler(state)
  }
}

/**
 * 全应用单例：一个标签页只应有一条人类连接（服务端按连接广播，多连接会
 * 重复收到同一帧）。stores 也是模块级单例，生命周期一致。
 */
export const realtime = new EchoSocket()
