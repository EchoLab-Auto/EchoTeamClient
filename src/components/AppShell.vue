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
 * 所有下行帧都在 `handleFrame` 中显式分派，消息域交给 `handleMessageFrame`：漏掉一种帧类型会被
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
import { createChannel, errorMessage, getToken, listAgents, searchMessages } from '../api/http'
import {
  PROTOCOL_VERSION,
  type ApprovalView,
  type ClientFrame,
  type Channel,
  type ChannelKind,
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
  removeChannel,
  removeMemberById,
  setAgentActivity,
  setCurrentChannel,
  setPresence,
  upsertChannel,
  upsertMember,
} from '../stores/channels'
import {
  clearReplyTo,
  closeEditor,
  closeThread,
  messageState,
  messageUi,
  messagesOf,
  beginHistory,
  pauseHistory,
  readableSeq,
  resetMessages,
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
import { loadTeams } from '../stores/teams'
import {
  identity as clientIdentity,
  isDesktop,
  receive as receiveUpdate,
  reset as resetUpdate,
  update as updateState,
} from '../stores/update'
import { handleMessageFrame } from '../runtime/messageFrames'
import * as messagesStore from '../stores/messages'
import * as channelsStore from '../stores/channels'
import * as unreadStore from '../stores/unread'
import { markRead, resetUnread } from '../stores/unread'
import { notifyMessage } from '../stores/desktop-notify'
import DocSpaceModal from './DocSpaceModal.vue'
import { orgTeam } from '../stores/teams'
import ChannelSidebar from './ChannelSidebar.vue'
import ChannelSettingsModal from './ChannelSettingsModal.vue'
import ComposerBar from './ComposerBar.vue'
import ConnectionBadge from './ConnectionBadge.vue'
import DevFloatBall from './DevFloatBall.vue'
import ApprovalCard from './ApprovalCard.vue'
import CallBar from './CallBar.vue'
import EditMessageModal from './EditMessageModal.vue'
import MemberPanel from './MemberPanel.vue'
import MobileShell from './MobileShell.vue'
import MessageList from './MessageList.vue'
import NewChannelModal from './NewChannelModal.vue'
import SearchPanel from './SearchPanel.vue'
import SettingsDrawer from './SettingsDrawer.vue'
import ThreadPanel from './ThreadPanel.vue'
import UpdateBanner from './UpdateBanner.vue'
import { callState, startCall } from '../stores/call'
import { useBackLayer } from '../composables/useBackLayer'
import { orgStack, unwindOrgTo } from '../stores/orgNav'
import { isMacOverlayTitlebar, tauriInternals } from '../utils/tauri'

const toast = useToast({ maxCount: 4 })

interface Banner {
  type: 'error' | 'warning' | 'info' | 'success'
  title: string
  message: string
}

const connection = ref<ConnectionState>(realtime.connectionState)
const banner = ref<Banner | null>(null)
const showNewChannel = ref(false)
const initialKind = ref<ChannelKind>('public')
/**
 * 新建频道时的「归属子组织」预选：从某个子组织的「＋ 新建频道」进来时带上它
 * （桌面组织管理 / 手机子组织详情）；普通入口传空串 = 不归属。
 */
const initialTeamId = ref('')
const docsOpen = ref(false)
const docsPage = ref<InstanceType<typeof DocSpaceModal> | null>(null)

function openDocs(): void {
  closeSearch()
  closeThread()
  docsOpen.value = true
}

function leaveDocs(): boolean {
  if (docsOpen.value && docsPage.value?.canLeave() === false) return false
  docsOpen.value = false
  return true
}

watch(() => session.workspace?.id, () => { docsOpen.value = false })
watch(docsOpen, open => {
  if (!open && atBottom.value) void nextTick(markCurrentRead)
})

function startConversation(kind: ChannelKind = 'public', teamId = ''): void {
  if (!leaveDocs()) return
  initialKind.value = kind
  initialTeamId.value = teamId
  showNewChannel.value = true
}

/**
 * 移动端「频道设置」弹窗：桌面端这个弹窗挂在侧栏（ChannelSidebar），手机
 * 没有侧栏 → 从聊天页顶栏的齿轮打开，弹窗挂在 AppShell。
 */
const mobileChannelSettingsOpen = ref(false)

/*
 * ─────────────── 移动端：页面式导航 ───────────────
 *
 * 手机上不是"三栏挤进一屏"，而是两层导航：会话列表页 → 聊天页。
 *
 * 判据用 `matchMedia('(max-width: 768px)')` 而不是 CSS 媒体查询，因为这里
 * 要切换的是**结构**（渲染哪些组件），CSS 只能切外观。断点值与样式层
 * （app.scss 的注释、AppShell 的 @media）保持一致，改一处必须改三处——
 * 集中在这一个常量上，至少不用满文件找魔法数字。
 *
 * 桌面端这几个值恒为初始值且不产生任何视觉效果：`isMobile` 为 false 时
 * MobileShell 根本不渲染，返回按钮也不存在。
 */
const MOBILE_BREAKPOINT = '(max-width: 768px)'
const mobileQuery = window.matchMedia(MOBILE_BREAKPOINT)
const isMobile = ref(mobileQuery.matches)

function syncMobile(event: MediaQueryListEvent): void {
  isMobile.value = event.matches
  // 从窄转宽：移动端的页面状态必须先归位，否则回到窄屏时会停在一个
  // 半开的状态（比如"在聊天页"但其实是桌面布局）
  if (!event.matches) {
    mobileChatOpen.value = false
  }
}

/*
 * ─────────────── macOS 的 Overlay 标题栏 ───────────────
 *
 * macOS 桌面壳没有独立的标题栏（tauri.conf.json 的 titleBarStyle: Overlay）：
 * 网页从窗口最上沿铺下来，三颗窗口按钮（红绿灯）浮在左上角。于是顶栏要做两件
 * 事：左侧让出 --et-titlebar-inset（模板里的 shell--titlebar-inset），自己当
 * 拖动区（模板里的 data-tauri-drag-region）。
 *
 * 全屏时 macOS 把标题栏整个藏起来，这时再留 80px 就是一条莫名其妙的空白，
 * 所以跟着 is_fullscreen 收放。窗口进出全屏必然伴随尺寸变化，监听 resize
 * 去抖后再问一次即可——不为这一件事另开一条 Rust 事件通道。
 */
const macOverlayTitlebar = isMacOverlayTitlebar()
const macFullscreen = ref(false)
let fullscreenTimer: number | null = null

function syncMacFullscreen(): void {
  const internals = tauriInternals()
  if (internals === null) return
  void internals
    .invoke('plugin:window|is_fullscreen')
    .then(value => {
      macFullscreen.value = value === true
    })
    .catch(() => {
      /* 权限没开 / 旧壳：当作不是全屏。顶栏多留一条空白，不影响功能 */
    })
}

function handleWindowResize(): void {
  if (!macOverlayTitlebar) return
  if (fullscreenTimer !== null) window.clearTimeout(fullscreenTimer)
  fullscreenTimer = window.setTimeout(syncMacFullscreen, 150)
}

/**
 * 移动端底部导航当前页：会话 / 组织 / 账号 / 设置。
 *
 * 类型与 MobileShell 的 `MobileTab` 必须同步——两边不一致时 TS 会在
 * `:tab` 绑定处报错（这次就是靠它发现的）。
 */
const mobileTab = ref<'chats' | 'org' | 'account' | 'settings'>('chats')

/**
 * 是否停在聊天页。与 `currentChannel` 分开：返回列表时**不清空**当前频道，
 * 用户再进去时消息、滚动位置、未读游标都还在原地。
 */
const mobileChatOpen = ref(false)

/** 成员抽屉：聊天页右上角点开。移动端唯一保留的覆盖层（会话已是独立页面）。 */
const membersOpen = ref(false)

/*
 * ─────────────── 桌面端：右侧成员栏可折叠 ───────────────
 *
 * 三栏是常态（成员信息常驻），但 769–1100 那一档的 240px 成员栏会把消息区
 * 压到 500px 上下——想专心读消息时应该能把这一栏收掉。折叠后第三列宽 0、
 * 面板不参与渲染，消息区自然变宽；展开 / 折叠有两个入口：顶栏的成员按钮
 * （`shell__members-toggle`）与成员栏头部的折叠按钮。
 *
 * 状态存 localStorage：这是「这个人习惯怎么看」的偏好——换频道、刷新、
 * 重启都不该弹回去。默认展开（三栏常驻是这个界面的原始形态）。
 */
const MEMBERS_COLLAPSED_KEY = 'echoteam.membersCollapsed'

function readMembersCollapsed(): boolean {
  try {
    return window.localStorage.getItem(MEMBERS_COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

const memberPanelCollapsed = ref(readMembersCollapsed())

function setMemberPanelCollapsed(collapsed: boolean): void {
  memberPanelCollapsed.value = collapsed
  try {
    window.localStorage.setItem(MEMBERS_COLLAPSED_KEY, collapsed ? '1' : '0')
  } catch {
    // 存不下就只留内存态：下次启动回到默认展开，可接受
  }
}

function toggleMemberPanel(): void {
  // 搜索占着右栏时，点 👥 先把搜索收起来，把右栏还给成员（而不是去翻转
  // 一个此刻看不见的折叠状态）。
  if (showSearch.value && !isMobile.value) {
    closeSearch()
    setMemberPanelCollapsed(false)
    return
  }
  setMemberPanelCollapsed(!memberPanelCollapsed.value)
}

function openMobileChannel(): void {
  mobileChatOpen.value = true
  if (atBottom.value) void nextTick(markCurrentRead)
}

function backToChats(): void {
  mobileChatOpen.value = false
}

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
  for (const id of ids) {
    beginHistory(id)
    subscribed.add(id)
  }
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

const messageContext = {
  messages: messagesStore,
  channels: channelsStore,
  unread: unreadStore,
  session,
  connected,
  subscribed,
  send: (frame: ClientFrame) => realtime.send(frame),
  notifyIncoming,
}

function handleFrame(frame: ServerFrame): void {
  switch (frame.type) {
    case 'hello': {
      if (session.me?.id !== frame.me.id) {
        subscribed.clear()
        resetMessages()
        resetUnread()
      }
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
      if (session.workspace?.id !== frame.workspace.id || session.me?.id !== frame.me.id) {
        subscribed.clear()
        resetMessages()
        resetUnread()
      } else {
        const visible = new Set(frame.channels.map(channel => channel.id))
        for (const id of subscribed) {
          if (visible.has(id)) continue
          pauseHistory(id)
          subscribed.delete(id)
        }
      }
      applySnapshot(frame.workspace, frame.me)
      applyChannelSnapshot(frame.channels, frame.members)
      // 侧栏的「组织（团队）→ 频道」分组要读团队树；snapshot 是连接建立 /
      // 切工作区的全量刷新点，在这里拉一次
      void loadTeams()
      subscribeKnownChannels()
      // 重连 / 切工作区后补拉待审批：不补的话"我不在线时产生的审批"永远不出现
      void loadPending()
      break
    }
    case 'history':
    case 'message_created':
    case 'message_updated':
    case 'block_delta':
    case 'message_state_changed':
    case 'ack':
    case 'typing':
    case 'unread_summary':
      handleMessageFrame(frame, messageContext)
      break
    case 'presence_changed': {
      setPresence(frame.member_id, frame.presence)
      break
    }
    case 'agent_activity': {
      setAgentActivity(frame.member_id, frame.active_tasks)
      break
    }
    case 'channel_changed': {
      if (frame.channel.workspace_id !== session.workspace?.id) break
      const meId = session.me?.id ?? ''
      if (isChannelVisible(frame.channel, meId)) {
        upsertChannel(frame.channel)
        subscribeKnownChannels()
      } else {
        pauseHistory(frame.channel.id)
        subscribed.delete(frame.channel.id)
        removeChannel(frame.channel.id)
      }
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
      if (frame.code === 'agent_offline' || frame.code === 'agent_unreachable') {
        showBanner('info', 'Agent 暂不可用', frame.message)
      } else {
        showBanner('error', `服务端错误（${frame.code}）`, frame.message)
      }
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

function handleChannelCreated(channel: Channel): void {
  if (channel.workspace_id !== session.workspace?.id) return
  // HTTP 可能早于 WS；复用已有私聊时服务端也不会再广播。
  if (!channelState.channels.some(c => c.id === channel.id)) upsertChannel(channel)
  setCurrentChannel(channel.id)
  subscribeKnownChannels()
  membersOpen.value = false
  // 手机：从「会话」页新建频道 → 直接进这个频道（原来的行为）。
  // 从「组织管理」（带了归属子组织）新建的则留在组织页：用户是在整理结构，
  // 建完立刻被拽进聊天页会找不到自己刚建的频道在哪。
  const fromOrgContext = initialTeamId.value !== ''
  if (isMobile.value && !mobileChatOpen.value && !fromOrgContext) void nextTick(openMobileChannel)
}

const openingDm = ref(false)
async function directMessage(id: string): Promise<void> {
  if (openingDm.value || id === session.me?.id) return
  openingDm.value = true
  try {
    const current = channelState.channels.find(c => c.kind === 'dm' && c.member_ids.includes(id))
    handleChannelCreated(current ?? await createChannel({ name: '', kind: 'dm', member_ids: [id] }))
  } catch (cause) {
    showBanner('error', '无法发起私聊', errorMessage(cause))
  } finally {
    openingDm.value = false
  }
}

// ─────────────────────────── 未读 ───────────────────────────

/** 只在当前订阅历史补齐后，按已渲染的正式 seq 标记，不使用服务端 last_seq。 */
function markCurrentRead(): void {
  if (docsOpen.value) return
  if (isMobile.value && !mobileChatOpen.value) return
  const channel = currentChannel.value
  if (!connected.value || !channel || !subscribed.has(channel.id)) return
  const seq = readableSeq(channel.id)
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
  },
  { flush: 'post' }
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

/**
 * 搜索范围 = **当前频道**（`channel_id`）。
 *
 * 服务端在 `channel_id` 缺省时搜 `visible_channels`（我可见的全部频道），
 * 但右侧搜索栏与成员栏同一列、挨着当前频道——在「当前频道」旁边搜出别的
 * 频道的内容既意外又要再跳一次。没选频道（空工作区）时才退回全工作区。
 */
async function runSearch(query: string): Promise<void> {
  const token = ++searchToken
  const channelId = currentChannel.value?.id
  try {
    const hits = await searchMessages(query, 30, channelId)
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

/** 搜索面板开着的时候换了频道 → 按新频道重搜一次（否则结果还是上一个频道的） */
watch(
  () => currentChannel.value?.id,
  () => {
    if (!showSearch.value) return
    const query = searchQuery.value.trim()
    if (query.length < 2) return
    searchLoading.value = true
    void runSearch(query)
  }
)

function openSearch(): void {
  if (!leaveDocs()) return
  showSearch.value = true
}

/** 搜索栏标题里显示的频道名（当前频道 → 结果都来自它） */
const searchScopeName = computed<string>(() =>
  currentChannel.value === null ? '' : channelTitle(currentChannel.value, session.me?.id ?? '')
)

/** 桌面端工具条的 🔍：展开 / 收起右栏的搜索面板（和 👥 一样是 toggle）。 */
function toggleSearch(): void {
  if (showSearch.value) closeSearch()
  else openSearch()
}

function closeSearch(): void {
  showSearch.value = false
  searchQuery.value = ''
  searchHits.value = []
  searchLoading.value = false
}

/**
 * 搜索栏头部那颗折叠按钮（和成员栏的折叠按钮同一颗）：把右栏整列收起来。
 * 搜索占着右栏时先关掉搜索，再把「右栏折叠」这个状态置上——列宽 296 → 0，
 * 和点成员栏那颗折叠按钮的过渡完全一样。
 */
function collapseSearch(): void {
  closeSearch()
  setMemberPanelCollapsed(true)
}

/**
 * 选中一条命中：切频道 → 关抽屉 → 滚动到那条消息并闪一下。
 *
 * 高亮不走 store（以前有个 `messageUi.highlightId`，写了没人读，已删）而是
 * 直接改 DOM：用 `data-message-id` 属性定位，加/摘 `chat-row--flash` /
 * `system-row--flash`（class 由 MessageRow 自己的 scoped 样式定义）。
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

/*
 * ─────────────── 返回手势 / 返回键 ───────────────
 *
 * Android 的返回手势与浏览器的返回键走的是 **WebView 历史栈**，不认识这里的
 * `ref`。每打开一层覆盖层就往历史里压一个哨兵条目，返回时弹掉它并关掉对应
 * 的那一层——详见 composables/useBackLayer.ts 顶部。
 *
 * 挂载顺序无所谓：栈按"实际打开顺序"入栈，不按这里的书写顺序。
 *
 * 为什么把「聊天页」也接上：从会话列表进聊天页是这个应用里最常见的一次
 * 前进，返回手势却不生效的话，用户只能去点左上角那个小箭头——而 Android
 * 用户的第一反应一定是划一下。
 */
useBackLayer(showSettings, () => {
  showSettings.value = false
})
useBackLayer(showSearch, () => {
  closeSearch()
})
useBackLayer(showNewChannel, () => {
  showNewChannel.value = false
})
useBackLayer(mobileChannelSettingsOpen, () => {
  mobileChannelSettingsOpen.value = false
})
useBackLayer(editOpen, () => {
  closeEditor()
})
useBackLayer(threadOpen, () => {
  closeThread()
})
useBackLayer(membersOpen, () => {
  membersOpen.value = false
})
useBackLayer(mobileChatOpen, () => {
  mobileChatOpen.value = false
})

/*
 * 底栏的「非会话」标签 → 返回手势回会话页。
 *
 * ## 为什么是**一个** back layer，而不是每个标签各一个
 *
 * 曾经给账号页、设置页各挂了一个 `useBackLayer`。结果是：从 A 切到 B 时，
 * A 的开关 true→false 触发 `history.back()`（**异步**），B 的 false→true
 * 紧接着 `history.pushState`（**同步**）。等 back 的 popstate 回来，栈顶已经
 * 变成了刚压进去的 B —— 于是它把 B 也关掉，界面落在会话页。
 * 实测：设置 → 账号 会落到「会话」；账号 → 设置 会原地不动。
 *
 * 把"是否在非会话标签"当成**一个**层：在组织 / 账号 / 设置之间切换时层保持
 * 打开，不会触发 back+push 的竞态。返回手势从任一非会话标签回到会话页。
 *
 * 包里带上 `isMobile`：桌面端 tab 没有意义，不能因为留着 `mobileTab='account'`
 * 就往历史里压条目（桌面端按 Alt+← 会莫名其妙退一步）。
 */
const nonChatTabOpen = computed(() => isMobile.value && mobileTab.value !== 'chats')
useBackLayer(nonChatTabOpen, () => {
  mobileTab.value = 'chats'
})

/*
 * 组织管理页（手机端）的逐层返回。
 *
 * 那一页是「页面栈」而不是一个布尔开关（列表 → 团队详情 → 选择器 → …），
 * 栈放在 stores/orgNav.ts；这里给每一层登记一个「深度 ≥ k」的开关，于是
 * 每 push 一层就多一个历史条目，返回手势逐层退。
 *
 * 为什么登记在 AppShell 而不在 OrgBoard / OrgManagePage 里：那两个组件在切换
 * 底栏时会**卸载**（MobileShell 里是 v-else-if），而 useBackLayer 的条目在
 * 模块级栈里——组件一卸载，watcher 停了，条目就留在栈里没人收。AppShell 从不卸载。
 */
useBackLayer(
  computed(() => orgStack.value.length >= 1),
  () => {
    orgStack.value = orgStack.value.slice(0, 0)
  },
)
useBackLayer(
  computed(() => orgStack.value.length >= 2),
  () => {
    orgStack.value = orgStack.value.slice(0, 1)
  },
)
useBackLayer(
  computed(() => orgStack.value.length >= 3),
  () => {
    orgStack.value = orgStack.value.slice(0, 2)
  },
)

/*
 * 切走「组织」标签时把组织管理页的栈清掉（逐层清，历史才跟着一层层退）。
 *
 * 不清的话：切到设置页后按返回，退掉的是组织那一层的历史条目（界面上什么
 * 都没变），要再按一次才回到会话页——多一次「空按」。
 */
watch(mobileTab, tab => {
  if (tab !== 'org' && orgStack.value.length > 0) void unwindOrgTo(0)
})

onMounted(() => {
  // 主界面挂载期间把 <html> 标成 .et-shell：文档级不许滚（见 app.scss）。
  // 主界面的滚动都在内部容器里；body 上的 overflow-x:hidden 会把 overflow-y
  // 算成 auto，哪怕只溢出几像素，整页也能上下滑（macOS 上还会整页回弹）。
  document.documentElement.classList.add('et-shell')
  mobileQuery.addEventListener('change', syncMobile)
  if (macOverlayTitlebar) {
    syncMacFullscreen()
    window.addEventListener('resize', handleWindowResize)
  }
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
  // 卸掉外壳（退出登录 / 切工作区）就交还文档滚动：登录页仍要能纵向滚。
  document.documentElement.classList.remove('et-shell')
  mobileQuery.removeEventListener('change', syncMobile)
  window.removeEventListener('resize', handleWindowResize)
  if (fullscreenTimer !== null) {
    clearTimeout(fullscreenTimer)
    fullscreenTimer = null
  }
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
  <div class="shell" :class="{ 'shell--titlebar-inset': macOverlayTitlebar && !macFullscreen }">
    <!--
      顶栏只在「桌面」或「移动端聊天页」出现。

      移动端主页（会话列表 / 账号）自己有一条页头（工作区头像 + 名称 + 搜索），
      语义与这条不同：那条的标题是"我在哪个工作区"，这条的标题是"我在哪个
      频道"。共用一条会让两页看起来像同一个地方，而它们不是。

      data-tauri-drag-region：macOS 的 Overlay 标题栏没有原生标题栏可拖，得由
      网页自己标出来（"deep" = 整条顶栏都能拖，按钮等可点击元素自动豁免；
      双击 = 系统惯例的最大化/还原，见 Tauri 注入的 drag.js）。Windows / Linux
      的窗口有原生标题栏，不标。
    -->
    <header
      v-show="!isMobile || mobileChatOpen"
      class="shell__top"
      :data-tauri-drag-region="macOverlayTitlebar ? 'deep' : undefined"
    >
      <!--
        移动端聊天页的返回。桌面端不渲染（三栏常驻，没有"上一页"）。
        44px 命中区——这是手机上最常点的按钮。
      -->
      <NeumorphismButton
        v-if="isMobile"
        class="shell__back"
        variant="ghost"
        shape="square"
        :size="44"
        title="返回会话列表"
        aria-label="返回会话列表"
        @click="backToChats"
      >
        <NeumorphismIcon name="arrow-left" size="sm" />
      </NeumorphismButton>

      <div class="shell__brand">
        <span class="shell__brand-name">EchoTeam</span>
        <span class="shell__brand-sub">Agent 是一等成员</span>
      </div>
      <div class="shell__channel">
        <span class="shell__channel-name">{{ docsOpen ? '文档中心' : title }}</span>
        <span v-if="!docsOpen && currentChannel?.topic" class="shell__channel-topic">
          {{ currentChannel.topic }}
        </span>
      </div>
      <span class="shell__spacer" />
      <!-- 移动端：频道设置（桌面端在侧栏每一行的齿轮上；手机没有侧栏） -->
      <NeumorphismButton
        v-if="isMobile && currentChannel"
        class="shell__channel-settings"
        variant="ghost"
        shape="square"
        :size="40"
        title="频道设置"
        aria-label="打开频道设置"
        @click="mobileChannelSettingsOpen = true"
      >
        <NeumorphismIcon name="gear" size="sm" />
      </NeumorphismButton>
      <!--
        通话入口：只有在频道里且没有正在进行时的通话时才显示，
        避免出现"点了没反应"（store 会拒绝第二通）。

        移动端隐藏：AndroidManifest 目前只申请了 INTERNET，没有 RECORD_AUDIO /
        CAMERA，WebView 的 getUserMedia 会被系统直接拒。摆一个必然失败的按钮
        比不摆更糟。要开移动端通话，得同时补 Manifest 权限 + WebView 的
        onPermissionRequest 授权回调，那是另一件事。
      -->
      <NeumorphismButton
        v-if="!docsOpen && currentChannel && callState.current === null"
        class="shell__call"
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
        v-if="!docsOpen && currentChannel && callState.current === null"
        class="shell__call"
        variant="ghost"
        shape="square"
        :size="32"
        title="发起视频通话"
        aria-label="发起视频通话"
        @click="startVideoCall"
      >
        视频
      </NeumorphismButton>
      <!--
        移动端：搜索入口留在顶栏（桌面端是内容区右上角的竖排工具条 .shell__rail）。
        手机上没有成员栏可折叠，那颗 40px 的成员抽屉按钮在下面（conn 之后）。
      -->
      <NeumorphismButton
        v-if="isMobile"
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
      <ConnectionBadge class="shell__conn" :state="connection" />
      <!-- 移动端聊天页：打开成员列表。桌面端三栏常驻，不需要这个入口。 -->
      <NeumorphismButton
        v-if="isMobile"
        class="shell__members-toggle"
        variant="ghost"
        shape="square"
        :size="40"
        title="成员"
        aria-label="打开成员列表"
        @click="membersOpen = true"
      >
        <NeumorphismIcon name="users" size="sm" />
      </NeumorphismButton>
    </header>

    <!--
      更新提示放在**全局层**而不是消息区内。
      原因：移动端主页是 MobileShell（会话列表 / 账号页），消息区被 v-show
      隐藏——提示条若挂在里面，Android 用户在主页永远看不到"有新版本"。
      语义上也更对：更新是应用级事件，不是某个频道的事件。
      不自动消失（用户没做决定之前一直在），见 UpdateBanner 顶部说明。
    -->
    <UpdateBanner v-if="updateState.phase !== 'idle'" class="shell__update" />

    <div
      class="shell__body"
      :class="{
        'shell__body--members-collapsed': !isMobile && memberPanelCollapsed,
        'shell__body--search-open': !isMobile && showSearch,
      }"
    >
      <!-- 桌面三栏：整组只在非移动端渲染。移动端它们由 MobileShell 与聊天页替代。 -->
      <ChannelSidebar
        :docs-active="docsOpen"
        :leave-docs="leaveDocs"
        @open-docs="openDocs"
        v-if="!isMobile"
        @new-channel="startConversation"
        @channel-created="handleChannelCreated"
        @search="openSearch"
        @open-settings="showSettings = true"
      />

      <!--
        移动端：会话列表页 / 账号页。
        与下面的 <main> 是**互斥**的两页，用 v-if 切换而不是叠加。
      -->
      <MobileShell
        v-if="!docsOpen && isMobile && !mobileChatOpen"
        :tab="mobileTab"
        @update:tab="mobileTab = $event"
        @open-channel="openMobileChannel"
        @search="openSearch"
        @new-channel="startConversation"
      />

      <!--
        消息区：桌面是网格的中间列，移动端是聊天页整屏。

        用 v-show 而不是 v-if 让它一直挂载：从聊天返回列表再进来时，消息列表
        的滚动位置、已加载历史、输入框草稿都还在原地。v-if 会把这些全部丢弃，
        用户回来看到的是"跳回最新一条"（甚至要重新拉历史）。
      -->
      <main v-if="docsOpen" class="shell__docs" aria-label="文档中心">
        <DocSpaceModal
          :key="orgTeam?.id"
          ref="docsPage"
          v-model="docsOpen"
          inline
          :team-id="orgTeam?.id ?? null"
          :team-name="orgTeam?.name ?? session.workspace?.name"
        />
      </main>
      <main
        v-show="!docsOpen && (!isMobile || mobileChatOpen)"
        ref="mainRef"
        class="shell__main"
        :class="{ 'shell__main--mobile': isMobile }"
      >
        <!--
          主栏的左列：banner / 审批 / 消息流 / 输入区（原来直接挂在 <main> 上）。
          拆出来是为了给桌面端的竖排工具条 .shell__rail 让出一条固定的窄列——
          工具条不压在消息上，滚动条也不会被它盖住。
        -->
        <div class="shell__main-col">
          <NeumorphismAlert
            v-if="banner"
            class="shell__banner"
            :type="banner.type"
            :title="banner.title"
            :message="banner.message"
            closable
            @close="banner = null"
          />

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
              description="还没有可用的频道。点左下角「组织管理」或左上角「＋」新建一个频道，然后 @ 一下 Agent。"
              :size="110"
            />
          </div>
        </div>

        <!--
          桌面端：主栏最右端的竖排工具条（搜索 / 成员栏开关）。
          独立于顶栏、独立成列：两颗按钮上下排列，占一条 44px 的窄列（按钮 32 +
          右侧 12 呼吸），不随消息滚动，也不压住消息内容。
          移动端不渲染（那两颗在顶栏里，见 <header>）。
        -->
        <div
          v-if="!isMobile"
          class="shell__rail"
          role="toolbar"
          aria-label="搜索与成员栏"
          aria-orientation="vertical"
        >
          <!-- `pressed` 表示「右栏当前显示的是搜索」（和 👥 的 aria-pressed 同一套）。 -->
          <NeumorphismButton
            class="shell__search-toggle"
            variant="ghost"
            shape="square"
            :size="32"
            :pressed="showSearch"
            :title="showSearch ? '关闭搜索' : '搜索消息'"
            :aria-label="showSearch ? '关闭搜索' : '搜索消息'"
            @click="toggleSearch"
          >
            <NeumorphismIcon name="search" size="sm" />
          </NeumorphismButton>
          <!-- `pressed` 表示「成员栏当前是否展开」（aria-pressed 也跟着走）。 -->
          <NeumorphismButton
            class="shell__members-toggle"
            variant="ghost"
            shape="square"
            :size="32"
            :pressed="!memberPanelCollapsed"
            :title="memberPanelCollapsed ? '展开成员栏' : '折叠成员栏'"
            :aria-label="memberPanelCollapsed ? '展开成员栏' : '折叠成员栏'"
            @click="toggleMemberPanel"
          >
            <NeumorphismIcon name="users" size="sm" />
          </NeumorphismButton>
        </div>
      </main>

      <!--
        桌面端右栏：搜索打开时这一列显示搜索结果，否则显示成员面板。
        两者共用同一列、同一个宽度（--et-members-col：296 / 中间档 240）和同一条
        `grid-template-columns 0.2s ease`（内容让位、没有遮罩）；搜索栏头部的
        折叠按钮也是和成员栏那一颗一样的（chevrons-right，26px）。
      -->
      <aside v-if="!isMobile && showSearch" class="search-col" aria-label="搜索消息">
        <header class="search-col__head">
          <span class="search-col__title">搜索</span>
          <span class="search-col__spacer" />
          <!--
            和成员栏头部那颗折叠按钮（MemberPanel 的 .member-panel__collapse）一模一样：
            同 26px ghost square、同 chevrons-right 图标、同位置（header 最右）。
            点了把右栏整列收起来（并关掉搜索）——和折叠成员栏的动画/结果完全相同。
          -->
          <NeumorphismButton
            class="search-col__collapse"
            variant="ghost"
            shape="square"
            :size="26"
            title="折叠搜索栏"
            aria-label="折叠搜索栏"
            @click="collapseSearch"
          >
            <NeumorphismIcon name="chevrons-right" size="xs" />
          </NeumorphismButton>
        </header>
        <div class="search-col__body">
          <SearchPanel
            :hits="searchHits"
            :loading="searchLoading"
            :query="searchQuery"
            :member-names="memberNames"
            :channel-name="searchScopeName"
            @update:query="(value: string) => (searchQuery = value)"
            @select="onSearchSelect"
            @close="closeSearch"
          />
        </div>
      </aside>

      <MemberPanel
        @direct-message="directMessage"
        @collapse="setMemberPanelCollapsed(true)"
        v-else-if="!isMobile && !docsOpen"
        class="member-panel"
        :class="{ 'is-open': membersOpen }"
        :channel="currentChannel"
        collapsible
      />

      <!--
        移动端聊天页的成员抽屉。
        与桌面端同一份 MemberPanel 实例：它内部（分组、在线状态、管理入口）
        本来就是响应式的，唯一的问题是并排时放不下。移动端让它脱离网格流、
        从右侧滑入。
      -->
      <MemberPanel
        @direct-message="directMessage"
        v-if="isMobile"
        class="member-panel"
        :class="{ 'is-open': membersOpen }"
        :channel="currentChannel"
      />
    </div>

    <!--
      移动端抽屉遮罩。桌面端恒为 display:none（结构不变，只是不可见）。

      为什么用"点遮罩关闭"而不是给抽屉加关闭按钮：手机上抽屉几乎占满屏宽，
      角上再放一个 × 会和侧栏里本来就有的设置/退出按钮抢位置；点空白处关闭
      是原生 App 的手感，也给整个可见区域留了关闭命中的余地。
    -->
    <div
      class="shell__backdrop"
      :class="{ 'shell__backdrop--show': membersOpen }"
      aria-hidden="true"
      @click="membersOpen = false"
    />

    <NewChannelModal
      v-model="showNewChannel"
      :initial-kind="initialKind"
      :initial-team-id="initialTeamId"
      @created="handleChannelCreated"
    />

    <!-- 移动端频道设置（桌面端那份挂在 ChannelSidebar） -->
    <ChannelSettingsModal
      v-if="isMobile"
      :model-value="mobileChannelSettingsOpen"
      :channel="currentChannel"
      @update:model-value="(value: boolean) => (mobileChannelSettingsOpen = value)"
    />

    <!--
      搜索（移动端）：抽屉从右侧滑入（桌面端是右栏那一列 .search-col，见 .shell__body）。
      输入去抖 300ms，选中后切频道并高亮。
      destroy-on-close：每次打开重新挂 SearchPanel，输入框的自动聚焦才会重新跑。
    -->
    <NeumorphismDrawer
      v-if="isMobile"
      v-model="showSearch"
      title="搜索消息"
      position="right"
      :width="460"
      destroy-on-close
      @close="closeSearch"
    >
      <SearchPanel
        :hits="searchHits"
        :loading="searchLoading"
        :query="searchQuery"
        :member-names="memberNames"
        :channel-name="searchScopeName"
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

    <!-- 开发辅助工具：截图悬浮球（开关在设置 → 开发辅助工具；Teleport 到 body） -->
    <DevFloatBall />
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

/*
 * macOS 的 Overlay 标题栏：红绿灯浮在网页左上角，顶栏左侧让出那块横向空位
 * （--et-titlebar-inset，见 app.scss）。全屏时 macOS 连按钮一起藏起来，这个
 * 类会被摘掉（见 script 的 macFullscreen）。只多让一段左内边距——高度、下边框、
 * 三栏对齐线原样不动。
 */
.shell--titlebar-inset .shell__top {
  padding-left: var(--et-titlebar-inset);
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

/*
 * 主栏最右端的竖排工具条（桌面端：搜索 / 成员栏开关）。
 *
 * 不进顶栏，也不浮在消息上：它是 .shell__main（flex row）里的独立一列，
 * 只占自己的 44px（按钮 32 + 右侧 12 呼吸 = --et-pad-panel）——消息列
 * 让出这条窄列，滚动条、气泡都不会被它盖住。
 * 两颗按钮上下排列（纵向），间距 --et-gap-block（12）：它们是两件独立
 * 的事，不是分段控件，所以不贴在一起。
 * 顶部留 12（--et-pad-panel），与消息列的第一条内容线齐平。
 */
.shell__rail {
  flex: none;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--et-gap-block);
  padding: var(--et-pad-panel) var(--et-pad-panel) 0 0;
}

.shell__docs {
  grid-column: 2 / -1;
  display: flex;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  @media (max-width: 768px) { grid-column: 1 / -1; flex: 1; }
}

.shell__body {
  flex: 1;
  min-height: 0;
  display: grid;
  /*
   * 第三列（右栏）的宽度单独提成一个变量：折叠时把它收成 0 即可
   * （见 .shell__body--members-collapsed）。中间档媒体查询只改这个变量，
   * 两档的折叠逻辑共用同一处，不用各写一遍 grid-template-columns。
   *
   * `--et-members-col` 是右栏的**基准宽度**（成员栏 / 搜索栏共用，用户明确要
   * 两者一样宽）：≥1101px 296，中间档 240（见媒体查询）。
   * `--et-side-col` 是「右栏现在实际多宽」：折叠 = 0，平时 = 基准宽度，
   * 搜索打开 = 基准宽度（哪怕成员栏是折叠的也展开成同一宽度）。
   * 共用一个宽度变量 → 伸缩动画走的是同一条 `grid-template-columns 0.2s ease`，
   * 点 🔍 和点 👥 的展开效果完全一样（内容让位、没有遮罩）。
   */
  --et-members-col: 296px;
  --et-side-col: var(--et-members-col);
  grid-template-columns: 264px minmax(0, 1fr) var(--et-side-col);
  transition: grid-template-columns 0.2s ease;
}

/*
 * 折叠右栏：第三列收成 0，消息区自然变宽。
 *
 * 面板要 `display: none` 而不是只靠列宽 0：它自带 padding 与 border-left，
 * 0 宽的一格里那些东西照样会溢到消息区上。
 *
 * 只动 `--et-side-col`、不清零 `--et-members-col`：基准宽度留着，搜索打开
 * （见下一条）还要用它把列撑回同一宽度。
 * 选择器带上 `.shell__body` 是为了压过中间档媒体查询里的 `--et-members-col`
 * ——媒体查询不增加特异性，靠源码顺序赢太脆。
 */
.shell__body.shell__body--members-collapsed {
  --et-side-col: 0px;
}

.shell__body.shell__body--members-collapsed :deep(.member-panel) {
  display: none;
}

/*
 * 搜索打开：右栏换成搜索列，宽度 = 成员栏的基准宽度（296 / 中间档 240）。
 * 必须写在 --members-collapsed 之后：同特异性下靠顺序压过它（成员栏折叠着也展开）。
 */
.shell__body.shell__body--search-open {
  --et-side-col: var(--et-members-col);
}

/*
 * 右栏里的搜索列（桌面端）：和 .member-panel 同一套外框——同底色、同左侧
 * 分隔线、同 8/12 内边距，头部同样占 --et-header-height（与顶栏、左栏对齐）。
 */
.search-col {
  display: flex;
  flex-direction: column;
  min-height: 0;
  padding: 0 var(--et-pad-row) var(--et-pad-panel);
  gap: var(--et-gap-block);
  background-color: var(--nm-surface-color);
  border-left: 1px solid var(--nm-shadow-dark);
  box-shadow: -1px 0 0 var(--nm-shadow-light);
  overflow: hidden;
}

.search-col__head {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  flex: none;
  height: var(--et-header-height);
  padding: 0 var(--et-pad-gutter);
}

.search-col__title {
  font-size: var(--nm-font-lg);
  font-weight: 700;
  color: var(--nm-text-primary);
}

.search-col__spacer {
  flex: 1;
}

/*
 * 滚动由里面的 `.search-panel__body` 管；这里不裁（overflow: visible）——
 * 搜索框聚焦时 3px 的主色 ring 会画到输入框外面，裁了就会只剩底边一条线。
 * 左右各有 4px（--et-pad-gutter）的内边距正好放下这 3px。
 */
.search-col__body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: 0 var(--et-pad-gutter);
  overflow: visible;
}

/*
 * `--et-content-max`：宽屏下消息列的最大宽度。
 *
 * 1920 的窗口里消息区有 1360px（2560 时 2000px）——一行排到 90+ 个汉字，读起来
 * 眼睛要来回扫，气泡也在左右两端各自贴边、中间空出一大片。定一个上限并居中，
 * 是 IM 界面（Slack / Discord 同款做法）的常规处理。
 *
 * 放在 .shell__main 上而不是 app.scss：它只约束"消息列"这一个语义，是主栏的
 * 局部规则；设成全局变量会让别的组件也以为自己该限宽。
 */
.shell__main {
  --et-content-max: 1000px;

  display: flex;
  flex-direction: row;
  min-height: 0;
  min-width: 0;
  /*
   * 主栏是一整块「凹陷井」：底色与内阴影画在主栏自己身上，而不是消息滚动
   * 容器上（原来是 .message-list__scroll）。井底因此一直铺到窗口底边——
   * 输入区不再另起一块底色，它直接坐在这片井面上，背景与消息区相连。
   */
  background-color: var(--nm-chat-tray-bg);
  // 凹陷滚动井：与新拟态的凸起气泡 / 输入框形成"内容在井里"的层次
  box-shadow:
    inset 2px 2px 6px var(--nm-shadow-dark),
    inset -1px -1px 4px var(--nm-shadow-light);
}

/*
 * 主栏的左列（占满余下宽度）：banner / 审批 / 消息流 / 输入区。
 * 它自己仍是竖向 flex——和拆出 .shell__rail 之前的 .shell__main 一模一样。
 */
.shell__main-col {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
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

/*
 * 移动端主页时顶栏是隐藏的（v-show），提示条就顶到了屏幕最上沿——
 * 有刘海的机器上会被压住。这里补一次安全区。
 */
@media (max-width: 768px) {
  .shell__update {
    margin-top: max(var(--et-gap-inline), env(safe-area-inset-top, 0px));
  }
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

/*
 * 宽屏：把系统消息区也收进同一条内容列。
 *
 * 阈值 1584 = 264(左栏) + 296(右栏) + 1000(内容上限) + 2×12(内边距)。到这个宽度
 * 消息列才真正开始被 `--et-content-max` 截住——上面那三条若还铺满 1360px，就会
 * 和已经收窄的消息列错开一条边。
 */
@media (min-width: 1584px) {
  .shell__banner,
  .shell__update,
  .shell__approvals {
    max-width: var(--et-content-max);
    margin-inline: auto;
  }
}


/* ═══════════════════════════════════════════════════════════════════
   响应式

   三档，按"还剩多少横向空间"分：
     ≥ 1101px        264 / 1fr / 296     桌面
     769–1100px      208 / 1fr / 240     平板竖屏、笔记本半屏
     ≤ 768px         页面式导航           手机（结构由 MobileShell 接管）

   判据是**视口宽度**而不是 `pointer: coarse`：平板横屏有触屏但三栏放得下；
   桌面浏览器把窗口拖到 400px 时三栏同样是坏的。结构该不该变取决于横向空间，
   与输入设备无关。触屏最小命中尺寸是另一件事，用 pointer: coarse 单独管
   （见 ChannelSidebar / MessageRow）。
   ═══════════════════════════════════════════════════════════════════ */

/* 遮罩默认不存在。只在移动端 + 成员抽屉打开时由 .shell__backdrop--show 点亮 */
.shell__backdrop {
  display: none;
}

/*
 * 中间档：769–1100px。
 *
 * 这一档如果沿用 264/296 的固定侧栏，769px 宽时消息区只剩 209px——比手机
 * 单栏还窄，等于"三栏放不下还硬放"。两侧栏各收 56px 之后消息区回到 321px。
 * 取舍是"先把消息区保住，侧栏内容稍微紧一点"，因为消息流是主视图。
 */
@media (min-width: 769px) and (max-width: 1100px) {
  .shell__body {
    --et-members-col: 240px;
    grid-template-columns: 208px minmax(0, 1fr) var(--et-side-col);
  }
}

@media (max-width: 768px) {
  /*
   * 顶栏：刘海安全区补偿。
   *
   * 高度从固定值改成 min-height：`height: 56px` 配上 padding-top 会把内容区
   * 压成 56 - 安全区，在有刘海的机器上（safe-area-top 常见 24–47px）
   * 横向按钮会被压扁。`box-sizing: border-box` 是全局设定，所以必须让
   * 高度跟着安全区一起长。
   */
  .shell__top {
    height: auto;
    min-height: calc(var(--et-header-height) + env(safe-area-inset-top, 0px));
    padding-top: env(safe-area-inset-top, 0px);
    padding-right: max(var(--et-gap-inline), env(safe-area-inset-right, 0px));
    padding-left: max(var(--et-gap-inline), env(safe-area-inset-left, 0px));
    gap: var(--et-gap-inline);
  }

  /* 聊天页顶栏只留：返回 / 频道名 / 搜索 / 成员 */
  .shell__brand,
  .shell__agents,
  .shell__call,
  .shell__channel-topic {
    display: none;
  }

  /* 频道名与品牌之间的分隔线：品牌隐藏后就成了一根悬空的竖线 */
  .shell__channel {
    padding-left: 0;
    border-left: 0;
  }

  .shell__channel-name {
    font-size: var(--nm-font-base);
  }

  /*
   * 连接状态在手机上退化成一个小圆点。
   *
   * 实测：带文字的徽章占 87px，收成圆点后只占 8px，省出 79px。
   * 360px 宽的屏上顶栏的空白（spacer）本来只剩 33px ——频道名稍微长一点
   * （"general" 是 52px，再长两三个字就到顶了）就会被省略号切掉。
   *
   * 取舍依据：频道名是主信息，连接状态是辅助信息。断开时用户照样看得出来
   * （圆点变红 + 呼吸动画），而"实时已连接"这五个字不值得在手机上占 87px。
   * 完整描述保留在 title 上。
   */
  .shell__conn :deep(.conn-badge__text) {
    display: none;
  }

  .shell__conn {
    padding: 0;
    min-width: 0;
  }

  /*
   * 网格只剩一格。
   *
   * 移动端渲染的子元素是二选一的：MobileShell（列表/账号页）或
   * shell__main（聊天页）。两者都必须占满这一格——MobileShell 自己声明了
   * grid-column: 1/-1，主栏在这里补上。
   */
  .shell__body {
    grid-template-columns: minmax(0, 1fr);
  }

  .shell__main--mobile {
    grid-column: 1 / -1;
  }

  /*
   * 成员栏变右侧抽屉。
   *
   * 宽度 min(86vw, 320px)：390px 的手机上算出来 320px，右侧留 70px 露出
   * 遮罩——这 70px 是"点这里可以关掉"的可视提示，抽屉铺满整屏反而不好关。
   *
   * `100dvh`：手机浏览器的 100vh 包含会被地址栏吃掉的那部分，dvh 跟随
   * 可视高度变化（Tauri WebView 无地址栏，两者等价）。
   */
  .shell__body :deep(.member-panel) {
    position: fixed;
    top: 0;
    bottom: 0;
    right: 0;
    z-index: var(--nm-z-overlay);
    width: min(86vw, 320px);
    height: 100dvh;
    /* 抽屉顶部让开刘海、底部让开手势条 */
    padding-top: max(var(--et-pad-panel), env(safe-area-inset-top, 0px));
    padding-bottom: max(var(--et-pad-panel), env(safe-area-inset-bottom, 0px));
    transition: transform 0.26s cubic-bezier(0.32, 0.72, 0, 1);
    will-change: transform;
    transform: translateX(100%);
    visibility: hidden;
    box-shadow: -8px 0 24px rgb(0 0 0 / 18%);
  }

  .shell__body :deep(.member-panel.is-open) {
    transform: translateX(0);
    visibility: visible;
  }

  /* 抽屉打开时主栏不要再滚（否则手指一划，背景在抽屉后面滚） */
  .shell__body:has(:deep(.member-panel.is-open)) {
    touch-action: none;
  }

  /* 遮罩：只在成员抽屉打开时出现 */
  .shell__backdrop--show {
    display: block;
    position: fixed;
    inset: 0;
    z-index: calc(var(--nm-z-overlay) - 1);
    background-color: rgb(0 0 0 / 32%);
    backdrop-filter: blur(1px);
    animation: shell-backdrop-in 0.2s ease;
  }
}

@keyframes shell-backdrop-in {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}

@media (prefers-reduced-motion: reduce) {
  .shell__body {
    transition: none;
  }

  .shell__body :deep(.member-panel) {
    transition: none;
  }

  .shell__backdrop--show {
    animation: none;
  }
}

</style>
