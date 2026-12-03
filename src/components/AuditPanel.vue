<script lang="ts">
/**
 * 审计日志面板（M3）。
 *
 * 展示型组件：筛选、翻页、刷新都只是 emit，取数与游标由父组件持有——
 * 审计是「同一份数据被多个入口复用」的场景（设置页 / 频道详情 / 全局面板），
 * 把请求塞进组件会让每个入口各写一套缓存。
 *
 * 关于动作名：服务端返回的是稳定英文 action（`message.create` 这类），直接展示
 * 对普通成员是噪音，所以做一张中文映射表；表里没有的新动作原样显示——
 * 宁可露出英文，也不能把没翻译过的动作硬塞进「其他」里丢掉信息。
 *
 * 行数据结构放在普通 script 块里导出（script setup 不允许 ES 导出），父组件拼 entries 时可直接复用。
 */

/** 与 api/types.ts 的 AuditEntry 结构兼容 */
export interface AuditEntryLike {
  id: number
  actor_id?: string | null
  actor_name?: string | null
  action: string
  target_type?: string | null
  target_id?: string | null
  detail?: unknown
  created_at: number
}
</script>

<script setup lang="ts">
import { computed } from 'vue'
import {
  NeumorphismButton,
  NeumorphismEmpty,
  NeumorphismSelect,
  NeumorphismSpinner,
  NeumorphismTag,
  NeumorphismTooltip,
} from '@echolab-auto/ui-frame'

const props = withDefaults(
  defineProps<{
    entries: AuditEntryLike[]
    loading?: boolean
    /** 动作前缀（'' = 全部） */
    actionFilter?: string
    /** 还有下一页：底部「加载更多」据此显隐 */
    hasMore?: boolean
  }>(),
  { loading: false, actionFilter: '', hasMore: false }
)

const emit = defineEmits<{
  'update:actionFilter': [value: string]
  'load-more': []
  refresh: []
}>()

// ── 动作 → 中文 + 语义分类 ──────────────────────────────────────────────────
// 表里列的是服务端实际会写 action 的那些（见 EchoTeamServer 的审计调用点）；
// 新增动作没同步过来时会原样显示英文，不会丢信息
const ACTION_LABELS: Record<string, string> = {
  'message.create': '发消息',
  'message.edit': '编辑消息',
  'message.update': '更新消息',
  'message.recall': '撤回消息',
  'message.final': '生成完成',
  'member.invite': '邀请成员',
  'member.remove': '移除成员',
  'member.update': '更新成员',
  'member.role_grant': '授予角色',
  'approval.decide': '审批决定',
  'channel.create': '建频道',
  'channel.update': '更新频道',
  'channel.delete': '删频道',
  'channel.archive': '归档频道',
  'auth.login': '登录',
  'auth.login_failed': '登录失败',
  'auth.logout': '登出',
  'auth.password_changed': '改密码',
  'webhook.create': '建 Webhook',
  'webhook.delete': '删 Webhook',
  'agent.create': '创建 Agent',
  'agent.update': '更新 Agent',
  'agent.token_rotate': '轮换 Agent 令牌',
  'workspace.create': '建工作区',
  'workspace.transfer_ownership': '转移所有权',
}

/** 写 / 删 / 权限三类用不同颜色：审计列表是靠「异常动作」扫读的，颜色先于文字进入视线 */
type ActionTone = 'write' | 'delete' | 'permission' | 'other'

const TAG_VARIANT: Record<ActionTone, 'default' | 'info' | 'warning' | 'error'> = {
  write: 'info',
  delete: 'error',
  permission: 'warning',
  other: 'default',
}

// 顺序有意义：remove / recall 既是写也是删，必须按「删」优先判定；
// auth.*（登录、改密码、轮换令牌）算权限类——安全事件值得用琥珀色提醒
const DELETE_HINTS = ['delete', 'remove', 'recall', 'revoke', 'kick', 'disable', 'archive']
const PERMISSION_HINTS = [
  'transfer',
  'ownership',
  'role',
  'permission',
  'invite',
  'decide',
  'grant',
  'auth.',
  'password',
  'token',
]
const WRITE_HINTS = ['create', 'update', 'edit', 'send', 'post', 'upload', 'login', 'logout', 'rename', 'final']

function toneOf(action: string): ActionTone {
  if (DELETE_HINTS.some(hint => action.includes(hint))) return 'delete'
  if (PERMISSION_HINTS.some(hint => action.includes(hint))) return 'permission'
  if (WRITE_HINTS.some(hint => action.includes(hint))) return 'write'
  return 'other'
}

