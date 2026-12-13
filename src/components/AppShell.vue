<script setup lang="ts">
/**
 * 主界面外壳：三栏布局 + 实时链路接线 + M1/M2 的界面装配。
 *
 * 为什么把 WS 接线放在 AppShell 而不是 store 里：
 * - 连接的生命周期 = 这个界面的生命周期。登录后挂载、退出登录即卸载，
 *   在这里 connect/disconnect 不会出现"页面没了连接还在"的悬挂；
 * - 传输层（api/ws.ts）刻意与框架无关，stores 只暴露纯函数；
 *   把它们粘起来的职责落在外壳组件，依赖方向是 组件 → store → api。
 *
 * 所有下行帧都在 `handleFrame` 的 switch 里显式处理：漏掉一种帧类型会被
 * TypeScript 的 never 检查拦住（协议升级时编译器直接指出要补哪一支）。
 *
 * 另外这里是少量"跨组件"状态的归属地：
 * - 搜索抽屉（查询、命中、去抖）只有外壳知道怎么切频道 + 高亮消息；
 * - 编辑弹窗 / 线程抽屉各挂**一份**，由 `messageUi`（stores/messages.ts）驱动，
 *   而不是每条消息各挂一份（几百个 Modal 实例的 Teleport 是纯浪费）。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  NeumorphismAlert,
  NeumorphismButton,
  NeumorphismDrawer,
  NeumorphismEmpty,
  NeumorphismIcon,
  useToast,
} from '@echolab-auto/ui-frame'
import { errorMessage, getToken, listAgents, searchMessages } from '../api/http'
import {
  PROTOCOL_VERSION,
  type ApprovalView,
  type Message,
  type SearchHit,
  type ServerFrame,
} from '../api/types'
import { realtime, type ConnectionState } from '../api/ws'
import {
  agentMembers,
  applySnapshot as applyChannelSnapshot,
  channelState,
  currentChannel,
  channelTitle,
  isChannelVisible,
  memberById,
  noteTyping,
  removeChannel,
  removeMemberById,
  setAgentActivity,
  setCurrentChannel,
  setPresence,
  touchChannel,
  upsertChannel,
  upsertMember,
} from '../stores/channels'
import {
  applyAck,
  applyDelta,
  applyState,
  clearReplyTo,
  closeEditor,
  closeThread,
  flashMessage,
  messageState,
  messageUi,
  messagesOf,
  setHistory,
  upsertMessage,
} from '../stores/messages'
import {
  decide as decideApprovalInStore,
  isDeciding,
  loadPending,
  pendingOf,
  resetApprovals,
  upsert as upsertApproval,
} from '../stores/approvals'
import { applyHello, applySnapshot, session } from '../stores/session'
import {
  identity as clientIdentity,
  isDesktop,
  receive as receiveUpdate,
  reset as resetUpdate,
  update as updateState,
} from '../stores/update'
import { applyUnreadSummary, markRead, noteIncomingMessage, resetUnread } from '../stores/unread'
import { notifyMessage } from '../stores/desktop-notify'
import ChannelSidebar from './ChannelSidebar.vue'
import ComposerBar from './ComposerBar.vue'
import ConnectionBadge from './ConnectionBadge.vue'
import ApprovalCard from './ApprovalCard.vue'
import CallBar from './CallBar.vue'
import EditMessageModal from './EditMessageModal.vue'
import MemberPanel from './MemberPanel.vue'
import MessageList from './MessageList.vue'
import NewChannelModal from './NewChannelModal.vue'
import SearchPanel from './SearchPanel.vue'
import SettingsDrawer from './SettingsDrawer.vue'
import ThreadPanel from './ThreadPanel.vue'
import UpdateBanner from './UpdateBanner.vue'
import { callState, startCall } from '../stores/call'

const toast = useToast({ maxCount: 4 })

interface Banner {
  type: 'error' | 'warning' | 'info' | 'success'
  title: string
  message: string
}

const connection = ref<ConnectionState>(realtime.connectionState)
const banner = ref<Banner | null>(null)
const showNewChannel = ref(false)
/** 消息流容器：滚动/高亮都从它里面找（MessageList 内部渲染，外壳只做 querySelector） */
const mainRef = ref<HTMLElement | null>(null)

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

/** 当前频道的待审批列表（服务端按频道广播，因此只在当前频道上提示）。 */
const pendingApprovals = computed<ApprovalView[]>(() => {
  const channel = currentChannel.value
  return channel === null ? [] : pendingOf(channel.id)
})

