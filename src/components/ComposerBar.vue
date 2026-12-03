<script setup lang="ts">
/**
 * 输入区：ChatComposer（ui-frame 原子）+ @ 补全 + 乐观发送。
 *
 * Enter 发送 / Shift+Enter 换行 / IME 安全由 ChatComposer 内的 useChatInput 处理，
 * 这里不重复实现键盘协议。唯一需要"抢键"的场景是补全列表打开时：
 * 用 window 捕获阶段拦截 Arrow/Enter/Tab/Esc，否则 Enter 会先被
 * ChatComposer 当成"发送"。捕获阶段的 listener 比组件内部的冒泡 listener 更早执行，
 * 所以 stopPropagation 能可靠地阻止发送。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ChatComposer } from '@echolab-auto/ui-frame/chat'
import type { Channel, Member } from '../api/types'
import { realtime } from '../api/ws'
import { currentChannel, membersOfChannel, channelState } from '../stores/channels'
import { addLocalMessage, lastStreamingMessage, markSendFailed } from '../stores/messages'
import { session } from '../stores/session'
import MentionSuggest from './MentionSuggest.vue'

const props = defineProps<{ connected: boolean }>()

const emit = defineEmits<{
  /** 交给 AppShell 统一用顶部横幅展示（保持错误展示只有一个出口） */
  (e: 'error', message: string): void
}>()

const input = ref('')
const rootRef = ref<HTMLElement | null>(null)
const activeIndex = ref(0)
/** Esc 只关闭当前这次补全，不删除已输入的 `@`；再次输入会重新打开 */
const dismissed = ref(false)

/**
 * 取"光标前的 @ 查询词"。
 * 只要最后一个 `@` 之后没有空白，就认为是正在补全；一旦出现空白（说明
 * 要么已经选了人，要么是普通正文），列表自动收起。
 */
const mentionQuery = computed<string | null>(() => {
  const text = input.value
  const at = text.lastIndexOf('@')
  if (at < 0) return null
  const tail = text.slice(at + 1)
  if (tail.length > 24) return null
  if (/\s/.test(tail)) return null
  return tail
})

const mentionCandidates = computed<Member[]>(() => {
  const query = mentionQuery.value
  if (query === null) return []
  const lowered = query.toLowerCase()
  const channel: Channel | null = currentChannel.value
  const pool = channel === null ? channelState.members : membersOfChannel(channel)
  return pool
    .filter(
      member =>
        member.username.toLowerCase().includes(lowered) ||
        member.display_name.toLowerCase().includes(lowered)
    )
    .slice(0, 8)
})

const mentionVisible = computed(() => !dismissed.value && mentionCandidates.value.length > 0)

watch(mentionQuery, () => {
  activeIndex.value = 0
  dismissed.value = false
})

function focusComposer(): void {
  const textarea = rootRef.value?.querySelector('textarea')
  if (textarea instanceof HTMLTextAreaElement) textarea.focus()
}

function pickMember(member: Member): void {
  const at = input.value.lastIndexOf('@')
  if (at < 0) return
  // 用 username 而不是 display_name：服务端按 @username 解析唤醒，
  // 显示名里可能有空格，插入后协议无法识别。
  input.value = `${input.value.slice(0, at)}@${member.username} `
  dismissed.value = true
  focusComposer()
}

function onKeydownCapture(event: KeyboardEvent): void {
  if (!mentionVisible.value) return
  // 中文输入法组合中的 Enter 是"上屏"，不能用来选人/发送
  if (event.isComposing) return

  switch (event.key) {
    case 'ArrowDown':
      event.preventDefault()
      event.stopPropagation()
      activeIndex.value = (activeIndex.value + 1) % mentionCandidates.value.length
      break
    case 'ArrowUp':
      event.preventDefault()
      event.stopPropagation()
      activeIndex.value =
        (activeIndex.value - 1 + mentionCandidates.value.length) % mentionCandidates.value.length
      break
    case 'Enter':
    case 'Tab': {
      const member = mentionCandidates.value[activeIndex.value]
      if (member !== undefined) {
        event.preventDefault()
        event.stopPropagation()
        pickMember(member)
      }
      break
    }
    case 'Escape':
      event.preventDefault()
      event.stopPropagation()
      dismissed.value = true
      break
    default:
      break
  }
}

onMounted(() => {
  // 捕获阶段：早于 ChatComposer 内部的 keydown 冒泡处理
  window.addEventListener('keydown', onKeydownCapture, true)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydownCapture, true)
})

let lastTypingAt = 0

// 输入中提示：客户端节流到 3s 一次（协议 §2 的约定），避免每敲一个字都发帧
watch(input, value => {
  if (value === '') return
  const channel = currentChannel.value
  if (channel === null) return
  const now = Date.now()
  if (now - lastTypingAt < 3000) return
  lastTypingAt = now
  realtime.send({ type: 'typing', channel_id: channel.id })
})

function nextClientMsgId(): string {
  return `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function handleSend(text: string): void {
  const channel = currentChannel.value
  const me = session.me
  if (channel === null) {
    emit('error', '请先选择一个频道')
    return
  }
  if (me === null) {
    emit('error', '登录状态已失效，请重新登录')
    return
  }

  const clientMsgId = nextClientMsgId()
  // 乐观插入：本地先上屏，收到的 message_created/ack 会把它换成服务端消息
  addLocalMessage({ channelId: channel.id, senderId: me.id, text, clientMsgId })

  const sent = realtime.send({
    type: 'send',
    channel_id: channel.id,
    text,
    client_msg_id: clientMsgId,
  })
  if (!sent) {
    markSendFailed(clientMsgId)
    emit('error', '实时连接未建立，这条消息没有发出去')
  }

  input.value = ''
  dismissed.value = true
}

/** 停止：只取消当前频道最后一条还在流式生成的消息。 */
function handleCancel(): void {
  const channel = currentChannel.value
  if (channel === null) return
  const target = lastStreamingMessage(channel.id)
  if (target === undefined) {
    emit('error', '当前没有正在生成的消息可以取消')
    return
  }
  if (!realtime.send({ type: 'cancel', message_id: target.id })) {
    emit('error', '实时连接未建立，无法取消')
  }
}

const placeholder = computed(() =>
  props.connected ? '输入消息，Enter 发送，Shift+Enter 换行；@ 可提及成员' : '正在连接实时通道…'
)
</script>

<template>
  <div ref="rootRef" class="composer-bar">
    <MentionSuggest
      v-if="mentionVisible"
      class="composer-bar__mention"
      :members="mentionCandidates"
      :active-index="activeIndex"
      @pick="pickMember"
    />

    <ChatComposer
      v-model="input"
      :disabled="!connected"
      :placeholder="placeholder"
      cancelable
      :rows="3"
      @send="handleSend"
      @cancel="handleCancel"
    />
  </div>
</template>

<style scoped lang="scss">
.composer-bar {
  position: relative;
  padding: var(--nm-spacing-sm) var(--nm-spacing-md) var(--nm-spacing-md);
  border-top: 1px solid var(--nm-shadow-dark);
  box-shadow: 0 -1px 0 var(--nm-shadow-light);
}

.composer-bar__mention {
  position: absolute;
  left: var(--nm-spacing-md);
  right: var(--nm-spacing-md);
  bottom: calc(100% - var(--nm-spacing-xs));
  z-index: var(--nm-z-dropdown);
}
</style>
