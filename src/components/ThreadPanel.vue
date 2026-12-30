<script setup lang="ts">
/**
 * 线程面板：一条消息下面的所有回复（`GET /api/messages/{id}/replies`）。
 *
 * 为什么是抽屉而不是气泡内联展开：一条线程可能几十条回复，内联会把消息流
 * 撑得毫无节奏；抽屉保留"主列表扫读、需要时下钻"的两层结构，也是飞书/ Slack
 * 里用户已经形成的肌肉记忆。
 *
 * 回复的写入与主输入条同一条协议（`send` + `reply_to`），但**不**复用
 * ComposerBar：主输入条带 @ 补全、附件、回复目标等一整套状态，塞进抽屉会
 * 让"回复这条线程"变成一个需要先切频道状态的复合动作。这里只做最小可用：
 * 纯文本、Enter 发送。
 */
import { computed, nextTick, ref, watch } from 'vue'
import {
  NeumorphismAvatar,
  NeumorphismButton,
  NeumorphismDrawer,
  NeumorphismEmpty,
  NeumorphismIcon,
  NeumorphismSpinner,
  NeumorphismTextarea,
  useToast,
} from '@echolab-auto/ui-frame'
import { errorMessage, listReplies } from '../api/http'
import type { Block, Message } from '../api/types'
import { realtime } from '../api/ws'
import { encryptBlocks } from '../stores/e2ee'
import { channelState, memberById } from '../stores/channels'
import {
  currentOutbox,
  stageLocal,
  deliveryOf,
  upsertMessage,
  markSendFailed,
  hasVisibleContent,
  messagesOf,
  newClientMsgId,
  replyCountOf,
  visibleBlocks,
} from '../stores/messages'
import { session } from '../stores/session'
import { formatClock, formatFullTime, initialsOf } from '../utils/format'
import BlockView from './BlockView.vue'

const props = defineProps<{
  modelValue: boolean
  /** 线程根消息 id；null = 没有选中线程 */
  rootMessageId: string | null
  /** 线程所属频道（发送回复时要用） */
  channelId: string
}>()

const emit = defineEmits<{ (e: 'update:modelValue', value: boolean): void }>()

const toast = useToast({ maxCount: 4 })

const open = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
})

const replies = ref<Message[]>([])
const displayedReplies = computed(() => [
  ...replies.value,
  ...messagesOf(props.channelId).filter(m => m.seq === 0 && m.reply_to === props.rootMessageId &&
    !replies.value.some(reply => reply.id === m.id)),
])
const loading = ref(false)
const draft = ref('')
const sending = ref(false)
const scrollerRef = ref<HTMLElement | null>(null)

const rootMessage = computed<Message | null>(() => {
  const id = props.rootMessageId
  if (id === null) return null
  const own = messagesOf(props.channelId).find(message => message.id === id)
  if (own !== undefined) return own
  // 根消息可能不在当前加载窗口里（例如从搜索跳过来的）：从回复上反推不到它，
  // 退化成只显示回复列表，不阻塞用户查看线程
  return null
})

let requestToken = 0

async function load(): Promise<void> {
  const rootId = props.rootMessageId
  if (rootId === null) {
    replies.value = []
    return
  }
  const token = ++requestToken
  loading.value = true
  try {
    const box = currentOutbox()
    const list = await listReplies(rootId)
    // 丢弃过期响应：快速切换线程时，先发的请求可能后返回
    if (token !== requestToken || box !== currentOutbox() || props.rootMessageId !== rootId) return
    replies.value = list
    for (const reply of list) {
      if (reply.channel_id === props.channelId && reply.reply_to === rootId && reply.seq > 0 &&
          messagesOf(props.channelId).some(m => m.seq === 0 && m.sender_id === reply.sender_id &&
            (m.id === reply.id || m.meta?.client_msg_id === reply.meta?.client_msg_id))) upsertMessage(reply)
    }
  } catch (cause) {
    if (token === requestToken) {
      replies.value = []
      toast.addToast({ message: errorMessage(cause), type: 'error' })
    }
  } finally {
    if (token === requestToken) loading.value = false
  }
}

