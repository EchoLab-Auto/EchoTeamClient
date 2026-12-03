<script lang="ts">
/**
 * 一条 Agent 工具审批卡片（M2）。
 *
 * 为什么用「卡片」而不是复用消息气泡：一次审批是 Agent 主动中断、把决定权交回
 * 给人的同步点，它的生命周期（pending → approved/rejected/expired）比一条消息长得
 * 多，而且需要承载「谁在什么时候决定的」这类结构化信息。给它独立的边界和状态区，
 * 用户扫一眼消息流就能看出「这里在等我」。
 *
 * 展示型组件：不发请求、不碰 store，只渲染 approval 并把点击收敛成 decide 事件。
 */

/**
 * 与 api/types.ts 的 ApprovalView 结构一一对应。
 * 这里不 import 协议类型：展示组件要能被任意 mock/预览页复用，结构兼容即可。
 * 放在普通 script 块里导出（script setup 不允许 ES 导出），父组件（消息流/审批列表）拼数据与写 handler 时可直接复用。
 */
export interface ApprovalLike {
  id: string
  channel_id: string
  message_id?: string | null
  agent_id: string
  tool_name: string
  tool_input: string
  call_id: string
  reason?: string | null
  status: 'pending' | 'approved' | 'rejected' | 'expired' | string
  requested_at: number
  decided_at?: number | null
  decided_by?: string | null
  note?: string | null
}
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { NeumorphismButton, NeumorphismTag, NeumorphismTextarea } from '@echolab-auto/ui-frame'

const props = withDefaults(
  defineProps<{
    approval: ApprovalLike
    /** Agent 展示名：父组件有成员表时传进来，否则回退 agent_id */
    agentName?: string
    /** 决策人展示名：同上，回退 decided_by */
    deciderName?: string
    /** 父组件正在提交决定：禁用按钮，避免连点发出两次决定 */
    busy?: boolean
  }>(),
  { agentName: '', deciderName: '', busy: false }
)

const emit = defineEmits<{
  decide: [approved: boolean, note?: string]
}>()

type StatusKind = 'pending' | 'approved' | 'rejected' | 'expired' | 'unknown'
type TagVariant = 'default' | 'primary' | 'success' | 'warning' | 'error' | 'info'

interface StatusMeta {
  kind: StatusKind
  label: string
  variant: TagVariant
}

/**
 * 用 switch 而不是查表：status 在协议里是裸 string（服务端可能新增状态），
 * 查表要先断言索引键；switch 既能收窄类型，又天然给出「未知状态」的兜底分支。
 */
function statusMetaOf(status: string): StatusMeta {
  switch (status) {
    case 'pending':
      return { kind: 'pending', label: '待审批', variant: 'warning' }
    case 'approved':
      return { kind: 'approved', label: '已批准', variant: 'success' }
    case 'rejected':
      return { kind: 'rejected', label: '已拒绝', variant: 'error' }
    case 'expired':
      return { kind: 'expired', label: '已过期', variant: 'default' }
    default:
      return { kind: 'unknown', label: status === '' ? '未知状态' : status, variant: 'default' }
  }
}

const meta = computed<StatusMeta>(() => statusMetaOf(props.approval.status))
const agentLabel = computed<string>(() => props.agentName || props.approval.agent_id)

/** 已决状态的一行说明：结果徽标已经表达了「结论」，这里补「谁 + 何时」。 */
const decisionText = computed<string>(() => {
  const approval = props.approval
  if (approval.status === 'expired') return '超时未处理，审批已自动过期'
  if (approval.status !== 'approved' && approval.status !== 'rejected') {
    return `状态：${approval.status}`
  }
  const who = props.deciderName || approval.decided_by || '未知操作人'
  const when =
    typeof approval.decided_at === 'number' && approval.decided_at > 0
      ? formatDateTime(approval.decided_at)
      : ''
  return when === '' ? `决策人：${who}` : `决策人：${who} · ${when}`
})

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

