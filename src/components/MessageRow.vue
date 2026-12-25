<script setup lang="ts">
/**
 * 一条消息 = 宿主自组的气泡壳 + 若干 BlockView。
 *
 * 气泡壳为什么写在宿主而不是用库组件：ui-frame 在 2026-10 解散了 ChatBubble，
 * 明确要求"气泡样式由宿主 CSS 承担"（见 examples/pages/ChatPage.vue 的注释）。
 * 这里照搬它的配方：role → 对齐/底色/非对称圆角三类，不在库上再包一层私有壳。
 *
 * 形态：
 * - 自己的消息 → 右对齐：头像在气泡右侧、淡主色偏 + 细主色描边的轻浮雕气泡；
 * - 别人/Agent → 左对齐：头像在气泡左侧，名字行在气泡上方（Agent 带状态点与
 *   弱化角标），气泡是同色系轻浮雕；
 * - 同一人 5 分钟内的连续消息 → `compact`，不重复头像/名字/时间（头像只占位）；
 * - 纯 notice 消息 → 居中细线行，不套气泡（系统事件的视觉权重必须更低）；
 * - 已撤回 → 居中灰字"此消息已撤回"（正文已被服务端清空，套气泡只会是个空壳）。
 *
 * 气泡内部尽量扁平：正文、附件里都不再叠新拟物内阴影/凸起阴影；气泡里也不再
 * 限高滚动（正文块整段展开，滚动只发生在整个消息流这一层）。
 * 思考过程、工具调用等 Agent 内部过程块不进气泡（见 visibleBlocks）。
 *
 * 操作条（回复 / 编辑 / 撤回 / 线程）为什么直接操作 store 而不是 emit：
 * MessageRow 由 MessageList 遍历渲染，中间层不转发 emit；对话框与输入条挂在
 * AppShell 上，两边只能通过 `messageUi`（stores/messages.ts）对接。
 */
import { computed, ref } from 'vue'
import {
  NeumorphismAvatar,
  NeumorphismButton,
  NeumorphismIcon,
  NeumorphismModal,
  NeumorphismStatusDot,
  useToast,
} from '@echolab-auto/ui-frame'
import { ChatCopyButton } from '@echolab-auto/ui-frame/chat'
import { errorMessage, recallMessage } from '../api/http'
import type { Message } from '../api/types'
import { memberById } from '../stores/channels'
import {
  deliveryOf,
  isNoticeOnly,
  messagePlainText,
  visibleBlocks,
  openEditor,
  openThread,
  messageUi,
  replyCountOf,
  setReplyTo,
  upsertMessage,
} from '../stores/messages'
import { session } from '../stores/session'
import { formatClock, formatFullTime, initialsOf } from '../utils/format'
import BlockView from './BlockView.vue'

const props = withDefaults(
  defineProps<{ message: Message; meId: string; /** 同一人 5 分钟内的连续消息：不再重复头像/名字/时间 */ compact?: boolean }>(),
  { compact: false },
)

/**
 * 操作条是否展开。状态在 `messageUi`（store），不是本组件的 ref。
 *
 * 为什么必须共享：触屏上没有 hover，操作条要靠"点一下消息"展开。如果把
 * `actionsOpenId` 写成 `<script setup>` 顶层的 ref，那是**每个实例一份**的
 * 局部状态——点开 A 再点 B，A 的操作条不会收起，屏幕上会同时挂着两条。
 *
 * 背景：原实现在 `hover: none` 下让操作条常显，代价是 5 个触屏按钮
 * （ui-frame 强制 ≥44×44）把消息头从 22px 撑到 44px——每条消息顶部凭空多一
 * 行空白，短消息气泡被撑到 311px（手机满宽）。改成折叠（grid 0fr）+ 点按
 * 展开后，头部回到 22px、气泡收缩到内容宽。
 */
const actionsOpen = computed(() => messageUi.actionsOpenId === props.message.id)

function toggleActions(event: MouseEvent): void {
  /*
   * 鼠标设备不参与点击展开：桌面已经有 hover，再让点击"钉住"操作条只会让人
   * 困惑（选一段文字就弹出按钮条，而且不会自己消失）。行为只在触屏上生效。
   */
  if (window.matchMedia('(hover: hover)').matches) return

  // 点操作条自身（按钮）不该触发"切换"：否则点完按钮操作条立刻收起，看不到结果反馈
  const target = event.target
  if (target instanceof Element && target.closest('.chat-row__actions') !== null) return
  messageUi.actionsOpenId = actionsOpen.value ? null : props.message.id
}

