<script setup lang="ts">
/**
 * 主界面外壳：三栏布局 + 实时链路接线。
 *
 * 为什么把 WS 接线放在 AppShell 而不是 store 里：
 * - 连接的生命周期 = 这个界面的生命周期。登录后挂载、退出登录即卸载，
 *   在这里 connect/disconnect 不会出现"页面没了连接还在"的悬挂；
 * - 传输层（api/ws.ts）刻意与框架无关，stores 只暴露纯函数；
 *   把它们粘起来的职责落在外壳组件，依赖方向是 组件 → store → api。
 *
 * 所有下行帧都在 `handleFrame` 的 switch 里显式处理：漏掉一种帧类型会被
 * TypeScript 的 never 检查拦住（协议升级时编译器直接指出要补哪一支）。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { NeumorphismAlert, NeumorphismEmpty } from '@echolab-auto/ui-frame'
import { getToken, listAgents } from '../api/http'
import { PROTOCOL_VERSION, type ServerFrame } from '../api/types'
import { realtime, type ConnectionState } from '../api/ws'
import {
  agentMembers,
  applySnapshot as applyChannelSnapshot,
  channelState,
  currentChannel,
  channelTitle,
  isChannelVisible,
  noteTyping,
  removeChannel,
  setAgentActivity,
  setCurrentChannel,
  setPresence,
  touchChannel,
  upsertChannel,
} from '../stores/channels'
import { applyAck, applyDelta, applyState, setHistory, upsertMessage } from '../stores/messages'
import { applyHello, applySnapshot, session } from '../stores/session'
import ChannelSidebar from './ChannelSidebar.vue'
import ComposerBar from './ComposerBar.vue'
import ConnectionBadge from './ConnectionBadge.vue'
import MemberPanel from './MemberPanel.vue'
import MessageList from './MessageList.vue'
import NewChannelModal from './NewChannelModal.vue'

interface Banner {
  type: 'error' | 'warning' | 'info' | 'success'
  title: string
  message: string
}

const connection = ref<ConnectionState>(realtime.connectionState)
const banner = ref<Banner | null>(null)
const showNewChannel = ref(false)

let offFrame: (() => void) | null = null
let offState: (() => void) | null = null
let bannerTimer: ReturnType<typeof setTimeout> | null = null

/** 本次连接已订阅的频道：重连后清空，避免重复订阅导致 history 重复补发。 */
const subscribed = new Set<string>()

const connected = computed(() => connection.value.status === 'open')
const title = computed(() => {
  const channel = currentChannel.value
  return channel === null ? '选择一个频道' : channelTitle(channel, session.me?.id ?? '')
})
const onlineAgents = computed(
  () => agentMembers.value.filter(member => member.presence !== 'offline').length
)

function showBanner(type: Banner['type'], titleText: string, message: string): void {
  banner.value = { type, title: titleText, message }
  if (bannerTimer !== null) clearTimeout(bannerTimer)
  // 自动收起：错误信息通常已同步到用户视线，长期悬停反而挡住消息
  bannerTimer = setTimeout(() => {
    banner.value = null
    bannerTimer = null
  }, 12_000)
}

/**
 * 订阅当前已知的全部频道（只发未订阅的 id）。
 * 服务端对空列表会回 `not_found`，所以没有频道时直接跳过。
 */
function subscribeKnownChannels(): void {
  const ids = channelState.channels
    .map(channel => channel.id)
    .filter(channelId => !subscribed.has(channelId))
  if (ids.length === 0) return
  const sent = realtime.send({ type: 'subscribe', channel_ids: ids })
  if (!sent) return
  // 发送成功才记账：连接未就绪时保持"未订阅"，等 open 后重试
  for (const id of ids) subscribed.add(id)
}

function handleFrame(frame: ServerFrame): void {
  switch (frame.type) {
    case 'hello': {
      applyHello(frame.server, frame.me)
      if (frame.server.protocol_version !== PROTOCOL_VERSION) {
        showBanner(
          'error',
          '服务端协议版本不匹配',
          `客户端协议 v${PROTOCOL_VERSION}，服务端协议 v${frame.server.protocol_version}，请升级其中一侧后再继续使用。`
        )
      }
      break
    }
    case 'snapshot': {
      applySnapshot(frame.workspace, frame.me)
      applyChannelSnapshot(frame.channels, frame.members)
      subscribeKnownChannels()
      break
    }
    case 'history': {
      setHistory(frame.channel_id, frame.messages, frame.has_more)
      break
    }
    case 'message_created': {
      upsertMessage(frame.message)
      // 侧栏的"最近消息时间 / 新消息标记"靠水位推进
      touchChannel(frame.message.channel_id, frame.message.seq, frame.message.created_at)
      break
    }
    case 'message_updated': {
      upsertMessage(frame.message)
      break
    }
    case 'block_delta': {
      applyDelta(frame.channel_id, frame.message_id, frame.block_index, frame.delta)
      break
    }
    case 'message_state_changed': {
      applyState(frame.channel_id, frame.message_id, frame.state)
      break
    }
    case 'presence_changed': {
      setPresence(frame.member_id, frame.presence)
      break
    }
    case 'agent_activity': {
      setAgentActivity(frame.member_id, frame.active_tasks)
      break
    }
    case 'channel_changed': {
      // 服务端对 channel_changed 是全量广播：可见性要按同一套规则在本地再判一次
      const meId = session.me?.id ?? ''
      if (isChannelVisible(frame.channel, meId)) {
        upsertChannel(frame.channel)
        subscribeKnownChannels()
      } else {
        removeChannel(frame.channel.id)
      }
      break
    }
    case 'typing': {
      noteTyping(frame.channel_id, frame.member_id)
      break
    }
    case 'ack': {
      applyAck(frame.client_msg_id, frame.message_id)
      break
    }
    case 'error': {
      // 服务端 message 原样展示（不做文案改写）
      showBanner('error', `服务端错误（${frame.code}）`, frame.message)
      break
    }
    case 'pong': {
      break
    }
    default: {
      assertNever(frame)
    }
  }
}

