<script setup lang="ts">
/**
 * 单个 Block 的渲染器。
 *
 * 为什么要按 Block 而不是按"消息文本"渲染：一条 Agent 消息可能同时包含
 * 正文、思考、工具调用。它们的交互语义完全不同（正文常显 / 思考默认折叠 /
 * 工具可展开看输入输出），压成一段文本就丢掉了这些结构。
 *
 * ChatFold 是 ui-frame 提供的原子（负责折叠行为 + 新拟态凹陷井），
 * 这里只负责"折叠标题里放什么"——与 examples/pages/ChatPage.vue 的组装一致。
 */
import { watchEffect } from 'vue'
import { NeumorphismIcon } from '@echolab-auto/ui-frame'
import { ChatFold } from '@echolab-auto/ui-frame/chat'
import type { Block, ToolStatus } from '../api/types'
import { formatBytes } from '../utils/format'
import { attachmentUrl } from '../api/http'
import { session } from '../stores/session'
import { cachedPlaintext, decryptFailure, primeDecrypt } from '../stores/e2ee'

const props = withDefaults(
  defineProps<{
    block: Block
    /** 加密块需要这三个上下文才能解出明文并命中缓存。 */
    channelId?: string
    messageId?: string
    blockIndex?: number
    /** 是否正在流式输出（密文块在流式时还没写全，不该尝试解密）。 */
    streaming?: boolean
  }>(),
  { channelId: '', messageId: '', blockIndex: 0, streaming: false },
)

/**
 * 密文块在渲染时按需解密。
 *
 * 为什么不在消息入库时批量解密：解密要 `channelId + messageId + 块下标` 三元组
 * 做缓存键，渲染点天然都有；而入库处要为每条消息拼上下文，且"没有信封时收到的
 * 历史消息"会在每次拉历史时重复尝试解密（必然失败，纯浪费）。
 */
watchEffect(() => {
  if (props.block.type !== 'encrypted') return
  const me = session.me
  if (me === null) return
  const channelId = props.channelId
  const messageId = props.messageId
  if (channelId === '' || messageId === '') return
  if (props.streaming) return
  void primeDecrypt(channelId, messageId, props.blockIndex, props.block, me.id)
})

function plaintextOfEncrypted(): string | undefined {
  if (props.block.type !== 'encrypted') return undefined
  return cachedPlaintext(props.channelId, props.messageId, props.blockIndex)
}

function failureOfEncrypted(): string | undefined {
  if (props.block.type !== 'encrypted') return undefined
  return decryptFailure(props.channelId, props.messageId, props.blockIndex)
}

const toolStatusLabel: Record<ToolStatus, string> = {
  running: '运行中',
  succeeded: '成功',
  failed: '失败',
}
</script>

<template>
  <!-- 正文：保留换行；超长内容在块内滚动，避免一条长回复把整个消息流撑爆 -->
  <div v-if="block.type === 'text'" class="block block--text">{{ block.text }}</div>

  <!-- 推理：默认收起，标题固定「思考过程」，展开后是弱化的正文 -->
  <ChatFold v-else-if="block.type === 'reasoning'" class="block block--reasoning">
    <template #head="{ open }">
      <span class="fold-head">
        <NeumorphismIcon name="sparkle" size="xs" />
        <span class="fold-title">思考过程</span>
        <span class="fold-meta">{{ open ? '收起' : `${block.text.length} 字` }}</span>
      </span>
    </template>
    <div class="fold-body">{{ block.text }}</div>
  </ChatFold>

  <!-- 工具调用：标题显示工具名 + 状态；运行中默认展开，结束的调用默认收起 -->
  <ChatFold
    v-else-if="block.type === 'tool'"
    class="block block--tool"
    :default-open="block.status === 'running'"
  >
    <template #head>
      <span class="fold-head">
        <NeumorphismIcon name="gear" size="xs" />
        <span class="fold-title">{{ block.name }}</span>
        <span class="tool-status" :class="`tool-status--${block.status}`">
          {{ toolStatusLabel[block.status] }}
        </span>
      </span>
    </template>
    <div class="tool-body">
      <div class="tool-section">
        <span class="tool-label">输入</span>
        <pre class="tool-pre">{{ block.input === '' ? '（空）' : block.input }}</pre>
      </div>
      <div
        v-if="block.output !== undefined && block.output !== null && block.output !== ''"
        class="tool-section"
      >
        <span class="tool-label">输出</span>
        <pre class="tool-pre">{{ block.output }}</pre>
      </div>
      <div v-if="block.error" class="tool-error">错误：{{ block.error }}</div>
    </div>
  </ChatFold>

  <!-- 系统提示：左侧细条 + 次要色，存在感弱于气泡正文 -->
  <div v-else-if="block.type === 'notice'" class="block block--notice">{{ block.text }}</div>

  <!-- 密文块（M4）：解出来就显示明文，解不出就说清原因 -->
  <div v-else-if="block.type === 'encrypted'" class="block block--encrypted">
    <template v-if="plaintextOfEncrypted() !== undefined">
      {{ plaintextOfEncrypted() }}
    </template>
    <span v-else-if="failureOfEncrypted() !== undefined" class="block--encrypted__error">
      <NeumorphismIcon name="warning" size="xs" />
      无法解密：{{ failureOfEncrypted() }}
    </span>
    <span v-else class="block--encrypted__pending">解密中…</span>
  </div>

  <!-- 附件（M2 才会上传，协议已定，先渲染出来） -->
  <a
    v-else-if="block.type === 'attachment'"
    class="block block--attachment"
    :href="attachmentUrl(block.url)"
    target="_blank"
    rel="noreferrer"
  >
    target="_blank"
    rel="noreferrer"
  >
    <NeumorphismIcon name="file" size="sm" />
    <span class="attachment-name">{{ block.name }}</span>
    <span class="attachment-meta">{{ block.mime }}<template v-if="block.size > 0"> · {{ formatBytes(block.size) }}</template></span>
  </a>