/** 卡片内用 HH:mm 就够；完整时间放 title，悬停再看。 */
function formatTime(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '—'
  const date = new Date(timestamp)
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

function formatDateTime(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '—'
  const date = new Date(timestamp)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${formatTime(timestamp)}`
}

// ── 本地状态 ────────────────────────────────────────────────────────────────
// tool_input 折叠态
const toolInputRef = ref<HTMLElement | null>(null)
const toolInputExpanded = ref(false)
const toolInputOverflows = ref(false)
// 决定态：备注 + 「刚点了哪个按钮」（用于只给被点的按钮挂 spinner）
const note = ref('')
const pendingChoice = ref<'approve' | 'reject' | null>(null)

/**
 * 只在折叠态量高度：展开后 clientHeight 已经等于内容高度，
 * 「是否超过 4 行」的答案就此消失（永远量出不溢出）。
 * scrollHeight 在 overflow: hidden 的盒子上依然返回完整内容高度，所以折叠态可量。
 */
function measureToolInput(): void {
  const element = toolInputRef.value
  if (element === null || toolInputExpanded.value) return
  toolInputOverflows.value = element.scrollHeight > element.clientHeight + 1
}

/**
 * 宽度变化会改变换行数（侧栏收起、窗口缩放），「是否超过 4 行」的答案跟着变。
 * 只观察 <pre> 自身：观察父级会把整棵子树的变化都引进来，而这里只关心自己的高度。
 */
let resizeObserver: ResizeObserver | null = null

onMounted(() => {
  measureToolInput()
  if (typeof ResizeObserver === 'undefined') return
  resizeObserver = new ResizeObserver(() => measureToolInput())
  if (toolInputRef.value !== null) resizeObserver.observe(toolInputRef.value)
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  resizeObserver = null
})

// 内容变了（极少见，但审批可能被服务端改写）就回到折叠态重新量
watch(
  () => props.approval.tool_input,
  () => {
    toolInputExpanded.value = false
    void nextTick(measureToolInput)
  }
)

// 换一条审批时清空备注与折叠态：残留输入会让人以为已经填过
watch(
  () => props.approval.id,
  () => {
    note.value = ''
    pendingChoice.value = null
    toolInputExpanded.value = false
    toolInputOverflows.value = false
    void nextTick(measureToolInput)
  }
)

// 父组件提交结束后复位：失败时按钮要能再点一次
watch(
  () => props.busy,
  busy => {
    if (!busy) pendingChoice.value = null
  }
)

function toggleToolInput(): void {
  toolInputExpanded.value = !toolInputExpanded.value
  // 收起后重新量（折叠态的 scrollHeight/clientHeight 才有比较意义）
  if (!toolInputExpanded.value) void nextTick(measureToolInput)
}

function decide(approved: boolean): void {
  if (props.busy) return
  pendingChoice.value = approved ? 'approve' : 'reject'
  const trimmed = note.value.trim()
  // 空备注不传：让父组件/服务端走「无备注」分支，省掉一条空字符串
  if (trimmed === '') emit('decide', approved)
  else emit('decide', approved, trimmed)
}
</script>

<template>
  <article class="approval" :class="`approval--${meta.kind}`">
    <header class="approval__head">
      <NeumorphismTag :variant="meta.variant" :size="11" rounded>{{ meta.label }}</NeumorphismTag>
      <span class="approval__tool" :title="approval.tool_name">{{ approval.tool_name }}</span>
      <span class="approval__spacer" />
      <time class="approval__time" :title="formatDateTime(approval.requested_at)">
        {{ formatTime(approval.requested_at) }}
      </time>
    </header>

    <p class="approval__source">
      <span class="approval__agent">{{ agentLabel }}</span>
      请求调用工具
    </p>

    <p v-if="approval.reason" class="approval__reason">{{ approval.reason }}</p>

    <div class="approval__io">
      <span class="approval__io-label">工具输入</span>
      <pre
        ref="toolInputRef"
        class="approval__pre"
        :class="{ 'approval__pre--clamped': !toolInputExpanded }"
        >{{ approval.tool_input === '' ? '（空）' : approval.tool_input }}</pre
      >
      <!-- 折叠控件只在真的溢出时出现：没有溢出还显示「展开」会制造交互噪音 -->
      <button v-if="toolInputOverflows" type="button" class="approval__more" @click="toggleToolInput">
        {{ toolInputExpanded ? '收起' : '展开全部' }}
      </button>
    </div>

    <div v-if="meta.kind === 'pending'" class="approval__actions">
      <NeumorphismTextarea
        v-model="note"
        class="approval__note"
        :rows="2"
        :auto-resize="true"
        :maxlength="500"
        :disabled="busy"
        placeholder="备注（可选，拒绝时建议说明原因）"
        aria-label="审批备注"
      />
      <div class="approval__buttons">
        <NeumorphismButton
          variant="primary"
          :size="34"
          :disabled="busy"
          :loading="busy && pendingChoice === 'approve'"
          @click="decide(true)"
        >
          批准
        </NeumorphismButton>
        <NeumorphismButton
          variant="raised"
          :size="34"
          class="approval__reject"
          :disabled="busy"
          :loading="busy && pendingChoice === 'reject'"
          @click="decide(false)"
        >
          拒绝
        </NeumorphismButton>
      </div>
      <p class="approval__hint">批准后该工具调用会继续执行；拒绝则 Agent 会收到拒绝结果。</p>
    </div>

    <footer v-else class="approval__decision">
      <span class="approval__decision-text">{{ decisionText }}</span>
      <p v-if="approval.note" class="approval__note-text">备注：{{ approval.note }}</p>
    </footer>
  </article>
</template>

<style scoped lang="scss">
.approval {
  display: flex;
  flex-direction: column;
  gap: var(--nm-spacing-sm);
  max-width: min(100%, 640px);
  padding: var(--nm-spacing-12) var(--nm-spacing-14);
  border-radius: var(--nm-border-radius-md);
  // 左侧色条是「状态信号」：消息流里不用读文字就知道这是待办还是已决
  border-left: 3px solid var(--nm-border-color);
  background-color: var(--nm-surface-raised);
  box-shadow:
    3px 3px 10px var(--nm-shadow-dark),
    -2px -2px 8px var(--nm-shadow-light);

  &--pending {
    border-left-color: var(--nm-color-warning);
  }

  &--approved {
    border-left-color: var(--nm-color-success);
  }

  &--rejected {
    border-left-color: var(--nm-color-error);
  }
}

.approval__head {
  display: flex;
  align-items: center;
  gap: var(--nm-spacing-sm);
  min-width: 0;
}

.approval__tool {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--nm-font-mono);
  font-size: var(--nm-font-sm);
  font-weight: 600;
  color: var(--nm-text-primary);
}

.approval__spacer {
  flex: 1;
  min-width: var(--nm-spacing-xs);
}

.approval__time {
  flex: none;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-disabled);
  font-variant-numeric: tabular-nums;
}

.approval__source {
  margin: 0;
  font-size: var(--nm-font-sm);
  color: var(--nm-text-secondary);
}

.approval__agent {
  color: var(--nm-text-primary);
  font-weight: 600;
}

.approval__reason {
  margin: 0;
  padding: var(--nm-spacing-xs) var(--nm-spacing-sm);
  border-left: 2px solid var(--nm-neutral-300);
  border-radius: var(--nm-border-radius-xs);
  background-color: var(--nm-chat-tray-bg);
  font-size: var(--nm-font-sm);
  line-height: 1.6;
  color: var(--nm-text-secondary);
  white-space: pre-wrap;
  word-break: break-word;
}

.approval__io {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.approval__io-label {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  letter-spacing: 0.04em;
}

// 等宽 + 凹陷井：工具输入是结构化文本，对齐后可读性远高于比例字体
.approval__pre {
  margin: 0;
  padding: var(--nm-spacing-sm);
  border-radius: var(--nm-border-radius-sm);
  background-color: var(--nm-chat-sunk-bg);
  box-shadow:
    inset 1px 1px 3px var(--nm-shadow-dark),
    inset -1px -1px 2px var(--nm-shadow-light);
  font-family: var(--nm-font-mono);
  font-size: var(--nm-font-xs);
  line-height: 1.55;
  color: var(--nm-text-secondary);
  white-space: pre-wrap;
  word-break: break-word;
  // 展开态仍有兜底上限，避免一段超大入参把卡片（和整个消息流）撑爆
  max-height: 240px;
  overflow: auto;
  overscroll-behavior: contain;

  &--clamped {
    // 4 行 = 4 × 1.55em；脚本里的 measureToolInput 用 scrollHeight/clientHeight 判断是否溢出
    max-height: calc(4 * 1.55em);
    overflow: hidden;
  }
}

.approval__more {
  align-self: flex-start;
  padding: 0;
  border: none;
  background: none;
  font: inherit;
  font-size: var(--nm-font-xs);
  color: var(--nm-accent-text);
  cursor: pointer;

  &:hover {
    text-decoration: underline;
  }
}

.approval__actions {
  display: flex;
  flex-direction: column;
  gap: var(--nm-spacing-sm);
  padding-top: var(--nm-spacing-xs);
  border-top: 1px solid var(--nm-border-subtle);
}

.approval__note {
  width: 100%;
}

.approval__buttons {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--nm-spacing-sm);
}

// 拒绝是破坏性动作，按钮文字用错误色（组件根节点的 class 特异性高于 .nm-button 的 color）
.approval__reject {
  color: var(--nm-color-error);
}

.approval__hint {
  margin: 0;
  font-size: var(--nm-font-xs);
  line-height: 1.5;
  color: var(--nm-text-disabled);
}

.approval__decision {
  display: flex;
  flex-direction: column;
  gap: var(--nm-spacing-2xs);
  padding-top: var(--nm-spacing-xs);
  border-top: 1px solid var(--nm-border-subtle);
}

.approval__decision-text {
  font-size: var(--nm-font-sm);
  color: var(--nm-text-secondary);
}

.approval__note-text {
  margin: 0;
  font-size: var(--nm-font-xs);
  line-height: 1.5;
  color: var(--nm-text-placeholder);
  white-space: pre-wrap;
  word-break: break-word;
}
</style>
