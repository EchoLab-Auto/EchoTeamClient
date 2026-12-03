<script setup lang="ts">
/**
 * 一条消息 = 宿主自组的气泡壳 + 若干 BlockView。
 *
 * 气泡壳为什么写在宿主而不是用库组件：ui-frame 在 2026-10 解散了 ChatBubble，
 * 明确要求"气泡样式由宿主 CSS 承担"（见 examples/pages/ChatPage.vue 的注释）。
 * 这里照搬它的配方：role → 对齐/底色/非对称圆角三类，不在库上再包一层私有壳。
 *
 * 三种形态：
 * - 自己发的 → 右对齐、主色气泡；
 * - 别人/Agent → 左对齐、凸起气泡（Agent 额外带状态点与 Agent 标签）；
 * - 纯 notice 消息 → 居中细线行，不套气泡（系统事件的视觉权重必须更低）。
 */
import { computed } from 'vue'
import { NeumorphismAvatar, NeumorphismStatusDot, NeumorphismTag } from '@echolab-auto/ui-frame'
import { ChatCopyButton } from '@echolab-auto/ui-frame/chat'
import type { Message } from '../api/types'
import { memberById } from '../stores/channels'
import { deliveryOf, isNoticeOnly, messagePlainText } from '../stores/messages'
import { formatClock, formatFullTime, initialsOf } from '../utils/format'
import BlockView from './BlockView.vue'

const props = defineProps<{ message: Message; meId: string }>()

const sender = computed(() => memberById(props.message.sender_id))
const isMine = computed(() => props.message.sender_id === props.meId)
const isAgent = computed(() => sender.value?.kind === 'agent')
const systemOnly = computed(() => isNoticeOnly(props.message.blocks))
const delivery = computed(() => deliveryOf(props.message))

const presenceStatus = computed<'online' | 'offline' | 'busy' | 'connecting'>(() => {
  switch (sender.value?.presence) {
    case 'online':
      return 'online'
    case 'busy':
      return 'busy'
    case 'away':
      return 'busy'
    default:
      return 'offline'
  }
})

/** 非 final 状态用一个小标签表达，避免"为什么它不动了"的疑问。 */
const stateLabel = computed<string>(() => {
  switch (props.message.state) {
    case 'streaming':
      return '生成中'
    case 'cancelled':
      return '已取消'
    case 'failed':
      return '生成失败'
    default:
      return ''
  }
})
</script>

<template>
  <!-- 纯系统提示：居中的弱化行 -->
  <div v-if="systemOnly" class="system-row">
    <BlockView v-for="(block, index) in message.blocks" :key="`${message.id}-${index}`" :block="block" />
  </div>

  <div v-else class="chat-row" :class="isMine ? 'chat-row--user' : 'chat-row--agent'">
    <div class="chat-row__head">
      <NeumorphismAvatar
        v-if="sender"
        :initials="initialsOf(sender.display_name)"
        :size="22"
        shape="circle"
        class="chat-row__avatar"
      />
      <span class="chat-row__sender">{{ sender?.display_name ?? message.sender_id }}</span>
      <NeumorphismStatusDot
        v-if="isAgent"
        :status="presenceStatus"
        :size="7"
        :pulse="presenceStatus === 'online'"
      />
      <NeumorphismTag v-if="isAgent" variant="primary" :size="10" rounded>Agent</NeumorphismTag>
      <span v-if="stateLabel" class="chat-row__state">{{ stateLabel }}</span>
      <span class="chat-row__spacer" />
      <time class="chat-row__time" :title="formatFullTime(message.created_at)">
        {{ formatClock(message.created_at) }}
      </time>
      <ChatCopyButton :text="messagePlainText(message)" />
    </div>

    <div class="chat-row__body">
      <BlockView
        v-for="(block, index) in message.blocks"
        :key="`${message.id}-${index}`"
        :block="block"
      />
      <!-- 流式末尾的呼吸点：告诉用户"还有内容在路上" -->
      <span v-if="message.state === 'streaming'" class="streaming-dot" aria-hidden="true" />
      <span v-if="delivery === 'sending'" class="delivery">发送中…</span>
      <span v-else-if="delivery === 'failed'" class="delivery delivery--failed">发送失败</span>
    </div>
  </div>