const toast = useToast({ maxCount: 4 })

const sender = computed(() => memberById(props.message.sender_id))
const isMine = computed(() => props.message.sender_id === props.meId)
const isAgent = computed(() => sender.value?.kind === 'agent')
const systemOnly = computed(() => isNoticeOnly(props.message.blocks))
const delivery = computed(() => deliveryOf(props.message))
const isDeleted = computed(() => props.message.state === 'deleted')

/** 管理员可撤回他人消息（服务端允许，用于治理；见 http_channels.rs 的 recall_message）。 */
const canModerate = computed(() => {
  const role = session.me?.role
  return role === 'owner' || role === 'admin'
})

const canEdit = computed(() => isMine.value && props.message.state === 'final')
const canRecall = computed(() => !isDeleted.value && (isMine.value || canModerate.value))

/**
 * 线程入口的根消息：
 * - 自己就是回复（有 reply_to）→ 打开它所属的线程；
 * - 自己是根且有已知回复 → 打开以自己为根的线程。
 * 两种情况都给出入口，否则"我回复的那条"与"别人回复我的"里总有一边找不到线程。
 */
const threadRootId = computed<string | null>(() => {
  const parent = props.message.reply_to
  if (parent !== null && parent !== undefined && parent !== '') return parent
  if (replyCountOf(props.message.id) > 0) return props.message.id
  return null
})

const threadCount = computed(() => (threadRootId.value === null ? 0 : replyCountOf(threadRootId.value)))

const threadLabel = computed(() =>
  threadCount.value > 0 ? `查看线程 (${threadCount.value})` : '查看线程'
)

/**
 * 底部元信息行是否出现：
 * - 有线程入口 → 一定出现（线程入口在左、时间在右）；
 * - 有生成状态 / 已编辑 → 出现（合并行也要露出它们）；
 * - 自己的消息（非合并行）→ 出现，放时间；
 * - 其余合并行不出现，避免每条都多一行。
 */
const showMeta = computed(() => {
  if (threadRootId.value !== null) return true
  if (stateLabel.value !== '') return true
  if (props.message.edited_at) return true
  return isMine.value && !props.compact
})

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

// ─────────────────────────── 操作 ───────────────────────────

function handleReply(): void {
  setReplyTo({
    messageId: props.message.id,
    senderName: sender.value?.display_name ?? props.message.sender_id,
    preview: messagePlainText(props.message).replace(/\s+/g, ' ').slice(0, 80),
  })
}

function handleEdit(): void {
  openEditor(props.message.id)
}

function handleThread(): void {
  const rootId = threadRootId.value
  if (rootId !== null) openThread(rootId)
}

const confirmingRecall = ref(false)
const recalling = ref(false)

async function submitRecall(): Promise<void> {
  if (recalling.value) return
  recalling.value = true
  try {
    const updated = await recallMessage(props.message.id)
    // 服务端也会广播 message_updated / message_state_changed；这里先落一份，
    // 让点击后立刻变灰，不用等往返（重复应用是幂等的）
    upsertMessage(updated)
    toast.addToast({ message: '消息已撤回', type: 'success' })
  } catch (cause) {
    // 服务端 {code,message} 的 message 原样展示
    toast.addToast({ message: errorMessage(cause), type: 'error' })
  } finally {
    recalling.value = false
    confirmingRecall.value = false
  }
}
</script>

