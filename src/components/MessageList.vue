<script setup lang="ts">
/**
 * 消息流：滚动井 + 消息行 + 吸底滚动 + 输入中提示。
 *
 * 吸底行为直接复用 ui-frame 的 headless `useChatScroll`：
 * 用户向上翻阅历史时不打断，回到底部时新内容才跟随。
 * `watchSource` 用 messages store 的 revision（每次 delta/增删 +1），
 * 而不是深监听整个消息数组——流式输出时每帧都会变，深监听会带来不必要的开销。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { NeumorphismButton, NeumorphismEmpty } from '@echolab-auto/ui-frame'
import { useChatScroll } from '@echolab-auto/ui-frame/composables/useChatScroll'
import type { Member } from '../api/types'
import {
  closeMessageActions,
  hasVisibleContent,
  isNoticeOnly,
  messageState,
  messageUi,
  messagesOf,
} from '../stores/messages'
import { typingMembers } from '../stores/channels'
import { session } from '../stores/session'
import { isFromOutsideClickIgnoredZone } from '../utils/outsideClick'
import MessageRow from './MessageRow.vue'

const props = defineProps<{ channelId: string }>()

const listRef = ref<HTMLElement | null>(null)
const messages = computed(() => messagesOf(props.channelId))

const { showJumpButton, handleScroll, scrollToBottom } = useChatScroll({
  container: listRef,
  watchSource: () => messageState.revision,
})

const meId = computed(() => session.me?.id ?? '')

/**
 * 进列表的消息：只含被过滤掉的内部过程块（思考过程 / 工具调用）的消息不展示——
 * EchoTeam 是「像 QQ 一样的输入 / 输出口」。流式中的消息始终保留（即使正文还没到，
 * 也要显示"生成中"的呼吸点）；已撤回与系统提示照常展示。
 */
const listMessages = computed(() =>
  messages.value.filter(message => {
    if (message.state === 'deleted' || message.state === 'streaming') return true
    if (isNoticeOnly(message.blocks)) return true
    return hasVisibleContent(message.blocks)
  }),
)

/**
 * 同一发送者在 5 分钟内的连续消息合并成一组：
 * 只有这一组的第一条显示头像 / 名字 / 时间，后面的只留气泡本身。
 * 别人发的、系统 notice、已撤回的不参与合并（它们在视觉上是独立事件）。
 */
const GROUP_WINDOW_MS = 5 * 60 * 1000

function compactAt(index: number): boolean {
  if (index === 0) return false
  const current = listMessages.value[index]
  const previous = listMessages.value[index - 1]
  if (current === undefined || previous === undefined) return false
  if (current.sender_id !== previous.sender_id) return false
  if (current.state === 'deleted' || previous.state === 'deleted') return false
  if (isNoticeOnly(current.blocks) || isNoticeOnly(previous.blocks)) return false
  const gap = current.created_at - previous.created_at
  return gap >= 0 && gap < GROUP_WINDOW_MS
}

/**
 * typing 提示没有服务端"停止输入"事件，只能按时间窗口过期。
 * 用一个 1.5s 的心跳驱动重算：比给每个 typing 帧挂 setTimeout 更容易清理。
 */
const now = ref(Date.now())
let ticker: ReturnType<typeof setInterval> | null = null

onMounted(() => {
  ticker = setInterval(() => {
    now.value = Date.now()
  }, 1500)
})

/*
 * 点消息以外的地方收起操作条。
 *
 * 监听挂在**列表**上而不是每条 MessageRow 上：几十条消息各注册一个 document
 * 监听既浪费，也会让"该谁关"变得难以推理。列表只有一个，正适合做这件事。
 *
 * 用捕获阶段（`true`）：消息行自己的 click 会先 toggle，如果这里用冒泡就会
 * 在 toggle 之后立刻把它关掉。捕获阶段先跑，判断"点在哪个 row 里"，只关
 * 不是那个 row 的展开态。
 */
function onDocumentClick(event: MouseEvent): void {
  if (messageUi.actionsOpenId === null) return
  const target = event.target
  if (!(target instanceof Element)) return
  const row = target.closest('.chat-row')
  // 点在行内（含操作条）→ 交给行自己的 toggleActions 处理
  if (row !== null) return
  // 外点豁免区（截图悬浮球等浮层工具）里的点击不算「点了外面」
  if (isFromOutsideClickIgnoredZone(event)) return
  closeMessageActions()
}