function scrollToLatest(): void {
  void nextTick(() => {
    const element = scrollerRef.value
    if (element !== null) element.scrollTop = element.scrollHeight
  })
}

watch(
  () => [props.modelValue, props.rootMessageId] as const,
  ([isOpen]) => {
    if (!isOpen) return
    draft.value = ''
    void load().then(scrollToLatest)
  }
)

/**
 * 线程内新增回复时刷新列表。
 *
 * 依赖 store 里按根消息聚合的回复计数（`replyCountOf`）而不是全局 revision：
 * 全局 revision 在流式输出时每帧都变，会把抽屉打成一台"不停重拉"的机器。
 */
let reloadTimer: ReturnType<typeof setTimeout> | null = null
watch(
  () => (props.rootMessageId === null ? 0 : replyCountOf(props.rootMessageId)),
  () => {
    if (!props.modelValue) return
    if (reloadTimer !== null) clearTimeout(reloadTimer)
    // 等服务端把消息落库广播完再拉，避免刚发出的回复在列表里闪一下又消失
    reloadTimer = setTimeout(() => {
      reloadTimer = null
      void load().then(scrollToLatest)
    }, 400)
  }
)

function send(): void {
  const rootId = props.rootMessageId
  const me = session.me
  const text = draft.value.trim()
  if (rootId === null || me === null || text === '' || sending.value) return

  const channel = channelState.channels.find(c => c.id === props.channelId)
  const box = currentOutbox()
  if (!channel || !box || channel.workspace_id !== box.workspace) return
  sending.value = true
  void submit().catch(cause => toast.addToast({ message: errorMessage(cause), type: 'error' }))
    .finally(() => { sending.value = false })

  async function submit() {
    if (!channel || !me || !box) return
    const clientMsgId = newClientMsgId()
    const plain: Block[] = [{ type: 'text', text }]
    const blocks = channel.encrypted ? await encryptBlocks(channel, me.id, plain) : plain
    const ready = await stageLocal({
      channelId: channel.id, senderId: me.id, text: '', blocks, clientMsgId, replyTo: rootId,
    }, channel.encrypted, box)
    if (!ready || box !== currentOutbox()) return
    const sent = realtime.send({
      type: 'send', channel_id: channel.id, blocks,
      text: channel.encrypted ? undefined : text,
      reply_to: rootId, client_msg_id: clientMsgId,
    })
    if (!sent) {
      markSendFailed(clientMsgId, channel.id, me.id)
      toast.addToast({ message: '实时连接未建立，回复没有发出去', type: 'error' })
      return
    }
    if (props.rootMessageId === rootId && draft.value.trim() === text) draft.value = ''
    scrollToLatest()
  }
}

function senderNameOf(message: Message): string {
  return memberById(message.sender_id)?.display_name ?? message.sender_id
}
</script>