<template>
  <!-- 已撤回：正文已被服务端清空，只留一条居中的灰字占位 -->
  <div v-if="isDeleted" class="system-row system-row--deleted" :data-message-id="message.id">
    <span class="system-row__text">此消息已撤回</span>
  </div>

  <!-- 纯系统提示：居中的弱化行 -->
  <div v-else-if="systemOnly" class="system-row" :data-message-id="message.id">
    <BlockView
      v-for="(block, index) in message.blocks"
      :key="`${message.id}-${index}`"
      :block="block"
      :channel-id="message.channel_id"
      :message-id="message.id"
      :block-index="index"
      :streaming="message.state === 'streaming'"
    />
  </div>

  <div
    v-else
    class="chat-row"
    :class="[
      isMine ? 'chat-row--user' : 'chat-row--agent',
      { 'chat-row--actions-open': actionsOpen, 'chat-row--compact': compact },
    ]"
    :data-message-id="message.id"
    @click="toggleActions"
  >
    <!--
      头像在气泡外侧（对方在左、自己在右），双方都显示发送者的头像。
      同一发送者连续消息的后续行只留同宽占位（--ghost），气泡才会对齐。
    -->
    <NeumorphismAvatar
      v-if="sender"
      class="chat-row__avatar"
      :class="{ 'chat-row__avatar--ghost': compact }"
      :initials="initialsOf(sender.display_name)"
      :size="32"
      shape="circle"
      :alt="sender.display_name"
    />

    <div class="chat-row__col">
      <!--
        名字行在气泡上方，只留给"别人"：名字 + 在线点 + Agent 角标 + 时间。
        自己的消息靠右对齐与头像已经够表达方向，不重复名字；时间落在下方元信息行。
      -->
      <div v-if="!compact && !isMine" class="chat-row__head">
        <span class="chat-row__sender">{{ sender?.display_name ?? message.sender_id }}</span>
        <NeumorphismStatusDot
          v-if="isAgent"
          :status="presenceStatus"
          :size="6"
          :pulse="presenceStatus === 'online'"
        />
        <span v-if="isAgent" class="chat-row__role">Agent</span>
        <span v-if="stateLabel" class="chat-row__state">{{ stateLabel }}</span>
        <span class="chat-row__spacer" />
        <span v-if="message.edited_at" class="chat-row__edited">已编辑</span>
        <time class="chat-row__time" :title="formatFullTime(message.created_at)">
          {{ formatClock(message.created_at) }}
        </time>
      </div>

      <div class="chat-row__bubble">
        <div class="chat-row__body">
          <BlockView
            v-for="(block, index) in visibleBlocks(message.blocks)"
            :key="`${message.id}-${index}`"
            :block="block"
            :channel-id="message.channel_id"
            :message-id="message.id"
            :block-index="index"
            :streaming="message.state === 'streaming'"
          />
          <!-- 流式末尾的呼吸点：告诉用户"还有内容在路上" -->
          <span v-if="message.state === 'streaming'" class="streaming-dot" aria-hidden="true" />
          <span v-if="delivery === 'sending'" class="delivery">发送中…</span>
          <span v-else-if="delivery === 'failed'" class="delivery delivery--failed">发送失败</span>
        </div>

        <!--
          操作条：气泡自己的最后一行、与正文同一张面（hover / 键盘聚焦 / 触屏点一下展开）。
          它不再是一块浮在气泡上的独立浮层，见 .chat-row__actions 的样式注释。
        -->
        <div class="chat-row__actions">
          <div class="chat-row__actions-inner">
            <ChatCopyButton :text="messagePlainText(message)" />
            <NeumorphismButton
              variant="ghost"
              shape="square"
              :size="22"
              title="回复"
              aria-label="回复"
              @click="handleReply"
            >
              <NeumorphismIcon name="arrow-left" size="xs" />
            </NeumorphismButton>
            <NeumorphismButton
              v-if="threadRootId !== null"
              variant="ghost"
              shape="square"
              :size="22"
              :title="threadLabel"
              :aria-label="threadLabel"
              @click="handleThread"
            >
              <NeumorphismIcon name="message" size="xs" />
            </NeumorphismButton>
            <NeumorphismButton
              v-if="canEdit"
              variant="ghost"
              shape="square"
              :size="22"
              title="编辑"
              aria-label="编辑"
              @click="handleEdit"
            >
              <NeumorphismIcon name="pencil" size="xs" />
            </NeumorphismButton>
            <NeumorphismButton
              v-if="canRecall"
              variant="ghost"
              shape="square"
              :size="22"
              title="撤回"
              aria-label="撤回"
              @click="confirmingRecall = true"
            >
              <NeumorphismIcon name="trash" size="xs" />
            </NeumorphismButton>
          </div>
        </div>
      </div>

      <!-- 底部元信息：线程入口在左，时间（及状态）在右；一律弱化，不抢正文 -->
      <div v-if="showMeta" class="chat-row__meta">
        <button
          v-if="threadRootId !== null"
          type="button"
          class="chat-row__thread"
          @click="handleThread"
        >
          <NeumorphismIcon name="message" size="xs" />
          {{ threadLabel }}
        </button>
        <span class="chat-row__spacer" />
        <span v-if="(isMine || compact) && stateLabel" class="chat-row__state">{{ stateLabel }}</span>
        <span v-if="(isMine || compact) && message.edited_at" class="chat-row__edited">已编辑</span>
        <time
          v-if="isMine && !compact"
          class="chat-row__time"
          :title="formatFullTime(message.created_at)"
        >
          {{ formatClock(message.created_at) }}
        </time>
      </div>
    </div>
  </div>

  <!-- 撤回是软删（正文不可恢复），所以必须二次确认 -->
  <NeumorphismModal
    v-model="confirmingRecall"
    title="撤回这条消息？"
    :size="380"
    :footer="true"
    confirm-label="撤回"
    cancel-label="取消"
    @confirm="submitRecall"
  >
    <p class="recall-confirm">
      撤回后消息正文会被清空，所有成员都会看到"此消息已撤回"，且无法恢复。
    </p>
  </NeumorphismModal>