</template>

<style scoped lang="scss">
// ── 宿主气泡配方（对照 ui-frame examples/pages/ChatPage.vue）──────────────
.chat-row {
  max-width: min(78%, 720px);
  padding: var(--nm-spacing-sm) var(--nm-spacing-14);
  border-radius: var(--nm-border-radius-md);
  display: flex;
  flex-direction: column;
  gap: 2px;

  &--user {
    align-self: flex-end;
    background-color: var(--nm-chat-user-bg);
    box-shadow:
      3px 3px 10px var(--nm-shadow-dark),
      -2px -2px 8px var(--nm-shadow-light);
    border-radius: var(--nm-border-radius-md) var(--nm-border-radius-md) var(--nm-border-radius-xs)
      var(--nm-border-radius-md);
  }

  &--agent {
    align-self: flex-start;
    background-color: var(--nm-chat-agent-bg);
    box-shadow:
      3px 3px 10px var(--nm-shadow-dark),
      -2px -2px 8px var(--nm-shadow-light);
    border-radius: var(--nm-border-radius-md) var(--nm-border-radius-md) var(--nm-border-radius-md)
      var(--nm-border-radius-xs);
  }
}

.system-row {
  align-self: center;
  max-width: 92%;
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: var(--nm-font-sm);
  color: var(--nm-chat-system-color);

  &::before,
  &::after {
    content: '';
    height: 1px;
    width: 40px;
    align-self: center;
    background: var(--nm-shadow-dark);
  }
}

.chat-row__head {
  display: flex;
  align-items: center;
  gap: var(--nm-spacing-xs);
  min-height: 22px;
  margin-bottom: 2px;
}

.chat-row__avatar {
  flex: none;
}

.chat-row__sender {
  font-size: var(--nm-font-xs);
  font-weight: 600;
  color: var(--nm-text-secondary);
  letter-spacing: 0.02em;
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.chat-row__state {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-disabled);
  padding: 0 4px;
  border-radius: var(--nm-border-radius-full);
  background-color: color-mix(in srgb, var(--nm-shadow-ambient-md) 80%, transparent);
}

.chat-row__spacer {
  flex: 1;
  min-width: var(--nm-spacing-sm);
}

.chat-row__time {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-disabled);
  font-variant-numeric: tabular-nums;
}

.chat-row__body {
  display: flex;
  flex-direction: column;
  gap: var(--nm-spacing-xs);
  color: var(--nm-text-primary);
  font-size: var(--nm-font-md);
  min-width: 0;
}

// 流式呼吸点
.streaming-dot {
  width: 7px;
  height: 7px;
  margin-top: 2px;
  border-radius: 50%;
  background-color: var(--nm-accent-text);
  animation: streaming-breath 1.1s ease-in-out infinite;
}

@keyframes streaming-breath {
  0%,
  100% {
    opacity: 0.25;
    transform: scale(0.8);
  }
  50% {
    opacity: 1;
    transform: scale(1);
  }
}

@media (prefers-reduced-motion: reduce) {
  .streaming-dot {
    animation: none;
    opacity: 0.8;
  }
}

.delivery {
  align-self: flex-end;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-disabled);

  &--failed {
    color: var(--nm-color-error);
  }
}

// 复制按钮平时隐藏、悬停浮现；触屏常显
.chat-row .nm-chat-copy {
  opacity: 0;
  transition: opacity var(--nm-transition-fast);

  @media (hover: hover) {
    .chat-row:hover & {
      opacity: 1;
    }
  }

  @media (hover: none) {
    opacity: 1;
  }
}
</style>
