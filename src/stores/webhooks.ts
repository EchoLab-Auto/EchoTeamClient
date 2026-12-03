/**
 * Webhook 管理（M3）。
 *
 * 服务端的投递语义（见 `crates/echoteam-server/src/webhook.rs`）：
 * - 事件名是点分层级（`message.create` / `message.update` / `message.final` …），
 *   订阅值 `message` 会按前缀匹配这一类，`*` 匹配全部；
 * - 投递是**排队 + 异步 worker**，失败按指数退避重试，所以创建成功后列表里
 *   看到的是"配置"，不是"已投递"；
 * - `secret`（签名密钥）只在创建响应里返回一次，列表接口返回打码值。
 *   因此本 store 把明文 secret 单独放在 `secret` 字段里供 UI 展示一次，
 *   **不写回 list**——否则它会在列表里长期存在，等于把一次性密钥变成了常驻密钥。
 */

import { reactive } from 'vue'
import * as http from '../api/http'
import type { WebhookView } from '../api/types'

/** 列表接口对 secret 的打码值（与 service 端 `webhook_view` 保持一致）。 */
const MASKED_SECRET = '••••••••'

interface WebhooksState {
  list: WebhookView[]
  loading: boolean
  creating: boolean
  error: string | null
  /** 刚创建出来的明文 secret：只在这一次会话里展示 */
  secret: string | null
  /** secret 属于哪个 webhook（UI 用来标注"这条的密钥"） */
  secretFor: string | null
}

export const webhooksState = reactive<WebhooksState>({
  list: [],
  loading: false,
  creating: false,
  error: null,
  secret: null,
  secretFor: null,
})

export async function list(): Promise<void> {
  webhooksState.loading = true
  try {
    webhooksState.list = await http.listWebhooks()
    webhooksState.error = null
  } catch (cause) {
    webhooksState.error = http.errorMessage(cause)
  } finally {
    webhooksState.loading = false
  }
}

/**
 * 新建 Webhook。
 *
 * 校验放在客户端只是为了让用户少一次往返；服务端仍会重新校验（URL 协议、
 * 事件列表非空、数量上限），客户端不假设自己是可信输入源。
 */
export async function create(url: string, events: string[]): Promise<WebhookView> {
  const trimmedUrl = url.trim()
  if (trimmedUrl === '') throw new Error('Webhook 地址不能为空')
  if (!/^https?:\/\//u.test(trimmedUrl)) throw new Error('Webhook 地址必须以 http:// 或 https:// 开头')
  if (events.length === 0) throw new Error('至少选择一个事件')

  webhooksState.creating = true
  try {
    const created = await http.createWebhook(trimmedUrl, events)
    // 列表里存打码版：明文只保留在 `secret` 里，供 Alert 展示一次
    webhooksState.list = [{ ...created, secret: MASKED_SECRET }, ...webhooksState.list]
    webhooksState.secret = created.secret
    webhooksState.secretFor = created.id
    webhooksState.error = null
    return created
  } catch (cause) {
    webhooksState.error = http.errorMessage(cause)
    throw cause
  } finally {
    webhooksState.creating = false
  }
}

export async function remove(id: string): Promise<void> {
  try {
    await http.deleteWebhook(id)
    webhooksState.list = webhooksState.list.filter(item => item.id !== id)
    if (webhooksState.secretFor === id) {
      webhooksState.secret = null
      webhooksState.secretFor = null
    }
    webhooksState.error = null
  } catch (cause) {
    webhooksState.error = http.errorMessage(cause)
    throw cause
  }
}

/**
 * 启用 / 停用。
 *
 * 不做乐观更新：切换是个"服务端说了算"的状态（它可能因为权限拒绝），
 * 先改本地再回滚会在弱网下闪一下错误状态。这里等响应回来再改。
 */
export async function toggle(id: string, enabled: boolean): Promise<void> {
  try {
    const result = await http.toggleWebhook(id, enabled)
    webhooksState.list = webhooksState.list.map(item =>
      item.id === id ? { ...item, enabled: result.enabled } : item
    )
    webhooksState.error = null
  } catch (cause) {
    webhooksState.error = http.errorMessage(cause)
    throw cause
  }
}