</template>

<style scoped lang="scss">
// ── 宿主气泡配方 ────────────────────────────────────────────────────────
/*
 * 一条消息 = 头像（气泡外侧）+ 内容列（名字行 / 气泡 / 元信息行）。
 *
 * 头像移到外侧之后，气泡只装正文与操作条；对方气泡的左上角、自己气泡的右上角
 * 各收成一个小圆角（朝头像方向），读起来像带尾的对话框。
 *
 * 材质仍是「简约新拟物」：与背景同色系的轻浮雕（柔外阴影 + 极淡高光），内部
 * 保持扁平。自己的消息用淡主色偏 + 一圈细主色描边点睛——原来那条只贴在右缘
 * 的 inset 细线随着头像移到右侧而不再成立。
 *
 * 宽度上限 82%：头像（32 + 10 间距）占去 42px，82% 里的气泡与改版前的 78%
 * 几乎一样宽（桌面 720px 消息区：529 vs 543）。窄屏放宽到 100%，气泡宽度
 * 只损失一个头像位（见底部 @media）。
 */
.chat-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  max-width: min(82%, 760px);

  &--agent {
    align-self: flex-start;
  }

  &--user {
    align-self: flex-end;
    flex-direction: row-reverse;
  }

  /* 同一人 5 分钟内的连续消息：并进上一行，只留一条很小的缝 */
  &--compact {
    margin-top: calc(4px - var(--et-gap-block));
  }
}

/*
 * 头像：32px 圆形轻浮雕。连续消息组的后续行只占位不显示（--ghost）。
 *
 * 两处覆盖 ui-frame 的默认样式，都是为消息流这个场景做的：
 * - 首字颜色用 `--nm-accent-text` 而不是 `--nm-primary-color`：浅色主题下
 *   主色是亮黄绿，落在浅灰头像底上几乎看不见（实测像空圆）；accent-text
 *   在浅色下是深橄榄、深色下仍是主色，两边都读得清。
 * - 底色掺一点主色 + 阴影收轻：头像是一个「人」，在气泡旁边要有存在感，
 *   但别比气泡还重。
 */
.chat-row__avatar {
  flex: none;
  box-shadow:
    1px 2px 4px var(--nm-shadow-dark),
    -1px -1px 3px var(--nm-shadow-light);

  :deep(.nm-avatar__fallback) {
    color: var(--nm-accent-text);
    background-color: color-mix(in srgb, var(--nm-accent-text) 10%, var(--nm-surface-raised));
  }

  &--ghost {
    visibility: hidden;
  }
}