</template>

<style scoped lang="scss">
.block {
  min-width: 0;
}

.block--encrypted {
  white-space: pre-wrap;
  word-break: break-word;
  line-height: 1.65;
  max-height: 420px;
  overflow: auto;
}

.block--encrypted__error {
  display: inline-flex;
  align-items: center;
  gap: var(--et-gap-inline);
  color: var(--nm-text-secondary);
  font-size: var(--nm-font-sm);
}

.block--encrypted__pending {
  color: var(--nm-text-secondary);
  font-size: var(--nm-font-sm);
  font-style: italic;
}

.block--text {
  white-space: pre-wrap;
  word-break: break-word;
  line-height: 1.65;
  // 长文本块内滚动：消息流保持可扫读，同时不丢内容
  max-height: 420px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
}

.block--reasoning {
  margin: var(--et-gap-tight) 0;
}

.fold-head {
  display: inline-flex;
  align-items: center;
  gap: var(--et-gap-inline);
  min-width: 0;
}

.fold-title {
  font-size: var(--nm-font-sm);
  font-weight: 600;
  color: var(--nm-text-secondary);
}

.fold-meta {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-disabled);
  font-variant-numeric: tabular-nums;
}

.fold-body {
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--nm-text-secondary);
  font-size: var(--nm-font-sm);
  line-height: 1.6;
  max-height: 260px;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.tool-status {
  font-size: var(--nm-font-xs);
  font-weight: 600;
  padding: 1px var(--et-pad-row);
  border-radius: var(--nm-border-radius-full);
  background-color: color-mix(in srgb, var(--nm-shadow-ambient-md) 80%, transparent);
  color: var(--nm-text-secondary);

  &--running {
    color: var(--nm-color-warning);
  }

  &--succeeded {
    color: var(--nm-color-success);
  }

  &--failed {
    color: var(--nm-color-error);
  }
}

.tool-body {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-block);
}

.tool-section {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
}

.tool-label {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  letter-spacing: 0.04em;
}

// 工具输入输出等宽：结构化文本对齐后可读性远高于比例字体
.tool-pre {
  margin: 0;
  padding: var(--et-pad-panel);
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
  max-height: 240px;
  overflow: auto;
  overscroll-behavior: contain;
}

.tool-error {
  font-size: var(--nm-font-sm);
  color: var(--nm-color-error);
  white-space: pre-wrap;
  word-break: break-word;
}

.block--notice {
  margin: var(--et-gap-tight) 0;
  padding-left: var(--et-pad-row);
  border-left: 2px solid var(--nm-neutral-300);
  color: var(--nm-text-secondary);
  font-size: var(--nm-font-sm);
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}

.block--attachment {
  display: inline-flex;
  align-items: center;
  gap: var(--et-gap-inline);
  padding: var(--et-pad-row) var(--et-pad-panel);
  border-radius: var(--nm-border-radius-sm);
  background-color: var(--nm-surface-raised);
  box-shadow:
    2px 2px 6px var(--nm-shadow-dark),
    -2px -2px 6px var(--nm-shadow-light);
  color: var(--nm-text-primary);
  font-size: var(--nm-font-sm);
  text-decoration: none;
  max-width: 100%;

  &:hover {
    color: var(--nm-accent-text);
  }
}

.attachment-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.attachment-meta {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}
</style>
