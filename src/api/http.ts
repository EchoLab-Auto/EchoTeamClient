/**
 * HTTP 封装：统一 Bearer、统一错误形状、401 自动清 token。
 *
 * 为什么手写而不引 axios：
 * - 只有 8 个端点，`fetch` 足够；依赖越少，构建越稳（本项目不允许新增依赖）；
 * - 服务端所有错误都是 `{code, message}`，UI 要求"原样展示 message"，
 *   所以错误在边界就归一成 `HttpError`，上层只拿 `.message`，不再二次加工。
 */

import type {
  AgentStatus,
  ApiError,
  BootstrapResponse,
  Channel,
  CreateChannelRequest,
  HealthResponse,
  LoginResponse,
  Message,
  MessagesResponse,
  PostMessageRequest,
  ServerInfo,
} from './types'
import { isApiError } from './types'

const TOKEN_STORAGE_KEY = 'echoteam.token'

const hasWindow = typeof window !== 'undefined'

function readStoredToken(): string | null {
  if (!hasWindow) return null
  try {
    return window.localStorage.getItem(TOKEN_STORAGE_KEY)
  } catch {
    // 隐私模式 / 存储被禁用时不阻塞登录（token 只留在内存里）
    return null
  }
}

let currentToken: string | null = readStoredToken()

/** 内存里的 token 与 localStorage 同步：刷新页面后能直接恢复会话。 */
export function getToken(): string | null {
  return currentToken
}

export function setToken(token: string | null): void {
  currentToken = token
  if (!hasWindow) return
  try {
    if (token === null) window.localStorage.removeItem(TOKEN_STORAGE_KEY)
    else window.localStorage.setItem(TOKEN_STORAGE_KEY, token)
  } catch {
    // 存不下就只保留内存态；下一次刷新需要重新登录，可接受
  }
}

/** 401 后的回调：session store 用它把 UI 切回登录页。 */
type UnauthorizedListener = () => void
const unauthorizedListeners = new Set<UnauthorizedListener>()

export function onUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener)
  return () => {
    unauthorizedListeners.delete(listener)
  }
}

function notifyUnauthorized(): void {
  setToken(null)
  for (const listener of unauthorizedListeners) listener()
}

/** 统一的 HTTP 错误：`code` 来自服务端，`message` 可直接展示。 */
export class HttpError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, message: string, status: number) {
    super(message)
    this.name = 'HttpError'
    this.code = code
    this.status = status
  }
}

/** 任何异常 → 可展示文案。服务端 `{code,message}` 的 message 原样返回。 */
export function errorMessage(error: unknown): string {
  if (error instanceof HttpError) return error.message
  if (error instanceof Error) return error.message
  return '未知错误'
}

export function errorCode(error: unknown): string | null {
  return error instanceof HttpError ? error.code : null
}

interface RequestOptions {
  method?: 'GET' | 'POST'
  body?: unknown
  query?: Record<string, string | number | boolean | undefined>
  /** false 用于登录这类免鉴权端点 */
  auth?: boolean
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' }
  const token = currentToken
  if (options.auth !== false && token !== null) headers.authorization = `Bearer ${token}`

  let url = path
  if (options.query !== undefined) {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(options.query)) {
      if (value !== undefined) params.set(key, String(value))
    }
    const query = params.toString()
    if (query !== '') url += `?${query}`
  }

  if (options.body !== undefined) headers['content-type'] = 'application/json'

  let response: Response
  try {
    response = await fetch(url, {
      method: options.method ?? 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    })
  } catch (cause) {
    // 网络层失败（断网、代理挂了）也要变成统一形状，UI 只有一种错误处理路径
    throw new HttpError('network', `无法连接服务端：${describeCause(cause)}`, 0)
  }

  if (!response.ok) {
    const payload: unknown = await response.json().catch(() => null)
    if (response.status === 401) notifyUnauthorized()
    if (isApiError(payload)) {
      throw new HttpError(payload.code, payload.message, response.status)
    }
    throw new HttpError('http_error', `请求失败（HTTP ${response.status}）`, response.status)
  }

  // 204/空响应也按泛型返回——本项目所有成功响应都带 body
  const payload: unknown = await response.json()
  return payload as T
}

function describeCause(cause: unknown): string {
  if (cause instanceof Error) return cause.message
  return '网络错误'
}

// ─────────────────────────── 端点 ───────────────────────────

export function login(username: string, password: string): Promise<LoginResponse> {
  return request<LoginResponse>('/api/auth/login', {
    method: 'POST',
    auth: false,
    body: { username, password },
  })
}

export function bootstrap(): Promise<BootstrapResponse> {
  return request<BootstrapResponse>('/api/bootstrap')
}

export function listMembers(): Promise<BootstrapResponse['members']> {
  return request<BootstrapResponse['members']>('/api/members')
}

export function listAgents(): Promise<AgentStatus[]> {
  return request<AgentStatus[]>('/api/agents')
}

export function listChannels(): Promise<Channel[]> {
  return request<Channel[]>('/api/channels')
}

export function createChannel(input: CreateChannelRequest): Promise<Channel> {
  return request<Channel>('/api/channels', { method: 'POST', body: input })
}

export function listMessages(
  channelId: string,
  options: { beforeSeq?: number; limit?: number } = {}
): Promise<MessagesResponse> {
  return request<MessagesResponse>(`/api/channels/${encodeURIComponent(channelId)}/messages`, {
    query: { before_seq: options.beforeSeq, limit: options.limit },
  })
}

export function postMessage(channelId: string, input: PostMessageRequest): Promise<Message> {
  // 服务端返回落库后的 Message（含服务端生成的 id/seq）；当前 UI 的发送走 WS，
  // 这个端点是给"WS 未连上时降级发送"和调试预留的。
  return request<Message>(`/api/channels/${encodeURIComponent(channelId)}/messages`, {
    method: 'POST',
    body: input,
  })
}

export function health(): Promise<HealthResponse> {
  return request<HealthResponse>('/api/health', { auth: false })
}

export function serverInfo(): Promise<ServerInfo> {
  return request<ServerInfo>('/api/server', { auth: false })
}

/** 导出错误类型别名，方便组件只 import 一个模块。 */
export type { ApiError }