.chat-row__col {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

/* 气泡本体；纵向 flex 是为了让操作条成为气泡的最后一行（见 .chat-row__actions） */
.chat-row__bubble {
  display: flex;
  flex-direction: column;
  padding: 8px 13px;
  border-radius: 6px 18px 18px 18px;
  background-color: var(--nm-surface-raised);
  box-shadow:
    1px 2px 5px var(--nm-shadow-dark),
    -1px -1px 3px var(--nm-shadow-light);
}

.chat-row--user .chat-row__bubble {
  border-radius: 18px 6px 18px 18px;
  background-color: color-mix(in srgb, var(--nm-accent-text) 12%, var(--nm-surface-raised));
  border: 1px solid color-mix(in srgb, var(--nm-accent-text) 14%, transparent);
}

.system-row {
  align-self: center;
  max-width: 92%;
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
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

  // 撤回占位不要再加分割线：它是一条"空气泡"，分割线会让它看起来像系统公告
  &--deleted {
    flex-direction: row;
    align-items: center;
    gap: var(--et-gap-inline);
    color: var(--nm-text-disabled);
    font-style: italic;

    &::before,
    &::after {
      content: none;
    }
  }
}

.system-row__text {
  padding: var(--et-gap-tight) var(--et-gap-inline);
  border-radius: var(--nm-border-radius-full);
  background-color: color-mix(in srgb, var(--nm-shadow-ambient-md) 60%, transparent);
}

.chat-row__head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 18px;
  padding: 0 4px;
}

.chat-row__sender {
  font-size: var(--nm-font-xs);
  font-weight: 600;
  color: var(--nm-text-secondary);
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/*
 * Agent 标记：替代原来的 NeumorphismTag（实心主色 + 触屏被撑到 44px 高，
 * 在气泡里是一大块亮绿）。这里只是一枚 9px 的弱色角标：无阴影、无主色填充。
 */
.chat-row__role {
  flex: none;
  padding: 1px 5px;
  border-radius: 5px;
  font-size: 9px;
  font-weight: 600;
  line-height: 1.4;
  letter-spacing: 0.04em;
  color: var(--nm-text-secondary);
  background-color: color-mix(in srgb, var(--nm-text-primary) 10%, transparent);
}

.chat-row__state {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-secondary);
  white-space: nowrap;
}

.chat-row__spacer {
  flex: 1;
  min-width: 4px;
}

.chat-row__edited,
.chat-row__time {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-secondary);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.chat-row__body {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-inline);
  color: var(--nm-text-primary);
  font-size: var(--nm-font-base);
  line-height: 1.6;
  min-width: 0;
}

/* 底部元信息行：线程入口在左，时间在右；左右缩进与气泡内文字对齐 */
.chat-row__meta {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 16px;
  padding: 0 13px;
}

// 线程入口：贴在气泡底部的一枚弱化小按钮，不抢正文的视觉权重
.chat-row__thread {
  appearance: none;
  border: 0;
  background: transparent;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 4px;
  margin-left: -4px;
  border-radius: 6px;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-secondary);
  cursor: pointer;
  transition:
    color var(--nm-transition-fast),
    background-color var(--nm-transition-fast);

  &:hover {
    color: var(--nm-text-primary);
    background-color: color-mix(in srgb, var(--nm-text-primary) 8%, transparent);
  }
}

// 流式呼吸点
.streaming-dot {
  width: 7px;
  height: 7px;
  margin-top: var(--et-gap-tight);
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

/*
 * 操作条：**气泡自己的最后一行**，和正文共用同一张面（没有自己的底色/阴影/圆角）。
 *
 * 之前它是 `position: absolute; top: 2px; right: 2px` 的浮层：自带一块圆角底板
 * 和新拟物阴影，压在气泡右上角。短消息（「别管那些了」气泡 98×41）里，100×28
 * 的操作条把整条正文盖得严严实实——看上去不是气泡的一部分，而是一张盖在气泡
 * 上的卡片，还挡住了内容。
 *
 * 现在它回到气泡内部、参与布局：
 * - 平时 `grid-template-rows: 0fr` 折成 0 高 —— 气泡的宽高与浮层版完全一致
 *   （仍然不会被 5 个按钮撑宽，也不会把消息头撑到 44px）；
 * - hover / 键盘聚焦 / 触屏点一下（`.chat-row--actions-open`）时展开成 `1fr`，
 *   气泡**自己长出一行**来放按钮。
 *
 * 列也要一起折（`grid-template-columns: 0fr`）：只折行的话，按钮行的
 * max-content 仍会把气泡顶宽——「别管那些了」实测 98 → 124px。折了列之后
 * 折叠态的气泡尺寸与改前逐像素一致；展开时按钮行比正文宽就横向多占一点
 * （98 → 124），这是气泡自己长出来的那行，不再是压在正文上的浮层。
 *
 * 用 `0fr → 1fr` 而不是写死 max-height：桌面按钮 22px、触屏被 ui-frame 的
 * `nm-touch-min` 撑到 44px，行高自动跟着内容走，不用维护魔法数。
 *
 * 触发方式按输入设备分两种（因为"怎么让它出现"本质不同）：
 * - 鼠标：hover / 键盘聚焦（`focus-within` 让 Tab 用户也能看到）
 * - 触屏：点一下消息（`.chat-row--actions-open`，由 MessageRow 的 toggleActions 切）
 *
 * 折叠时 `pointer-events: none` 仍然必须：按钮被裁成 0 高看不见，但仍可点中。
 */
.chat-row__actions {
  display: grid;
  grid-template-rows: 0fr;
  grid-template-columns: 0fr;
  justify-items: end;
  transition:
    grid-template-rows var(--nm-transition-fast),
    grid-template-columns var(--nm-transition-fast);
  pointer-events: none;
}

.chat-row__actions-inner {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--et-gap-tight);
  min-height: 0;
  overflow: hidden;
  opacity: 0;
  transition: opacity var(--nm-transition-fast);
}

