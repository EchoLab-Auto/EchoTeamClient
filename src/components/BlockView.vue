<script setup lang="ts">
/**
 * 单个 Block 的渲染器。
 *
 * EchoTeam 是「像 QQ 一样的输入 / 输出口」：只渲染用户看得到的内容——
 * 正文、系统提示、附件、密文块。思考过程（reasoning）与工具调用（tool）
 * 是 Agent 的内部过程，由 messages.ts 的 `visibleBlocks` 在进渲染前过滤掉，
 * 这里不再提供折叠视图（数据仍保留在消息里，协议不变）。
 */
import { watchEffect } from 'vue'
import { NeumorphismIcon } from '@echolab-auto/ui-frame'
import type { Block } from '../api/types'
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
</script>

<template>
  <!-- 正文：保留换行；超长内容在块内滚动，避免一条长回复把整个消息流撑爆 -->
  <div v-if="block.type === 'text'" class="block block--text">{{ block.text }}</div>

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
  // 扁平：淡底色 + 一根发丝边，不抢气泡正文
  background-color: color-mix(in srgb, var(--nm-text-primary) 6%, transparent);
  border: 1px solid var(--nm-border-color);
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
