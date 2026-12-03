/**
 * 审计日志分页（M3）。
 *
 * 服务端 `GET /api/audit?action=&actor_id=&limit=&before_id=` 按 `id DESC` 返回，
 * 所以分页游标用**最后一条的 id**（`before_id`），而不是页码：
 * - 审计是持续写入的表，用 offset 翻页会因为新条目插入而重复/漏读；
 * - id 单调递增，天然是稳定游标（新条目只会插在"更上面"，不影响往下翻）。
 *
 * `action` 在服务端是 `LIKE 'prefix%'`，所以传 `message` 就能匹配
 * `message.create` / `message.edit` / `message.recall`——UI 的筛选项因此写成
 * 类别而不是逐条动作名。
 */

import { reactive } from 'vue'
import * as http from '../api/http'
import type { AuditEntry } from '../api/types'

/** 每页条数：50 条在 420px 宽的抽屉里大约两屏，翻页手感不碎也不卡。 */
const PAGE_SIZE = 50

interface AuditState {
  /** 按 id 倒序（最新在前），与服务端顺序一致 */
  entries: AuditEntry[]
  /** 空串 = 不过滤；否则是动作名前缀（如 `message`） */
  actionFilter: string
  /** 是否还有更早的一页 */
  hasMore: boolean
  loading: boolean
  error: string | null
}

export const auditState = reactive<AuditState>({
  entries: [],
  actionFilter: '',
  hasMore: false,
  loading: false,
  error: null,
})

let inflight: Promise<void> | null = null

function cursorOf(entries: AuditEntry[]): number | undefined {
  const last = entries[entries.length - 1]
  return last === undefined ? undefined : last.id
}

/**
 * 加载一页。
 *
 * @param reset true = 从头加载（首次进入 / 刷新 / 换筛选条件）；
 *              false = 用 before_id 往更早翻一页。
 */
export async function load(reset = false): Promise<void> {
  if (inflight !== null) {
    // 已有请求在飞：先等它落地再决定。
    // reset 不能直接复用那个请求——否则"切换筛选条件"会拿到上一条件的结果。
    await inflight
    if (!reset) return
  }
  // 已经翻到底就别再发请求（"加载更多"按钮仍可能被点到）
  if (!reset && auditState.entries.length > 0 && !auditState.hasMore) return

  auditState.loading = true
  inflight = (async () => {
    try {
      const page = await http.listAudit({
        action: auditState.actionFilter === '' ? undefined : auditState.actionFilter,
        limit: PAGE_SIZE,
        beforeId: reset ? undefined : cursorOf(auditState.entries),
      })
      if (reset) {
        auditState.entries = page
      } else {
        // 防御性去重：极端情况下（同一毫秒两条、或重连后重复点）服务端可能返回
        // 已有条目，重复 key 会让列表渲染告警
        const seen = new Set(auditState.entries.map(entry => entry.id))
        auditState.entries = [...auditState.entries, ...page.filter(entry => !seen.has(entry.id))]
      }
      auditState.hasMore = page.length === PAGE_SIZE
      auditState.error = null
    } catch (cause) {
      auditState.error = http.errorMessage(cause)
    } finally {
      auditState.loading = false
      inflight = null
    }
  })()
  return inflight
}

/** 切换动作名前缀筛选：重置游标并重新拉第一页。 */
export async function setActionFilter(action: string): Promise<void> {
  if (action === auditState.actionFilter) return
  auditState.actionFilter = action
  auditState.hasMore = false
  // 清空列表再拉：旧筛选条件下的条目留着会让用户以为筛选没生效
  auditState.entries = []
  await load(true)
}

/** 刷新（保持当前筛选条件，回到第一页）。 */
export async function refresh(): Promise<void> {
  await load(true)
}