onMounted(() => {
  document.addEventListener('click', onDocumentClick, true)
})

onBeforeUnmount(() => {
  if (ticker !== null) clearInterval(ticker)
  document.removeEventListener('click', onDocumentClick, true)
})

const typing = computed<Member[]>(() => {
  const me = meId.value
  return typingMembers(props.channelId, now.value).filter(member => member.id !== me)
})

const typingLabel = computed<string>(() => {
  const names = typing.value.map(member => member.display_name)
  if (names.length === 0) return ''
  if (names.length <= 2) return `${names.join('、')} 正在输入…`
  return `${names.slice(0, 2).join('、')} 等 ${names.length} 人正在输入…`
})

// 切换频道 / 首次进入：直接落到底部（unmount 后的图片等异步内容不追，可接受）
watch(
  () => props.channelId,
  async () => {
    await nextTick()
    scrollToBottom('auto')
  }
)

onMounted(async () => {
  await nextTick()
  scrollToBottom('auto')
})
</script>

<template>
  <div class="message-list">
    <div
      ref="listRef"
      class="message-list__scroll"
      role="log"
      aria-live="polite"
      aria-label="消息流"
      @scroll="handleScroll"
    >
      <NeumorphismEmpty
        v-if="listMessages.length === 0"
        class="message-list__empty"
        description="还没有消息。发一条，或者 @ 一下 Agent。"
        :size="80"
      />

      <MessageRow
        v-for="(message, index) in listMessages"
        :key="message.id"
        :message="message"
        :me-id="meId"
        :compact="compactAt(index)"
      />

      <div v-if="typingLabel" class="typing">
        <span class="typing__dots" aria-hidden="true">
          <i /><i /><i />
        </span>
        {{ typingLabel }}
      </div>
    </div>

    <NeumorphismButton
      v-if="showJumpButton"
      class="message-list__jump"
      shape="pill"
      :size="30"
      aria-label="回到底部"
      title="回到底部"
      @click="scrollToBottom()"
    >
      ↓
    </NeumorphismButton>
  </div>
</template>

<style scoped lang="scss">
.message-list {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.message-list__scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-block);
  // 四边同值：原来这里是 16/12/24（上 16、下 24、左右 12，三个值），
  // 看不出理由，只是历史上三次不同理由各自加了一层。现在与卡片内边距同量纲。
  padding: var(--et-pad-panel);
  /*
   * 宽屏：左右内边距随宽度增大，把内容列夹在 --et-content-max 并居中。
   * 用 max() 而不是媒体查询：窄屏时 (100% - max)/2 是负数，max 取回 12 ——
   * 两种情况一条规则，不需要记断点。
   */
  padding-left: max(var(--et-pad-panel), calc((100% - var(--et-content-max)) / 2));
  padding-right: max(var(--et-pad-panel), calc((100% - var(--et-content-max)) / 2));
  /*
   * 底色与凹陷内阴影不在这里：它们画在主栏 .shell__main 上（见 AppShell）。
   * 这块滚动区只是那口井里的内容——井底要一直铺到窗口底边、铺到输入框
   * 后面，背景才与输入区相连（从前井到输入卡片上沿就断了）。
   */
  scrollbar-width: thin;
  scrollbar-color: var(--nm-neutral-300) transparent;
  overscroll-behavior: contain;
}

.message-list__empty {
  margin: auto;
}

.message-list__jump {
  position: absolute;
  right: var(--et-gap-block);
  bottom: var(--et-gap-block);
}

.typing {
  align-self: flex-start;
  display: inline-flex;
  align-items: center;
  gap: var(--et-gap-tight);
  padding: var(--et-gap-tight) var(--et-gap-inline);
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}

.typing__dots {
  display: inline-flex;
  gap: var(--et-gap-tight);

  i {
    width: 4px;
    height: 4px;
    border-radius: 50%;
    background-color: var(--nm-text-placeholder);
    animation: typing-bounce 1.2s infinite ease-in-out;

    &:nth-child(2) {
      animation-delay: 0.15s;
    }

    &:nth-child(3) {
      animation-delay: 0.3s;
    }
  }
}

@keyframes typing-bounce {
  0%,
  60%,
  100% {
    transform: translateY(0);
    opacity: 0.4;
  }
  30% {
    transform: translateY(-2px);
    opacity: 1;
  }
}

@media (prefers-reduced-motion: reduce) {
  .typing__dots i {
    animation: none;
  }
}
</style>