/** 穷尽检查：协议新增帧类型时，这里会编译报错而不是静默忽略。 */
function assertNever(value: never): void {
  void value
}

function handleChannelCreated(channelId: string): void {
  setCurrentChannel(channelId)
  subscribeKnownChannels()
}

onMounted(() => {
  const token = getToken()
  if (token !== null) {
    offFrame = realtime.onFrame(handleFrame)
    offState = realtime.onState(next => {
      connection.value = next
      if (next.status === 'open') {
        // 新连接上服务端的订阅关系已丢失，全部重订
        subscribed.clear()
        subscribeKnownChannels()
      }
    })
    realtime.connect(token)
  }

  // Agent 活跃任务数只能通过 HTTP 拿初始值；之后由 agent_activity 帧增量更新
  void listAgents()
    .then(list => {
      for (const item of list) setAgentActivity(item.member.id, item.active_tasks)
    })
    .catch(() => {
      /* 非关键信息：拿不到就显示 0，不打断主流程 */
    })
})

onBeforeUnmount(() => {
  offFrame?.()
  offState?.()
  offFrame = null
  offState = null
  if (bannerTimer !== null) {
    clearTimeout(bannerTimer)
    bannerTimer = null
  }
  // 单例连接由外壳独占：离开界面（含退出登录）就断开
  realtime.disconnect()
})
</script>

<template>
  <div class="shell">
    <header class="shell__top">
      <div class="shell__brand">
        <span class="shell__brand-name">EchoTeam</span>
        <span class="shell__brand-sub">Agent 是一等成员</span>
      </div>
      <div class="shell__channel">
        <span class="shell__channel-name">{{ title }}</span>
        <span v-if="currentChannel?.topic" class="shell__channel-topic">
          {{ currentChannel.topic }}
        </span>
      </div>
      <span class="shell__spacer" />
      <span class="shell__agents">{{ onlineAgents }} 个 Agent 在线</span>
      <ConnectionBadge :state="connection" />
    </header>

    <div class="shell__body">
      <ChannelSidebar @new-channel="showNewChannel = true" />

      <main class="shell__main">
        <NeumorphismAlert
          v-if="banner"
          class="shell__banner"
          :type="banner.type"
          :title="banner.title"
          :message="banner.message"
          closable
          @close="banner = null"
        />

        <template v-if="currentChannel">
          <MessageList :channel-id="currentChannel.id" />
          <ComposerBar :connected="connected" @error="showBanner('error', '发送提示', $event)" />
        </template>
        <div v-else class="shell__placeholder">
          <NeumorphismEmpty
            description="还没有可用的频道。点左侧「新建频道」创建一个，然后 @ 一下 Agent。"
            :size="110"
          />
        </div>
      </main>

      <MemberPanel :channel="currentChannel" />
    </div>

    <NewChannelModal v-model="showNewChannel" @created="channel => handleChannelCreated(channel.id)" />
  </div>
</template>

<style scoped lang="scss">
.shell {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background-color: var(--nm-bg-color);
  color: var(--nm-text-primary);
}

.shell__top {
  display: flex;
  align-items: center;
  gap: var(--nm-spacing-md);
  flex: none;
  height: 56px;
  padding: 0 var(--nm-spacing-md);
  border-bottom: 1px solid var(--nm-shadow-dark);
  box-shadow: 0 1px 0 var(--nm-shadow-light);
}

.shell__brand {
  display: flex;
  align-items: baseline;
  gap: var(--nm-spacing-sm);
  flex: none;
}

.shell__brand-name {
  font-size: var(--nm-font-xl);
  font-weight: 700;
  letter-spacing: -0.02em;
}

.shell__brand-sub {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}

.shell__channel {
  display: flex;
  align-items: baseline;
  gap: var(--nm-spacing-sm);
  min-width: 0;
  padding-left: var(--nm-spacing-md);
  border-left: 1px solid var(--nm-shadow-dark);
}

.shell__channel-name {
  font-size: var(--nm-font-lg);
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.shell__channel-topic {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 320px;
}

.shell__spacer {
  flex: 1;
}

.shell__agents {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  white-space: nowrap;
}

.shell__body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 264px minmax(0, 1fr) 296px;
}

.shell__main {
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
}

.shell__banner {
  flex: none;
  margin: var(--nm-spacing-sm) var(--nm-spacing-md) 0;
}

.shell__placeholder {
  flex: 1;
  display: grid;
  place-items: center;
  padding: var(--nm-spacing-lg);
}

// 窄屏：先牺牲成员面板，再收窄侧栏；IM 的主任务（读消息 + 回复）优先
@media (max-width: 1180px) {
  .shell__body {
    grid-template-columns: 240px minmax(0, 1fr);
  }

  .shell__body > :last-child {
    display: none;
  }
}

@media (max-width: 860px) {
  .shell__body {
    grid-template-columns: minmax(0, 1fr);
  }

  .shell__body > :first-child {
    display: none;
  }

  .shell__brand-sub,
  .shell__channel-topic,
  .shell__agents {
    display: none;
  }
}
</style>