function nameOf(memberId: string | null | undefined): string | undefined {
  if (memberId === null || memberId === undefined || memberId === '') return undefined
  return memberById(memberId)?.display_name ?? memberId
}

/**
 * 一条消息的系统通知文案。
 *
 * 正文取第一个 text 块：推理块与工具块对"有新消息"这个提示没有价值，
 * 而加密块的明文此刻可能还没解出来——解不出来时说"加密消息"比给一串
 * 乱码诚实。
 */
function notifyIncoming(message: Message): void {
  const channel = channelState.channels.find(item => item.id === message.channel_id)
  if (channel === undefined) return
  const me = session.me?.id ?? ''
  const sender = nameOf(message.sender_id) ?? '有人'
  const textBlock = message.blocks.find(block => block.type === 'text')
  const encrypted = message.blocks.some(block => block.type === 'encrypted')
  const attachment = message.blocks.some(block => block.type === 'attachment')
  const body =
    textBlock !== undefined && textBlock.type === 'text'
      ? textBlock.text
      : encrypted
        ? '（加密消息）'
        : attachment
          ? '（发来一个附件）'
          : '（新消息）'
  void notifyMessage({
    channelTitle: channelTitle(channel, me),
    senderName: sender,
    body,
    inCurrentChannel: currentChannel.value?.id === message.channel_id,
  })
}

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

/**
 * 向服务端自报版本号（连上后一次，重连后一次）。
 *
 * 为什么不放在 `connect()` 之前：`identity()` 在桌面形态下要去问 Rust 拿
 * 安装包版本，是异步的；而 WS 的 open 事件可能在它之前就来了。放这里等
 * open 再发，天然避开了"帧还没连上就发出去"的问题（`send` 会返回 false）。
 */
async function announceClient(): Promise<void> {
  const info = await clientIdentity()
  realtime.send({
    type: 'client_hello',
    version: info.version,
    platform: info.platform,
    arch: info.arch,
    flavor: isDesktop() ? 'desktop' : 'web',
  })
}

/**
 * 登出时把更新状态清干净。
 *
 * 不写在 `session.logout()` 里是为了不让依赖倒流：`stores/update` 要读令牌
 * （`api/http`），而 `session` 已经在被 `api/http` 通知——再让 session 反过来
 * import update 就成环了。外壳本来就是"把 store 粘起来"的那一层，放这儿合适。
 */
watch(
  () => session.status,
  next => {
    if (next === 'anonymous') resetUpdate()
  }
)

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
      // 重连 / 切工作区后补拉待审批：不补的话"我不在线时产生的审批"永远不出现
      void loadPending()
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
      // 别人发来的消息立刻点亮红点（服务端不会因"新消息"推 unread_summary，
      // 只在自己的 read 帧 / 订阅 / 连接时推；本地乐观 +1 由下次汇总覆盖）
      noteIncomingMessage({
        channelId: frame.message.channel_id,
        seq: frame.message.seq,
        fromSelf: frame.message.sender_id === (session.me?.id ?? ''),
      })
      // 桌面壳里没有 Web Push（WebView 没有浏览器的推送身份），
      // 由壳直接调系统通知中心。浏览器形态下 notifyMessage 自己会短路。
      if (frame.message.sender_id !== (session.me?.id ?? '')) {
        notifyIncoming(frame.message)
      }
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
    case 'member_changed': {
      // 邀请、改角色、停用、转移所有权都走这一帧：直接覆盖成员表里的那一行
      upsertMember(frame.member)
      break
    }
    case 'member_removed': {
      removeMemberById(frame.member_id)
      break
    }
    case 'approval_requested':
    case 'approval_decided': {
      // 两种帧的数据形状一样（都是完整的 ApprovalView），用同一个 upsert 收敛
      upsertApproval(frame.approval)
      break
    }
    case 'unread_summary': {
      applyUnreadSummary(frame.counts)
      break
    }
    case 'call_state':
    case 'call_signal': {
      // 通话帧**不在这里**处理：`CallBar` 挂载时用 `attachCallFrames()` 订阅，
      // 由 call store 自己消化（引用计数保证只挂一个处理器）。
      //
      // 为什么不在外壳里调 `handleFrame`：那样每个通话帧会被处理两次
      // （一次走这里、一次走 realtime.onFrame）。目前下层容错让双重处理"看起来
      // 没坏"（重复 offer 被相同 SDP 判断拦下、重复 candidate 被浏览器忽略），
      // 但这是依赖别人宽容，一旦 store 里加了非幂等逻辑就会悄悄写两遍。
      //
      // 这里保留 case 分支只是为了让 `assertNever` 的穷尽检查成立。
      break
    }
    case 'update_available': {
      // 服务端推来的发行信息：交给 store 管状态（它要跨重连存活），
      // 这里不做任何判断——"该不该更新"是服务端算的，客户端只负责执行。
      receiveUpdate(frame.release)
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

/** 发起通话；失败只弹提示，不中断界面。 */
async function startAudioCall(): Promise<void> {
  const channel = currentChannel.value
  if (channel === null) return
  await startCall(channel.id, 'audio')
  if (callState.error !== null) showBanner('error', '无法发起通话', callState.error)
}

async function startVideoCall(): Promise<void> {
  const channel = currentChannel.value
  if (channel === null) return
  await startCall(channel.id, 'video')
  if (callState.error !== null) showBanner('error', '无法发起通话', callState.error)
}

function handleChannelCreated(channelId: string): void {
  setCurrentChannel(channelId)
  subscribeKnownChannels()
}

// ─────────────────────────── 未读 ───────────────────────────

/** 当前频道已加载消息里最大的 seq（本地消息 seq=0，跳过）。 */
function latestSeqOf(channelId: string): number {
  const list = messagesOf(channelId)
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const message = list[i]
    if (message !== undefined && message.seq > 0) return message.seq
  }
  return 0
}