// ── 文案 / 时间 ────────────────────────────────────────────────────────────
function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

/** 列表里精确到秒：审计的用途就是对齐「谁在什么时候做了什么」 */
function formatTime(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '—'
  const date = new Date(timestamp)
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(
    date.getMinutes()
  )}:${pad2(date.getSeconds())}`
}

function formatDateTime(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '—'
  const date = new Date(timestamp)
  return `${date.getFullYear()}-${formatTime(timestamp)}`
}

// ── detail（unknown）序列化 ────────────────────────────────────────────────
const DETAIL_PREVIEW_LIMIT = 100

function stringifyDetail(detail: unknown): string {
  if (detail === undefined || detail === null) return ''
  // 已经是文本的 detail 原样显示：再 JSON.stringify 一次会多出一层引号
  if (typeof detail === 'string') return detail
  try {
    const json: string | undefined = JSON.stringify(detail)
    return typeof json === 'string' ? json : ''
  } catch {
    // 循环引用 / BigInt 等结构会让 JSON.stringify 抛错；
    // 一条审计的 detail 不该把整个面板炸掉，退回空串
    return ''
  }
}

interface TextPreview {
  text: string
  truncated: boolean
}

function previewOf(text: string): TextPreview {
  if (text.length <= DETAIL_PREVIEW_LIMIT) return { text, truncated: false }
  return { text: `${text.slice(0, DETAIL_PREVIEW_LIMIT)}…`, truncated: true }
}

// ── 视图模型 ────────────────────────────────────────────────────────────────
interface AuditRow {
  key: string
  time: string
  fullTime: string
  actor: string
  actionLabel: string
  variant: 'default' | 'info' | 'warning' | 'error'
  target: string
  detail: string
  detailFull: string
  detailTruncated: boolean
}

/** 预计算：JSON 序列化 + 截断在模板里每渲染一次就要跑一遍，成本随行数线性增长 */
const rows = computed<AuditRow[]>(() =>
  props.entries.map(entry => {
    const detailFull = stringifyDetail(entry.detail)
    const preview = previewOf(detailFull)
    const target = [entry.target_type, entry.target_id]
      .filter((part): part is string => typeof part === 'string' && part !== '')
      .join(' · ')
    const tone = toneOf(entry.action)
    return {
      key: String(entry.id),
      time: formatTime(entry.created_at),
      fullTime: formatDateTime(entry.created_at),
      actor: entry.actor_name || entry.actor_id || '系统',
      actionLabel: ACTION_LABELS[entry.action] ?? entry.action,
      variant: TAG_VARIANT[tone],
      target,
      detail: preview.text,
      detailFull,
      detailTruncated: preview.truncated,
    }
  })
)

const FILTER_OPTIONS: Array<{ label: string; value: string }> = [
  { label: '全部动作', value: '' },
  { label: 'message · 消息', value: 'message' },
  { label: 'member · 成员', value: 'member' },
  { label: 'channel · 频道', value: 'channel' },
  { label: 'auth · 登录', value: 'auth' },
  { label: 'approval · 审批', value: 'approval' },
  { label: 'webhook · Webhook', value: 'webhook' },
  { label: 'agent · Agent', value: 'agent' },
  { label: 'workspace · 工作区', value: 'workspace' },
]

/**
 * Select 的 modelValue 是联合类型（它还支持多选/数字）；这个下拉只有单选字符串，
 * 其他形态按「全部」兜底，避免把数组静默拼成 "a,b" 传给父组件。
 */
function onFilterChange(value: string | number | (string | number)[] | undefined): void {
  emit('update:actionFilter', typeof value === 'string' ? value : '')
}
</script>

<template>
  <section class="audit-panel" aria-label="审计日志">
    <header class="audit-panel__head">
      <h3 class="audit-panel__title">审计日志</h3>
      <span class="audit-panel__count">{{ entries.length }}{{ hasMore ? '+' : '' }}</span>
      <span class="audit-panel__spacer" />
      <NeumorphismSelect
        class="audit-panel__filter"
        :model-value="actionFilter"
        :options="FILTER_OPTIONS"
        :size="32"
        aria-label="按动作类型筛选"
        @update:model-value="onFilterChange"
      />
      <NeumorphismButton
        variant="ghost"
        shape="square"
        :size="32"
        :loading="loading"
        aria-label="刷新审计日志"
        @click="emit('refresh')"
      >
        ↻
      </NeumorphismButton>
    </header>

    <div class="audit-panel__body">
      <div v-if="loading && rows.length === 0" class="audit-panel__state">
        <NeumorphismSpinner :size="22" label="加载审计日志" />
        <span class="audit-panel__state-text">加载中…</span>
      </div>

      <NeumorphismEmpty
        v-else-if="rows.length === 0"
        :size="72"
        description="暂无审计记录"
      />

      <ul v-else class="audit-panel__list">
        <li v-for="row in rows" :key="row.key" class="entry">
          <div class="entry__head">
            <time class="entry__time" :title="row.fullTime">{{ row.time }}</time>
            <NeumorphismTag :variant="row.variant" :size="11" rounded>
              {{ row.actionLabel }}
            </NeumorphismTag>
            <span class="entry__actor" :title="row.actor">{{ row.actor }}</span>
            <span class="entry__spacer" />
            <span v-if="row.target" class="entry__target">{{ row.target }}</span>
          </div>

          <div v-if="row.detail" class="entry__detail">
            <!-- 只有被截断时才包 Tooltip：没截断的文案悬停再弹一遍是干扰 -->
            <NeumorphismTooltip v-if="row.detailTruncated" :content="row.detailFull" position="top">
              <template #default="{ contentId }">
                <span class="entry__detail-text" :aria-describedby="contentId">{{ row.detail }}</span>
              </template>
            </NeumorphismTooltip>
            <span v-else class="entry__detail-text">{{ row.detail }}</span>
          </div>
        </li>
      </ul>
    </div>

    <footer v-if="hasMore" class="audit-panel__foot">
      <NeumorphismButton variant="raised" :size="32" :loading="loading" @click="emit('load-more')">
        加载更多
      </NeumorphismButton>
    </footer>
  </section>
</template>

<style scoped lang="scss">
.audit-panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
  gap: var(--nm-spacing-sm);
  color: var(--nm-text-primary);
}

.audit-panel__head {
  display: flex;
  align-items: center;
  gap: var(--nm-spacing-sm);
  padding: 0 var(--nm-spacing-2xs);
}

.audit-panel__title {
  margin: 0;
  font-size: var(--nm-font-lg);
  font-weight: 700;
  color: var(--nm-text-primary);
}

.audit-panel__count {
  font-size: var(--nm-font-sm);
  color: var(--nm-text-placeholder);
  font-variant-numeric: tabular-nums;
}

.audit-panel__spacer {
  flex: 1;
  min-width: var(--nm-spacing-xs);
}

.audit-panel__filter {
  flex: none;
  width: 148px;
}

.audit-panel__body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
}

.audit-panel__state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--nm-spacing-sm);
  padding: var(--nm-spacing-xl) var(--nm-spacing-md);
  color: var(--nm-text-placeholder);
}

.audit-panel__state-text {
  font-size: var(--nm-font-sm);
}

.audit-panel__list {
  margin: 0;
  padding: var(--nm-spacing-xs);
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: var(--nm-spacing-xs);
}

.entry {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: var(--nm-spacing-sm) var(--nm-spacing-12);
  border-radius: var(--nm-border-radius-sm);
  background-color: var(--nm-surface-raised);
  box-shadow:
    2px 2px 6px var(--nm-shadow-dark),
    -2px -2px 6px var(--nm-shadow-light);
}

.entry__head {
  display: flex;
  align-items: center;
  gap: var(--nm-spacing-xs);
  min-width: 0;
}

.entry__time {
  flex: none;
  font-family: var(--nm-font-mono);
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  font-variant-numeric: tabular-nums;
}

.entry__actor {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--nm-font-sm);
  font-weight: 600;
  color: var(--nm-text-primary);
}

.entry__spacer {
  flex: 1;
  min-width: var(--nm-spacing-xs);
}

.entry__target {
  flex: none;
  font-family: var(--nm-font-mono);
  font-size: var(--nm-font-xs);
  color: var(--nm-text-disabled);
}

.entry__detail {
  min-width: 0;
}

// detail 是结构化数据，等宽字体让 key/value 对齐；单行溢出截断，完整内容走 Tooltip
.entry__detail-text {
  display: block;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--nm-font-mono);
  font-size: var(--nm-font-xs);
  line-height: 1.5;
  color: var(--nm-text-secondary);
}

.audit-panel__foot {
  display: flex;
  justify-content: center;
  padding: var(--nm-spacing-xs) 0 var(--nm-spacing-2xs);
}
</style>