<template>
  <NeumorphismDrawer v-model="open" title="线程" position="right" :width="440">
    <div class="thread">
      <!-- 根消息：给整个线程一个"我们在讨论什么"的锚点 -->
      <section v-if="rootMessage" class="thread__root">
        <header class="thread__root-head">
          <NeumorphismAvatar
            :initials="initialsOf(senderNameOf(rootMessage))"
            :size="20"
            shape="circle"
          />
          <span class="thread__sender">{{ senderNameOf(rootMessage) }}</span>
          <time class="thread__time" :title="formatFullTime(rootMessage.created_at)">
            {{ formatClock(rootMessage.created_at) }}
          </time>
        </header>
        <div class="thread__root-body">
          <BlockView
            v-for="(block, index) in visibleBlocks(rootMessage.blocks)"
            :key="`root-${index}`"
            :block="block"
          />
        </div>
      </section>

      <div ref="scrollerRef" class="thread__list">
        <div v-if="loading" class="thread__loading">
          <NeumorphismSpinner :size="18" label="正在加载线程" />
          <span>正在加载回复…</span>
        </div>

        <NeumorphismEmpty
          v-else-if="displayedReplies.length === 0"
          description="还没有回复。在下面写第一条。"
          :size="64"
        />

        <article v-for="reply in displayedReplies" :key="reply.id" class="reply">
          <header class="reply__head">
            <NeumorphismAvatar
              :initials="initialsOf(senderNameOf(reply))"
              :size="18"
              shape="circle"
            />
            <span class="reply__sender">{{ senderNameOf(reply) }}</span>
            <time class="reply__time" :title="formatFullTime(reply.created_at)">
              {{ formatClock(reply.created_at) }}
            </time>
            <span v-if="deliveryOf(reply) === 'review'">待核对 · 不会自动重发</span>
            <span v-else-if="deliveryOf(reply) === 'failed'">发送失败</span>
            <span v-else-if="deliveryOf(reply) === 'sending'">发送中…</span>
            <span v-if="reply.edited_at" class="reply__edited">（已编辑）</span>
          </header>
          <div v-if="reply.state === 'deleted'" class="reply__deleted">此消息已撤回</div>
          <div v-else class="reply__body">
            <BlockView
              v-for="(block, index) in visibleBlocks(reply.blocks)"
              :key="`${reply.id}-${index}`"
              :block="block"
            />
            <span v-if="!hasVisibleContent(reply.blocks)" class="reply__empty">（无文字内容）</span>
          </div>
        </article>
      </div>

      <!-- Enter 发送挂在包裹层而不是 Textarea 上：原生 keydown 会从内层
           textarea 冒泡到这里，不依赖组件是否把该事件再 emit 一遍 -->
      <footer class="thread__composer" @keydown.enter.exact.prevent="send">
        <NeumorphismTextarea
          v-model="draft"
          :rows="2"
          :auto-resize="true"
          placeholder="回复这条线程…（Enter 发送，Shift+Enter 换行）"
        />
        <NeumorphismButton
          variant="primary"
          shape="circle"
          :size="36"
          :disabled="draft.trim() === ''"
          title="发送回复"
          aria-label="发送回复"
          @click="send"
        >
          <NeumorphismIcon name="arrow-up" size="sm" />
        </NeumorphismButton>
      </footer>
    </div>
  </NeumorphismDrawer>
</template>

<style scoped lang="scss">
.thread {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  gap: var(--et-gap-block);
}

.thread__root {
  flex: none;
  padding: var(--et-pad-row);
  border-radius: var(--nm-border-radius-md);
  background-color: var(--nm-chat-agent-bg);
  box-shadow:
    inset 1px 1px 4px var(--nm-shadow-dark),
    inset -1px -1px 3px var(--nm-shadow-light);
}

.thread__root-head {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  margin-bottom: var(--et-gap-stack);
}

.thread__root-body {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-stack);
  font-size: var(--nm-font-sm);
  max-height: 200px;
  overflow-y: auto;
  scrollbar-width: thin;
}

.thread__sender {
  font-size: var(--nm-font-xs);
  font-weight: 600;
  color: var(--nm-text-secondary);
}

.thread__time {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-disabled);
  font-variant-numeric: tabular-nums;
}

.thread__list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-block);
  padding: var(--et-pad-gutter);
  border-radius: var(--nm-border-radius-md);
  background-color: var(--nm-chat-tray-bg);
  box-shadow:
    inset 2px 2px 6px var(--nm-shadow-dark),
    inset -1px -1px 4px var(--nm-shadow-light);
  scrollbar-width: thin;
}

.thread__loading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--et-gap-inline);
  padding: var(--et-pad-panel);
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}

.reply {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
  padding: var(--et-pad-row);
  border-radius: var(--nm-border-radius-sm);
  background-color: var(--nm-chat-agent-bg);
}

.reply__head {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
}

.reply__sender {
  font-size: var(--nm-font-xs);
  font-weight: 600;
  color: var(--nm-text-secondary);
}

.reply__time,
.reply__edited {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-disabled);
}

.reply__empty {
  font-size: var(--nm-font-sm);
  color: var(--nm-text-placeholder);
}

.reply__body {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-stack);
  font-size: var(--nm-font-sm);
  min-width: 0;
}

.reply__deleted {
  font-size: var(--nm-font-xs);
  font-style: italic;
  color: var(--nm-text-disabled);
}

.thread__composer {
  flex: none;
  display: flex;
  align-items: flex-end;
  gap: var(--et-gap-inline);
}
</style>