/**
 * 把当前频道标成已读。
 *
 * 用"已渲染出来的最大 seq"而不是 `channel.last_seq`：后者是服务端水位，
 * 可能比本地真正看到的更靠前（例如历史页还没到），用它会把没看过的也标已读。
 */
function markCurrentRead(): void {
  const channel = currentChannel.value
  if (channel === null) return
  const seq = latestSeqOf(channel.id)
  if (seq > 0) markRead(channel.id, seq)
}

/** 用户是否停在消息流底部：只有在底部时新消息才算"看到了"。 */
const atBottom = ref(true)
/** MessageList 的滚动容器是 DOM 里唯一的 role=log（语义属性，不依赖它的私有 class）。 */
function messageScrollerOf(target: EventTarget | null): HTMLElement | null {
  return target instanceof HTMLElement && target.getAttribute('role') === 'log' ? target : null
}

function handleAnyScroll(event: Event): void {
  const scroller = messageScrollerOf(event.target)
  if (scroller === null) return
  const remaining = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight
  atBottom.value = remaining <= 48
  if (atBottom.value) markCurrentRead()
}

// 切频道：MessageList 总会落到最底部，因此先把 atBottom 归真，
// 等它渲染完再标已读（历史帧可能还没到，watcher 会在消息到达后补一次）。
watch(
  () => channelState.currentChannelId,
  () => {
    atBottom.value = true
    // 换频道意味着上下文变了：回复目标、编辑弹窗、线程抽屉都不能留着
    clearReplyTo()
    closeEditor()
    closeThread()
    void nextTick(markCurrentRead)
  }
)

// 消息内容变化：停在底部就顺手把新消息标已读（流式输出也会触发，但 markRead 幂等）
watch(
  () => messageState.revision,
  () => {
    if (atBottom.value) markCurrentRead()
  }
)

// ─────────────────────────── 搜索 ───────────────────────────

const showSearch = ref(false)
/** 设置抽屉（工作区/审计/Webhook/通知/加密身份）。 */
const showSettings = ref(false)
const searchQuery = ref('')
const searchHits = ref<SearchHit[]>([])
const searchLoading = ref(false)

/** 只用来丢弃过期响应：快速输入时先发的请求可能后返回。 */
let searchToken = 0
let searchTimer: ReturnType<typeof setTimeout> | null = null

const memberNames = computed<Record<string, string>>(() => {
  const map: Record<string, string> = {}
  for (const member of channelState.members) map[member.id] = member.display_name
  return map
})

watch(searchQuery, value => {
  if (searchTimer !== null) {
    clearTimeout(searchTimer)
    searchTimer = null
  }
  const query = value.trim()
  if (query.length < 2) {
    // 服务端要求至少 2 个字符；不足就直接清空，不打无效请求
    searchHits.value = []
    searchLoading.value = false
    return
  }
  searchLoading.value = true
  searchTimer = setTimeout(() => {
    searchTimer = null
    void runSearch(query)
  }, 300)
})

async function runSearch(query: string): Promise<void> {
  const token = ++searchToken
  try {
    const hits = await searchMessages(query, 30)
    if (token === searchToken) searchHits.value = hits
  } catch (cause) {
    if (token === searchToken) {
      searchHits.value = []
      showBanner('error', '搜索失败', errorMessage(cause))
    }
  } finally {
    if (token === searchToken) searchLoading.value = false
  }
}