@media (hover: hover) {
  .chat-row:hover .chat-row__actions,
  .chat-row:focus-within .chat-row__actions {
    grid-template-rows: 1fr;
    grid-template-columns: 1fr;
    pointer-events: auto;
  }

  .chat-row:hover .chat-row__actions-inner,
  .chat-row:focus-within .chat-row__actions-inner {
    opacity: 1;
  }
}

/* 触屏：点开即展开（写在外面而不是 media 里：桌面点一下也能固定住操作条） */
.chat-row--actions-open .chat-row__actions {
  grid-template-rows: 1fr;
  grid-template-columns: 1fr;
  pointer-events: auto;
}

.chat-row--actions-open .chat-row__actions-inner {
  opacity: 1;
}

/*
 * 触屏上的操作条有一处必须单独处理：
 *
 * 复制按钮只有 24×24。NeumorphismButton 自带 `nm-touch-min`（pointer: coarse
 * 下 44×44），但 ChatCopyButton 是 ui-frame 里一个普通 <button>，没有这条规则。
 * 结果 4 个操作里 3 个是 44、只有复制是 24——既点不中，也对不齐。
 */
@media (pointer: coarse) {
  .chat-row__actions :deep(.nm-chat-copy) {
    min-width: 44px;
    min-height: 44px;
  }

  /* 线程入口保持 20px 的视觉高度，但把命中区放大到约 44px（不占布局） */
  .chat-row__thread {
    position: relative;

    &::after {
      content: '';
      position: absolute;
      inset: -12px -8px;
    }
  }
}

.recall-confirm {
  margin: 0;
  font-size: var(--nm-font-sm);
  line-height: 1.6;
  color: var(--nm-text-secondary);
}

// 搜索命中后的短暂高亮（由 AppShell 通过 classList 加上，2.4s 后移除）
@keyframes msg-flash {
  0%,
  30% {
    box-shadow: 0 0 0 2px var(--nm-accent-text);
  }
  100% {
    box-shadow: 0 0 0 2px transparent;
  }
}

/* 气泡本体现在是 .chat-row 的子节点，高亮环画在气泡上（画在外层容器上会把
   头像和元信息一起框进去） */
.chat-row--flash .chat-row__bubble,
.system-row--flash {
  animation: msg-flash 2.4s ease-out;
}

@media (prefers-reduced-motion: reduce) {
  .chat-row--flash .chat-row__bubble,
  .system-row--flash {
    animation: none;
    outline: 2px solid var(--nm-accent-text);
  }
}

@media (max-width: 768px) {
  /* 窄屏：头像位（42px）算在里面，100% 时的气泡宽度与改版前的 88% 相当 */
  .chat-row {
    max-width: 100%;
  }

  /* 手机上正文 15px，阅读更省力（13px 在 390px 宽上偏小） */
  .chat-row__body {
    font-size: var(--nm-font-lg);
  }

  .system-row {
    max-width: 96%;
  }

  .chat-row__role {
    font-size: 10px;
  }
}

</style>