function openSearch(): void {
  showSearch.value = true
}

function closeSearch(): void {
  showSearch.value = false
  searchQuery.value = ''
  searchHits.value = []
  searchLoading.value = false
}

/**
 * 选中一条命中：切频道 → 关抽屉 → 滚动到那条消息并闪一下。
 *
 * 高亮走 DOM 而不是把 highlightId 传进 MessageList（那个组件由别人维护），
 * 用 `data-message-id` 属性定位；class 由 MessageRow 自己的 scoped 样式定义。
 */
async function revealMessage(messageId: string): Promise<void> {
  // 两帧：一帧等 MessageList 的 channelId watcher 完成渲染，一帧等浏览器布局
  await nextTick()
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
  const main = mainRef.value
  if (main === null) return
  const rows = main.querySelectorAll<HTMLElement>('[data-message-id]')
  for (const row of Array.from(rows)) {
    if (row.dataset.messageId !== messageId) continue
    row.scrollIntoView({ block: 'center', behavior: 'smooth' })
    row.classList.add('chat-row--flash', 'system-row--flash')
    window.setTimeout(() => {
      row.classList.remove('chat-row--flash', 'system-row--flash')
    }, 2400)
    // 搜索命中可能早于历史帧到达：再等一拍重试一次（只在没找到时才会走到这里）
    return
  }
}

/** SearchPanel 的 select 只保证这两个字段可用，这里按最小结构接收（不用整包 SearchHit） */
interface SearchHitRef {
  message: { id: string; channel_id: string }
}

function onSearchSelect(hit: SearchHitRef): void {
  setCurrentChannel(hit.message.channel_id)
  closeSearch()
  flashMessage(hit.message.id)
  void revealMessage(hit.message.id)
}

// ─────────────────────────── 审批 ───────────────────────────

async function handleDecide(id: string, approved: boolean, note?: string): Promise<void> {
  try {
    await decideApprovalInStore(id, approved, note)
  } catch (cause) {
    toast.addToast({ message: errorMessage(cause), type: 'error' })
  }
}

// ─────────────────────────── 编辑 / 线程 ───────────────────────────

const editingMessage = computed(() => {
  const id = messageUi.editingId
  if (id === null) return null
  return messagesOf(channelState.currentChannelId).find(message => message.id === id) ?? null
})

const editOpen = computed({
  get: () => messageUi.editingId !== null,
  set: (value: boolean) => {
    if (!value) closeEditor()
  },
})

const threadOpen = computed({
  get: () => messageUi.threadRootId !== null,
  set: (value: boolean) => {
    if (!value) closeThread()
  },
})

const threadChannelId = computed(() => channelState.currentChannelId)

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
        // 自报版本：服务端据此判断要不要推更新（不报就永远不推）
        void announceClient()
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

  // 待审批同样需要一次补拉（WS 只推增量）；无权限的成员会在 store 里被静默忽略
  void loadPending()

  // 滚动是"标已读"的触发源之一；scroll 不冒泡，只能用捕获阶段监听
  document.addEventListener('scroll', handleAnyScroll, true)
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
  if (searchTimer !== null) {
    clearTimeout(searchTimer)
    searchTimer = null
  }
  document.removeEventListener('scroll', handleAnyScroll, true)
  // 退出登录 / 换工作区会让外壳卸载：红点与审批属于"上一个身份"，必须清掉。
  // （session.logout() 只负责 channels/messages，它由 M0 维护，这里补上 M1/M2 的两份状态）
  resetUnread()
  resetApprovals()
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
      <!-- 通话入口：只有在频道里且没有正在进行时的通话时才显示，
           避免出现"点了没反应"（store 会拒绝第二通） -->
      <NeumorphismButton
        v-if="currentChannel && callState.current === null"
        variant="ghost"
        shape="square"
        :size="32"
        title="发起语音通话"
        aria-label="发起语音通话"
        @click="startAudioCall"
      >
        语音
      </NeumorphismButton>
      <NeumorphismButton
        v-if="currentChannel && callState.current === null"
        variant="ghost"
        shape="square"
        :size="32"
        title="发起视频通话"
        aria-label="发起视频通话"
        @click="startVideoCall"
      >
        视频
      </NeumorphismButton>
      <NeumorphismButton
        variant="ghost"
        shape="square"
        :size="32"
        title="搜索消息"
        aria-label="搜索消息"
        @click="openSearch"
      >
        <NeumorphismIcon name="search" size="sm" />
      </NeumorphismButton>
      <span class="shell__agents">{{ onlineAgents }} 个 Agent 在线</span>
      <ConnectionBadge :state="connection" />
    </header>

    <div class="shell__body">
      <ChannelSidebar
        @new-channel="showNewChannel = true"
        @search="openSearch"
        @open-settings="showSettings = true"
      />

      <main ref="mainRef" class="shell__main">
        <NeumorphismAlert
          v-if="banner"
          class="shell__banner"
          :type="banner.type"
          :title="banner.title"
          :message="banner.message"
          closable
          @close="banner = null"
        />

        <!-- 更新提示：不自动消失（用户没做决定之前一直在），见 UpdateBanner 顶部说明 -->
        <UpdateBanner v-if="updateState.phase !== 'idle'" class="shell__update" />

        <!-- 待审批卡片：压在消息流上方，因为它是"阻塞 wait"的——Agent 停在这里等回答 -->
        <section v-if="pendingApprovals.length > 0" class="shell__approvals" aria-label="待审批的工具调用">
          <span class="shell__approvals-title">
            <NeumorphismIcon name="warning" size="xs" />
            有 {{ pendingApprovals.length }} 个工具调用在等待你的决定
          </span>
          <ApprovalCard
            v-for="approval in pendingApprovals"
            :key="approval.id"
            :approval="approval"
            :agent-name="nameOf(approval.agent_id)"
            :decider-name="nameOf(approval.decided_by)"
            :busy="isDeciding(approval.id)"
            @decide="(approved: boolean, note?: string) => handleDecide(approval.id, approved, note)"
          />
        </section>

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

    <!-- 搜索：输入去抖 300ms，选中后切频道并高亮 -->
    <NeumorphismDrawer v-model="showSearch" title="搜索消息" position="right" :width="460" @close="closeSearch">
      <!-- 输入去抖 300ms（见 watch），选中后切频道并高亮 -->
      <SearchPanel
        :hits="searchHits"
        :loading="searchLoading"
        :query="searchQuery"
        :member-names="memberNames"
        @update:query="(value: string) => (searchQuery = value)"
        @select="onSearchSelect"
        @close="closeSearch"
      />
    </NeumorphismDrawer>

    <!-- 编辑：全界面只有一份实例，由 messageUi.editingId 驱动 -->
    <EditMessageModal v-model="editOpen" :message="editingMessage" />

    <!-- 设置抽屉：工作区 / 审计 / Webhook / 通知 / 加密身份 -->
    <SettingsDrawer v-model="showSettings" />

    <!-- 通话浮层：由 call store 驱动，安静时什么都不渲染 -->
    <CallBar />

    <!-- 线程：同样只有一份实例 -->
    <ThreadPanel
      v-model="threadOpen"
      :root-message-id="messageUi.threadRootId"
      :channel-id="threadChannelId"
    />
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

// 顶栏：三栏共用的横骨架线（y=56）。这里的高度必须与左栏 workspace 区、
// 右栏 head 严格相等，否则三栏的第一条内容线会错开——这是"整齐"的基准。
// 间距一律走 --et-* 语义刻度（定义在 src/styles/app.scss），不写裸数值。
.shell__top {
  display: flex;
  align-items: center;
  gap: var(--et-gap-block);
  flex: none;
  height: var(--et-header-height);
  padding: 0 var(--et-pad-panel);
  border-bottom: 1px solid var(--nm-shadow-dark);
  box-shadow: 0 1px 0 var(--nm-shadow-light);
}

.shell__brand {
  display: flex;
  align-items: baseline;
  gap: var(--et-gap-inline);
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
  gap: var(--et-gap-inline);
  min-width: 0;
  padding-left: var(--et-gap-block);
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

// 系统消息区（banner / 更新条 / 审批区）共用同一条竖骨架线 x=12，
// 与消息列表、输入框的左右内边距对齐；四档间距只有 8/12。
.shell__banner {
  flex: none;
  margin: var(--et-gap-inline) var(--et-pad-panel) 0;
}

// 更新提示条：和错误 banner 同一套外边距，视觉上属于同一个"系统消息区"
.shell__update {
  flex: none;
  margin: var(--et-gap-inline) var(--et-pad-panel) 0;
}

.shell__approvals {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-inline);
  max-height: 40vh;
  overflow-y: auto;
  margin: var(--et-gap-inline) var(--et-pad-panel) 0;
  scrollbar-width: thin;
}

.shell__approvals-title {
  display: inline-flex;
  align-items: center;
  gap: var(--et-gap-inline);
  font-size: var(--nm-font-xs);
  font-weight: 600;
  color: var(--nm-color-warning);
}

</style>
