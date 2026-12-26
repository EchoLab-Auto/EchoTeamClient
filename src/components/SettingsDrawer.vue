<script setup lang="ts">
/**
 * 设置抽屉（M3 + M4）：工作区 / 审计 / Webhook / 通知 / 加密身份。
 *
 * 为什么是抽屉而不是独立页面：这些操作都是"看一眼、改一下"的旁路配置，
 * 用户不想为此离开当前频道（消息滚动位置、正在输入的内容都会丢）。抽屉从右侧
 * 滑出，背景仍是当前会话，关掉就回到原位。
 *
 * 数据加载策略：**按 Tab 懒加载**。审计与 Webhook 都需要管理员权限，大多数人
 * 打开抽屉只是切换工作区；一进来就把 5 个接口全打一遍既慢又容易刷出 403 噪音。
 *
 * 审计面板用的是他人提供的 `AuditPanel.vue`（约定接口：entries / loading /
 * actionFilter / hasMore + update:actionFilter / load-more / refresh）：
 * 它只管画和 emit，取数与游标留在 audit store，这样一个抽屉和一个全局面板
 * 可以共用同一份缓存与分页状态。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  NeumorphismAlert,
  NeumorphismAvatar,
  NeumorphismButton,
  NeumorphismCheckbox,
  NeumorphismDrawer,
  NeumorphismIcon,
  NeumorphismInput,
  NeumorphismModal,
  NeumorphismSwitch,
  NeumorphismTabs,
  useToast,
} from '@echolab-auto/ui-frame'
import type { TabItem } from '@echolab-auto/ui-frame'
import * as http from '../api/http'
import { errorMessage } from '../api/http'
import { appVersion, apply as applyUpdate, checkNow as checkUpdateNow, update as updateStore } from '../stores/update'
import {
  isShell as desktopNotifyAvailable,
  notifyState,
  sendTest as sendTestNotification,
  setEnabled as setDesktopNotifyEnabled,
} from '../stores/desktop-notify'
import type { AttachmentBlock, WorkspaceMembership } from '../api/types'
import { realtime } from '../api/ws'
import { currentChannel } from '../stores/channels'
import { addLocalMessage, markSendFailed, newClientMsgId } from '../stores/messages'
import {
  captureToGallery,
  clearShots,
  devToolsState,
  loadShots,
  removeShot,
  setBallEnabled,
  shotGallery,
  type Shot,
} from '../stores/devTools'
import { ensureIdentity, isSupported as e2eeSupported, publicKeyB64 } from '../crypto/e2ee'
import {
  auditState,
  load as loadAudit,
  refresh as refreshAudit,
  setActionFilter,
} from '../stores/audit'
import {
  isSupported as pushIsSupported,
  loadStatus as loadPushStatus,
  pushState,
  subscribe as subscribePush,
  unsubscribe as unsubscribePush,
  unsupportedReason,
} from '../stores/push'
import { session } from '../stores/session'
import {
  create as createWebhook,
  list as loadWebhooks,
  webhooksState,
  remove as removeWebhook,
  toggle as toggleWebhook,
} from '../stores/webhooks'
import {
  canManage,
  load as loadWorkspaces,
  switchTo,
  workspaceState,
} from '../stores/workspace'
import { formatFullTime, initialsOf } from '../utils/format'
import { writeClipboardText } from '../utils/clipboard'
import AuditPanel from './AuditPanel.vue'
import NewWorkspaceModal from './NewWorkspaceModal.vue'
import UpdateDiagnostics from './UpdateDiagnostics.vue'

/**
 * 两种形态共用这一个组件：
 *
 * - **抽屉**（桌面）：`modelValue` 控制开合，外壳是 `NeumorphismDrawer`
 * - **页面**（移动端）：`inline` 为真，外壳换成一张 `.page` —— 手机上
 *   「设置」是底部一级菜单的第 4 项，点它应该换页（底下那条底栏也还在），
 *   而不是弹一个盖住全屏、要靠遮罩关掉的抽屉。
 *
 * 内容原封不动（6 个标签页、懒加载、所有接口调用）——两者只是外壳不同。
 */
const props = defineProps<{ modelValue?: boolean; inline?: boolean }>()

const emit = defineEmits<{ (e: 'update:modelValue', value: boolean): void }>()

const toast = useToast({ maxCount: 4 })

const open = computed({
  get: () => props.modelValue === true,
  set: value => emit('update:modelValue', value),
})

/**
 * 是否处于「已激活」状态：抽屉看 modelValue，页面模式恒定激活。
 * 懒加载的三个 watch 都挂在它上面（见下）。
 */
const active = computed(() => props.inline === true || props.modelValue === true)

/**
 * 动态外壳的 props。
 *
 * 用 `:is` 在 `div` 与 `NeumorphismDrawer` 之间切换、v-bind 一个对象：
 * 同内容两种外壳，最省事的写法。不能把内容抽成子组件——它会连带把
 * 400 多行状态一起搬走（工作区/审计/Webhook/通知/身份/关于全在这一份
 * script 里）。
 */
const shellBind = computed<Record<string, unknown>>(() =>
  props.inline === true
    ? { class: 'page settings-page' }
    : {
        modelValue: open.value,
        'onUpdate:modelValue': (value: boolean) => {
          open.value = value
        },
        title: '设置',
        position: 'right',
        width: 420,
      }
)

// ─────────────────────────── Tab 定义 ───────────────────────────

const TABS: TabItem[] = [
  { key: 'workspace', label: '工作区' },
  { key: 'audit', label: '审计' },
  { key: 'webhook', label: 'Webhook' },
  { key: 'push', label: '通知' },
  { key: 'identity', label: '加密身份' },
  { key: 'about', label: '关于' },
  { key: 'devtools', label: '开发辅助工具' },
]

const tab = ref('workspace')

// ─────────────────────────── 标签条的两端淡出 ───────────────────────────

/*
 * 标签条是一排可以横向滑动的普通文字（见模板里的 `#tab` 插槽）。
 * 「左右边界淡出」用 `mask-image` 做：滚动条到边缘时，那一侧的内容渐隐。
 *
 * 为什么要在 JS 里算、而不是一律遮：
 * - 只有**那一侧真的有内容被裁掉**才该淡出。否则第一个 / 最后一个标签会被
 *   mask 切掉半边——比不做还难看。
 * - 判定 = scrollLeft > 0（左边还有）与 scrollLeft + clientWidth < scrollWidth
 *   （右边还有）。滚动时实时更新（@scroll.capture 挂在本组件的根上）。
 *
 * 淡出宽度（24px）比标签的水平内边距（16px）宽一点：滑到一半的标签会被
 * 完整地淡掉，而不是切在字中间。
 */
const tabsRef = ref<{ $el?: unknown } | null>(null)
const fadeLeft = ref(false)
const fadeRight = ref(false)

/** 标签条的滚动容器：NeumorphismTabs 根元素里的 .nm-tabs__nav */
function tabsNav(): HTMLElement | null {
  const root = tabsRef.value?.$el
  if (!(root instanceof HTMLElement)) return null
  return root.querySelector<HTMLElement>('.nm-tabs__nav')
}

function updateFade(): void {
  const nav = tabsNav()
  if (nav === null) return
  fadeLeft.value = nav.scrollLeft > 1
  fadeRight.value = nav.scrollLeft + nav.clientWidth < nav.scrollWidth - 1
}

function onTabsScroll(event: Event): void {
  // 捕获阶段会收到页面内所有滚动（比如面板的纵向滚动）——只认标签条那一条
  const target = event.target
  if (target instanceof HTMLElement && target.classList.contains('nm-tabs__nav')) {
    updateFade()
  }
}

/**
 * 把当前激活的标签滚进可视区。
 *
 * 什么时候会不在可视区：`tab` 是组件级状态（关抽屉再开还在），若上次停在
 * 靠右的「关于」，重新打开时滚动位置归零 —— 激活的那个标签就被右边界切掉
 * 了。只在「确实看不到」时动 scrollLeft，不抬手把用户自己滑到的位置推回去。
 */
function revealActive(): void {
  const nav = tabsNav()
  if (nav === null) return
  const el = nav.querySelector<HTMLElement>('.settings-tab--active')
  if (el === null) return
  const left = el.offsetLeft
  const right = left + el.offsetWidth
  if (left < nav.scrollLeft) {
    nav.scrollLeft = left
  } else if (right > nav.scrollLeft + nav.clientWidth) {
    nav.scrollLeft = right - nav.clientWidth
  }
  updateFade()
}

onMounted(() => {
  // 打开抽屉 / 进设置页时，内容才刚渲染出来
  void nextTick(updateFade)
  window.addEventListener('resize', updateFade)
})

onBeforeUnmount(() => {
  window.removeEventListener('resize', updateFade)
})

// ─────────────────────────── 懒加载 ───────────────────────────

function loadTab(key: string): void {
  switch (key) {
    case 'workspace':
      void loadWorkspaces()
      break
    case 'audit':
      // 已经有数据就不重置（翻到第 3 页后切走再切回来，不该跳回顶部）
      if (auditState.entries.length === 0) void loadAudit(true)
      break
    case 'webhook':
      void loadWebhooks()
      break
    case 'push':
      void loadPushStatus()
      break
    case 'identity':
      void loadIdentity()
      break
    case 'devtools':
      void loadShots()
      break
    default:
      break
  }
}

/*
 * 懒加载的触发点。
 *
 * 挂 `active` 而不是 `props.modelValue`：页面模式没有 modelValue（恒为
 * undefined），挂原来的 watch 就永远不加载——页面会是一片空白。
 * `immediate: true` 让页面模式在挂载时立刻取第一个标签的 data。
 */
watch(
  active,
  isActive => {
    if (isActive) {
      loadTab(tab.value)
      // 抽屉是关闭即销毁（v-if）的：重新打开时标签条要重新算一次
      // "能往哪边滚"，并把当前激活的标签滚进可视区
      void nextTick(revealActive)
    }
  },
  { immediate: true }
)

watch(tab, next => {
  if (!active.value) return
  loadTab(next)
})

// ─────────────────────────── 工作区 ───────────────────────────

const newWorkspaceOpen = ref(false)
const switchingId = ref('')
const workspaceActionError = ref('')

const ROLE_LABELS: Record<string, string> = {
  owner: '所有者',
  admin: '管理员',
  member: '成员',
  guest: '访客',
}

const currentRole = computed(() => workspaceState.current?.role ?? 'guest')
const canAdminister = computed(() => currentRole.value === 'owner' || currentRole.value === 'admin')

async function onSwitchWorkspace(membership: WorkspaceMembership): Promise<void> {
  if (switchingId.value !== '') return
  workspaceActionError.value = ''
  switchingId.value = membership.workspace.id
  try {
    // 成功的话整页会刷新，这一行之后不会继续执行
    await switchTo(membership.workspace.id)
  } catch (cause) {
    workspaceActionError.value = errorMessage(cause)
  } finally {
    switchingId.value = ''
  }
}

function onWorkspaceCreated(): void {
  workspaceState.error = null
  // 列表已由 store 里的 create() 重新拉过；这里只需要把抽屉留在原处等用户点切换
  loadTab('workspace')
}

// ─────────────────────────── 审计 ───────────────────────────

/**
 * AuditPanel 的筛选/翻页/刷新全是 emit，游标与请求由本组件的 store 持有
 * （审计数据可能同时被设置抽屉与全局面板消费，缓存不该塞进展示组件）。
 */
function onActionFilter(value: string): void {
  void setActionFilter(value)
}

function onLoadMoreAudit(): void {
  void loadAudit(false)
}

function onRefreshAudit(): void {
  void refreshAudit()
}

// ─────────────────────────── Webhook ───────────────────────────

const WEBHOOK_EVENT_OPTIONS = [
  { value: '*', label: '全部事件' },
  { value: 'message', label: '消息' },
  { value: 'channel', label: '频道' },
  { value: 'member', label: '成员' },
  { value: 'approval', label: '审批' },
]

const webhookUrl = ref('')
const webhookEvents = ref<string[]>(['*'])
const webhookError = ref('')
const webhookBusyId = ref('')

function eventLabel(value: string): string {
  const hit = WEBHOOK_EVENT_OPTIONS.find(option => option.value === value)
  return hit === undefined ? value : hit.label
}

function toggleWebhookEvent(value: string, checked: boolean): void {
  if (value === '*') {
    // '*' 与具体事件互斥：服务端按"任一匹配"判断，混选没有额外语义，只会让人困惑
    webhookEvents.value = checked ? ['*'] : []
    return
  }
  const withoutStar = webhookEvents.value.filter(item => item !== '*')
  if (checked) {
    webhookEvents.value = withoutStar.includes(value) ? withoutStar : [...withoutStar, value]
  } else {
    webhookEvents.value = withoutStar.filter(item => item !== value)
  }
}

async function submitWebhook(): Promise<void> {
  webhookError.value = ''
  try {
    await createWebhook(webhookUrl.value, webhookEvents.value)
    webhookUrl.value = ''
    webhookEvents.value = ['*']
    toast.addToast({ message: 'Webhook 已创建', type: 'success' })
  } catch (cause) {
    webhookError.value = errorMessage(cause)
  }
}

async function onToggleWebhook(id: string, enabled: boolean): Promise<void> {
  if (webhookBusyId.value !== '') return
  webhookBusyId.value = id
  try {
    await toggleWebhook(id, enabled)
  } catch {
    // store 已经把服务端 message 写进 webhooksState.error，这里只负责不再抛
  } finally {
    webhookBusyId.value = ''
  }
}

async function onRemoveWebhook(id: string): Promise<void> {
  if (webhookBusyId.value !== '') return
  webhookBusyId.value = id
  try {
    await removeWebhook(id)
  } catch {
    // 同上
  } finally {
    webhookBusyId.value = ''
  }
}

function dismissSecret(): void {
  webhooksState.secret = null
  webhooksState.secretFor = null
}

// ─────────────────────────── 通知 ───────────────────────────

const pushSupportReason = computed(() => unsupportedReason())

// ─────────────────────────── 关于 / 检查更新 ───────────────────────────

/**
 * 自更新是**服务端推送驱动**的：有新版时服务端主动推 `update_available`，
 * 界面顶部冒出提示条。用户在最新版上时那一刻永远不会发生——所以这里必须给
 * 一个能自己按的按钮，否则"更新功能"看起来根本不存在。
 */
const checking = ref(false)
const checkResult = ref('')

/** 更新状态的人话版本（store 里的 phase 是给代码用的）。 */
function updatePhaseLabel(): string {
  switch (updateStore.phase) {
    case 'idle':
      return '已是最新（未发现可用更新）'
    case 'available':
      return `有新版本 ${updateStore.release?.version ?? ''}`
    case 'downloading': {
      const p = updateStore.progress
      return p === null ? '正在下载…' : `正在下载 ${Math.round(p * 100)}%`
    }
    case 'installing':
      return '正在安装…'
    case 'error':
      return '上次更新失败'
    default:
      return '未知'
  }
}

/**
 * 底部那颗按钮：**「检查更新」和「更新」是同一个按钮的两个状态**。
 *
 * `phase === 'available'` 时按钮上写的是「更新」——用户点它就是要更新，不是
 * 再查一遍。之前这里无条件调 `checkUpdateNow()`：于是点了「更新」只是又查
 * 一次，回一句"发现新版本"，什么都没发生。这正是「更新没能完成」最容易被
 * 撞上的形态——尤其在手机上：顶部提示条被设置抽屉盖住，用户只看得见这颗按钮。
 */
/**
 * 底部按钮的文案。
 *
 * `available` 时是「更新」（点它 = 真的装）；下载中/安装中禁用并写明状态——
 * 原来是无条件写「检查更新」，正在下载时那颗按钮还能点，点了又被 checkNow
 * 弹回「正在更新中…」，看起来像"点了没反应"。
 */
const footerActionLabel = computed<string>(() => {
  switch (updateStore.phase) {
    case 'available':
      return '更新'
    case 'downloading':
      return '下载中…'
    case 'installing':
      return '安装中…'
    default:
      return '检查更新'
  }
})

async function onCheckUpdate(): Promise<void> {
  if (checking.value) return
  if (updateStore.phase === 'available') {
    checking.value = true
    try {
      await applyUpdate()
    } finally {
      checking.value = false
    }
    return
  }
  checking.value = true
  checkResult.value = ''
  try {
    const outcome = await checkUpdateNow()
    checkResult.value = outcome.message
  } finally {
    checking.value = false
  }
}

/** 壳里的"发测试通知"：失败信息已经在 notifyState.error 里，这里只需触发。 */
async function onTestDesktopNotify(): Promise<void> {
  await sendTestNotification()
}


const PERMISSION_LABELS: Record<NotificationPermission, string> = {
  granted: '已允许',
  denied: '已拒绝（需在浏览器地址栏的网站设置里手动改回）',
  default: '尚未询问',
}

function permissionLabel(): string {
  return PERMISSION_LABELS[pushState.permission]
}

async function onSubscribePush(): Promise<void> {
  try {
    await subscribePush()
    toast.addToast({ message: '推送订阅成功', type: 'success' })
  } catch {
    // pushState.error 已经带上具体原因（权限被拒 / 非安全上下文 / 服务端未配置）
  }
}

async function onUnsubscribePush(): Promise<void> {
  try {
    await unsubscribePush()
    toast.addToast({ message: '已取消推送订阅', type: 'info' })
  } catch {
    // 同上
  }
}

// ─────────────────────────── 加密身份 ───────────────────────────

const identityPublicKey = ref('')
/** 服务端记录的我的公钥（用于提示"本机与服务端不一致"） */
const identityServerKey = ref('')
const identityError = ref('')
const identityBusy = ref(false)
const identityCryptoSupported = ref(true)
const copiedField = ref('')

const identityInSync = computed(
  () => identityPublicKey.value !== '' && identityPublicKey.value === identityServerKey.value
)

async function loadIdentity(): Promise<void> {
  identityError.value = ''
  copiedField.value = ''
  const me = session.me
  if (me === null) {
    identityError.value = '登录状态已失效，请重新登录'
    return
  }
  identityCryptoSupported.value = await e2eeSupported()
  if (!identityCryptoSupported.value) {
    identityError.value =
      '当前环境不支持 WebCrypto（crypto.subtle 不可用）：E2EE 需要 https 或 localhost，http 的局域网地址不算安全上下文'
    return
  }
  try {
    // 私钥只落在本机 IndexedDB；这里只需要把它对应的公钥导出来展示/上传
    const pair = await ensureIdentity(me.id)
    identityPublicKey.value = await publicKeyB64(pair)
    const identities = await http.listE2eeIdentities()
    identityServerKey.value =
      identities.find(item => item.member_id === me.id)?.public_key ?? ''
  } catch (cause) {
    identityError.value = errorMessage(cause)
  }
}

async function uploadIdentity(): Promise<void> {
  if (identityPublicKey.value === '' || identityBusy.value) return
  identityBusy.value = true
  identityError.value = ''
  try {
    const result = await http.putE2eeIdentity(identityPublicKey.value)
    identityServerKey.value = result.public_key
    toast.addToast({ message: '公钥已上传', type: 'success' })
  } catch (cause) {
    identityError.value = errorMessage(cause)
  } finally {
    identityBusy.value = false
  }
}

async function copyText(text: string, field: string): Promise<void> {
  if (text === '') return
  try {
    await writeClipboardText(text)
    copiedField.value = field
    window.setTimeout(() => {
      if (copiedField.value === field) copiedField.value = ''
    }, 1500)
  } catch (cause) {
    toast.addToast({ message: `复制失败：${errorMessage(cause)}`, type: 'error' })
  }
}

// ─────────────────────────── 开发辅助工具 ───────────────────────────

/*
 * 「开发辅助工具」这一栏做两件事：
 * 1. 截图悬浮球开关（`devToolsState.ballEnabled`，存 localStorage）；
 * 2. 内置图库（IndexedDB，`stores/devTools.ts`）—— 看截图、发到当前频道、删。
 *
 * 截图本身在 `utils/screenshot.ts`：DOM 快照 → PNG，不经系统相册，
 * 所以"不污染用户设备图库"。
 */

const capturing = ref(false)

async function captureNow(): Promise<void> {
  if (capturing.value) return
  capturing.value = true
  try {
    const shot = await captureToGallery()
    if (shot === null) {
      toast.addToast({ message: devToolsState.error || '截图失败', type: 'error' })
      return
    }
    toast.addToast({ message: '已存入内置图库', type: 'success' })
  } finally {
    capturing.value = false
  }
}

function refreshShots(): void {
  void loadShots(true)
}

function clearAllShots(): void {
  void clearShots()
}

/** 正在发送的那张截图的 id（逐张禁用，避免连点发出两条）。 */
const sendingShotId = ref('')
/** 预览中的截图（null = 没开） */
const previewShot = ref<Shot | null>(null)
const previewOpen = computed({
  get: () => previewShot.value !== null,
  set: (value: boolean) => {
    if (!value) previewShot.value = null
  },
})

function shotFileName(shot: Shot): string {
  const date = new Date(shot.createdAt)
  const pad = (value: number): string => (value < 10 ? `0${value}` : String(value))
  return (
    `screenshot-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.png`
  )
}

/** 把图库里的一张截图作为图片消息发到当前频道（与 ComposerBar 的附件发送同一条路）。 */
async function sendShot(shot: Shot): Promise<void> {
  const channel = currentChannel.value
  const me = session.me
  if (channel === null) {
    toast.addToast({ message: '先在左侧选一个频道，再发送截图', type: 'warning' })
    return
  }
  if (me === null) {
    toast.addToast({ message: '登录状态已失效，请重新登录', type: 'error' })
    return
  }
  if (sendingShotId.value !== '') return
  sendingShotId.value = shot.id
  try {
    const file = new File([shot.blob], shotFileName(shot), { type: 'image/png' })
    const result = await http.uploadAttachment(file, channel.id)
    const block: AttachmentBlock = {
      type: 'attachment',
      name: result.attachment.filename,
      url: result.url,
      mime: result.attachment.mime,
      size: result.attachment.size,
    }
    // 只有附件块、没有正文：加密频道也只加密 text 块（见 stores/e2ee.ts），所以原样发
    const clientMsgId = newClientMsgId()
    addLocalMessage({
      channelId: channel.id,
      senderId: me.id,
      text: '',
      blocks: [block],
      clientMsgId,
    })
    const sent = realtime.send({
      type: 'send',
      channel_id: channel.id,
      blocks: [block],
      client_msg_id: clientMsgId,
    })
    if (!sent) {
      markSendFailed(clientMsgId)
      toast.addToast({ message: '实时连接未建立，这条消息没有发出去', type: 'error' })
      return
    }
    toast.addToast({ message: `已发送到「${channel.name}」`, type: 'success' })
    previewShot.value = null
  } catch (cause) {
    toast.addToast({ message: errorMessage(cause), type: 'error' })
  } finally {
    sendingShotId.value = ''
  }
}
</script>

<template>
  <!--
    外壳二选一：
    - `inline`   → `<div class="page settings-page">`（移动端一级页面）
    - 否则       → `NeumorphismDrawer`（桌面右侧抽屉，420px）

    内容完全相同，只有外壳与头部不同。见 shellBind 的说明。
  -->
  <component :is="inline === true ? 'div' : NeumorphismDrawer" v-bind="shellBind">
    <!--
      页面模式的页头：与其它一级页面（会话 / 组织 / 账号）同构——
      左边一个 40px 图标位、右边两行（标题 + 副标题）。
      抽屉模式没有它（抽屉自己有 title 栏）。
    -->
    <header v-if="inline === true" class="page__head settings-page__head">
      <span class="settings-page__badge">
        <NeumorphismIcon name="gear" size="sm" tone="accent" />
      </span>
      <div class="page__head-text">
        <span class="page__head-name">设置</span>
        <span class="page__head-desc">EchoTeam v{{ appVersion }}</span>
      </div>
    </header>

    <!--
      标签条用**普通文字**（不是 NeumorphismTabs 默认的「下凹胶囊」激活态）。

      默认激活态是 `nm-inset` 的内阴影胶囊——6 个中文标签全变成"按下去的按钮块"，
      在顶部横向滑动条里显得很重。这里改成普通标签：激活只换文字颜色 + 一条细
      下划线；滚动条两端用 mask 做淡出，暗示「还能往那边滑」。

      `#tab` 插槽把按钮的渲染接管过来（NeumorphismTabs 提供 `activate`），
      面板 / 键盘 / aria 那套仍然由组件负责。
    -->
    <NeumorphismTabs
      ref="tabsRef"
      v-model="tab"
      :tabs="TABS"
      :size="13"
      class="settings-tabs"
      :class="{
        'settings-tabs--fade-left': fadeLeft,
        'settings-tabs--fade-right': fadeRight,
      }"
      @scroll.capture="onTabsScroll"
    >
      <template #tab="{ tab: item, active, activate }">
        <button
          type="button"
          role="tab"
          class="settings-tab"
          :class="{ 'settings-tab--active': active }"
          :aria-selected="active"
          @click="activate(item.key)"
        >
          {{ item.label }}
        </button>
      </template>

      <!-- ───────────── 工作区 ───────────── -->
      <section v-if="tab === 'workspace'" class="panel">
        <div class="panel__card">
          <div class="panel__row">
            <NeumorphismAvatar
              :initials="initialsOf(workspaceState.current?.workspace.name ?? 'EchoTeam')"
              :size="36"
              shape="rounded"
            />
            <div class="panel__stack">
              <span class="panel__title">
                {{ workspaceState.current?.workspace.name ?? session.workspace?.name ?? '当前工作区' }}
              </span>
              <span class="panel__muted">
                {{ workspaceState.current?.workspace.description || 'Agent 也是一等成员' }}
              </span>
            </div>
          </div>
          <div class="panel__meta">
            <span>角色：{{ ROLE_LABELS[currentRole] ?? currentRole }}</span>
            <span v-if="canManage()">（你是这个工作区的所有者）</span>
            <span class="panel__muted">成员身份 {{ session.me?.username ?? '-' }}</span>
          </div>
        </div>

        <div class="panel__header">
          <span class="panel__label">切换工作区</span>
          <NeumorphismButton
            :size="28"
            variant="ghost"
            :loading="workspaceState.loading"
            @click="loadTab('workspace')"
          >
            刷新
          </NeumorphismButton>
        </div>

        <div class="list">
          <div
            v-for="membership in workspaceState.list"
            :key="membership.workspace.id"
            class="list-item"
            :class="{ 'list-item--active': membership.workspace.id === workspaceState.current?.workspace.id }"
          >
            <NeumorphismAvatar
              :initials="initialsOf(membership.workspace.name)"
              :size="28"
              shape="rounded"
            />
            <div class="list-item__body">
              <span class="list-item__title">{{ membership.workspace.name }}</span>
              <span class="list-item__sub">
                {{ ROLE_LABELS[membership.role] ?? membership.role }} ·
                {{ membership.workspace.description || '无描述' }}
              </span>
            </div>
            <NeumorphismButton
              v-if="membership.workspace.id !== workspaceState.current?.workspace.id"
              :size="28"
              variant="raised"
              :loading="switchingId === membership.workspace.id"
              :disabled="switchingId !== ''"
              @click="onSwitchWorkspace(membership)"
            >
              切换
            </NeumorphismButton>
            <span v-else class="list-item__badge">当前</span>
          </div>
          <p v-if="workspaceState.list.length === 0 && !workspaceState.loading" class="panel__empty">
            还没有可切换的工作区
          </p>
        </div>

        <NeumorphismAlert
          v-if="workspaceState.error || workspaceActionError"
          type="error"
          title="工作区操作失败"
          :message="workspaceActionError || workspaceState.error || ''"
          :closable="false"
        />

        <NeumorphismButton :size="34" variant="primary" @click="newWorkspaceOpen = true">
          新建工作区
        </NeumorphismButton>
        <p class="panel__hint">
          切换工作区会整页刷新：频道、成员、消息都属于某一个工作区，刷新比逐个 store 热替换更不易出错。
        </p>
      </section>

      <!-- ───────────── 审计 ───────────── -->
      <section v-else-if="tab === 'audit'" class="panel">
        <NeumorphismAlert
          v-if="!canAdminister"
          type="warning"
          title="权限提示"
          message="审计日志需要所有者或管理员权限；当前角色请求时会被服务端拒绝。"
          :closable="false"
        />

        <!-- AuditPanel（他人提供）：展示筛选/翻页/刷新，数据与游标由本组件的 audit store 喂 -->
        <AuditPanel
          :entries="auditState.entries"
          :loading="auditState.loading"
          :action-filter="auditState.actionFilter"
          :has-more="auditState.hasMore"
          @update:action-filter="onActionFilter"
          @load-more="onLoadMoreAudit"
          @refresh="onRefreshAudit"
        />

        <NeumorphismAlert
          v-if="auditState.error"
          type="error"
          title="审计加载失败"
          :message="auditState.error"
          :closable="false"
        />
      </section>

      <!-- ───────────── Webhook ───────────── -->
      <section v-else-if="tab === 'webhook'" class="panel">
        <div class="panel__header">
          <span class="panel__label">Webhook</span>
          <NeumorphismButton :size="28" variant="ghost" :loading="webhooksState.loading" @click="loadTab('webhook')">
            刷新
          </NeumorphismButton>
        </div>

        <NeumorphismAlert
          v-if="!canAdminister"
          type="warning"
          title="权限提示"
          message="Webhook 的读写需要所有者或管理员权限；当前角色请求时会被服务端拒绝。"
          :closable="false"
        />

        <div class="list">
          <div v-for="hook in webhooksState.list" :key="hook.id" class="list-item list-item--column">
            <div class="list-item__head">
              <span class="list-item__title list-item__title--mono">{{ hook.url }}</span>
              <NeumorphismSwitch
                :model-value="hook.enabled"
                :size="24"
                :disabled="webhookBusyId !== ''"
                @update:model-value="onToggleWebhook(hook.id, $event)"
              />
            </div>
            <div class="list-item__foot">
              <span class="list-item__sub">
                事件：{{ hook.events.map(eventLabel).join(' / ') || '（未订阅）' }}
                · 密钥 {{ hook.secret }}
              </span>
              <NeumorphismButton
                :size="26"
                variant="ghost"
                :loading="webhookBusyId === hook.id"
                :disabled="webhookBusyId !== ''"
                @click="onRemoveWebhook(hook.id)"
              >
                删除
              </NeumorphismButton>
            </div>
          </div>
          <p v-if="webhooksState.list.length === 0 && !webhooksState.loading" class="panel__empty">
            还没有 Webhook
          </p>
        </div>

        <div class="panel__card">
          <span class="panel__label">新建 Webhook</span>
          <NeumorphismInput
            v-model="webhookUrl"
            label="回调地址"
            placeholder="https://example.com/hooks/echoteam"
            :size="36"
          />
          <div class="chips">
            <span
              v-for="option in WEBHOOK_EVENT_OPTIONS"
              :key="option.value"
              class="chip"
              @click="toggleWebhookEvent(option.value, !webhookEvents.includes(option.value))"
            >
              <NeumorphismCheckbox
                :model-value="webhookEvents.includes(option.value)"
                :size="14"
                @update:model-value="toggleWebhookEvent(option.value, $event)"
              />
              <span>{{ option.label }}</span>
            </span>
          </div>
          <NeumorphismButton
            :size="32"
            variant="primary"
            :loading="webhooksState.creating"
            :disabled="webhooksState.creating"
            @click="submitWebhook"
          >
            创建
          </NeumorphismButton>
        </div>

        <div v-if="webhooksState.secret" class="secret">
          <!-- 明文 secret 只在这里出现一次（列表接口返回的是打码值） -->
          <NeumorphismAlert
            type="success"
            title="签名密钥（只显示这一次）"
            :message="webhooksState.secret"
            closable
            @close="dismissSecret"
          />
          <NeumorphismButton
            :size="26"
            variant="ghost"
            @click="copyText(webhooksState.secret ?? '', 'secret')"
          >
            {{ copiedField === 'secret' ? '已复制' : '复制密钥' }}
          </NeumorphismButton>
          <p class="panel__hint">
            服务端用它签名 <code>X-EchoTeam-Signature</code>；关掉这条提示后列表里只会显示打码值。
          </p>
        </div>

        <NeumorphismAlert
          v-if="webhookError || webhooksState.error"
          type="error"
          title="Webhook 操作失败"
          :message="webhookError || webhooksState.error || ''"
          :closable="false"
        />
      </section>

      <!-- ───────────── 通知 ───────────── -->
      <section v-else-if="tab === 'push'" class="panel">
        <!--
          桌面壳里的通知走系统通知中心，不是 Web Push。
          原因见 stores/desktop-notify.ts：WebView 没有浏览器的推送服务身份，
          PushManager 在 WKWebView / WebView2 里根本不存在，所以下面那块
          "浏览器通知"在壳里永远订阅不上——那不是配置问题。
        -->
        <template v-if="desktopNotifyAvailable()">
          <div class="panel__header">
            <span class="panel__label">系统通知</span>
            <NeumorphismButton :size="28" variant="ghost" @click="onTestDesktopNotify">
              发测试通知
            </NeumorphismButton>
          </div>

          <div class="panel__card">
            <div class="panel__meta panel__meta--column">
              <span>状态：{{ notifyState.enabled ? '已开启' : '已关闭' }}</span>
              <span>本次会话已发送：{{ notifyState.sent }} 条</span>
              <span>窗口有焦点且正在看该频道时不打扰</span>
            </div>
          </div>

          <div class="panel__actions">
            <NeumorphismButton
              :size="34"
              :variant="notifyState.enabled ? 'raised' : 'primary'"
              @click="setDesktopNotifyEnabled(!notifyState.enabled)"
            >
              {{ notifyState.enabled ? '关闭桌面通知' : '开启桌面通知' }}
            </NeumorphismButton>
          </div>

          <NeumorphismAlert
            v-if="notifyState.error"
            type="error"
            title="通知发送失败"
            :message="notifyState.error"
            :closable="false"
          />

          <p class="panel__hint">
            没弹出时先看系统设置里的通知权限：macOS 在「系统设置 → 通知 → EchoTeam」，
            Windows 在「设置 → 系统 → 通知」。这条路径不经过浏览器，与下面的
            Web Push 是两回事。
          </p>
        </template>

        <template v-else>
        <div class="panel__header">
          <span class="panel__label">浏览器通知</span>
          <NeumorphismButton :size="28" variant="ghost" :loading="pushState.loading" @click="loadPushStatus">
            刷新
          </NeumorphismButton>
        </div>

        <NeumorphismAlert
          v-if="pushSupportReason !== null"
          type="warning"
          title="当前环境无法订阅推送"
          :message="pushSupportReason"
          :closable="false"
        />

        <div class="panel__card">
          <div class="panel__meta panel__meta--column">
            <span>浏览器通知权限：{{ permissionLabel() }}</span>
            <span>服务端 VAPID：{{ pushState.enabled ? '已启用' : '未配置（服务端没有推送密钥时不能订阅）' }}</span>
            <span>当前状态：{{ pushState.subscribed ? '本机已订阅' : '本机未订阅' }}</span>
            <span>服务端记录的订阅数：{{ pushState.subscriptions }}</span>
          </div>
        </div>

        <div class="panel__actions">
          <NeumorphismButton
            v-if="!pushState.subscribed"
            :size="34"
            variant="primary"
            :loading="pushState.busy"
            :disabled="pushState.busy || pushSupportReason !== null || !pushState.enabled"
            @click="onSubscribePush"
          >
            订阅推送
          </NeumorphismButton>
          <NeumorphismButton
            v-else
            :size="34"
            variant="raised"
            :loading="pushState.busy"
            :disabled="pushState.busy || pushSupportReason !== null"
            @click="onUnsubscribePush"
          >
            取消订阅
          </NeumorphismButton>
        </div>

        <p class="panel__hint">
          {{ pushIsSupported() ? '只有不在线时才会推送：在线时消息走 WebSocket 实时链路。' : '不支持推送时请检查是否通过 https 或 localhost 访问。' }}
        </p>

        <NeumorphismAlert
          v-if="pushState.error"
          type="error"
          title="推送操作失败"
          :message="pushState.error"
          :closable="false"
        />
        </template>
      </section>

      <!-- ───────────── 关于 / 检查更新 ───────────── -->
      <section v-else-if="tab === 'about'" class="panel">
        <div class="panel__header">
          <span class="panel__label">版本</span>
          <NeumorphismButton
            :size="28"
            variant="ghost"
            :loading="checking"
            @click="onCheckUpdate"
          >
            检查更新
          </NeumorphismButton>
        </div>

        <!--
          「当前版本」分两行显示：**构建期版本**不一定是安装包版本。
          两者不一致时会出现"更新完还提示有新版"的死循环，所以把两个都给出来，
          不一致时直接标红提示（见 UpdateDiagnostics 里同名的检查项）。
        -->
        <div class="panel__card">
          <div class="panel__meta panel__meta--column">
            <span>当前版本：{{ appVersion }}</span>
            <span>运行形态：{{ desktopNotifyAvailable() ? '桌面客户端' : '浏览器' }}</span>
            <span>更新状态：{{ updatePhaseLabel() }}</span>
          </div>
        </div>

        <!-- 更新链路的逐层自检：手机上排障没有 adb，只能靠界面把每层摊开 -->
        <UpdateDiagnostics />

        <div class="panel__actions">
          <NeumorphismButton
            v-if="updateStore.phase === 'available'"
            :size="34"
            variant="primary"
            @click="onCheckUpdate"
          >
            有新版本 {{ updateStore.release?.version }}，点此查看
          </NeumorphismButton>
          <NeumorphismButton
            v-else
            :size="34"
            variant="raised"
            :loading="checking"
            :disabled="checking"
            @click="onCheckUpdate"
          >
            检查更新
          </NeumorphismButton>
        </div>

        <NeumorphismAlert
          v-if="checkResult"
          :type="updateStore.phase === 'available' ? 'info' : 'success'"
          :title="updateStore.phase === 'available' ? '有可用更新' : '检查结果'"
          :message="checkResult"
          :closable="false"
        />

        <NeumorphismAlert
          v-if="updateStore.error"
          type="error"
          title="更新失败"
          :message="updateStore.error"
          :closable="false"
        />

        <p class="panel__hint">
          有新版本时会自动在界面顶部弹出提示条——不需要到这里手点。
          这个按钮是给"我想确认一下"用的：在最新版上时服务端不会主动推任何东西。
        </p>
      </section>

      <!-- ───────────── 开发辅助工具 ───────────── -->
      <section v-else-if="tab === 'devtools'" class="panel">
        <div class="panel__card">
          <div class="panel__row">
            <div class="panel__stack">
              <span class="panel__title">截图悬浮球</span>
              <span class="panel__muted">
                打开后页面右下角出现一个小圆球：点一下就把当前页面截成图，存进下面的内置图库。
                截图只留在本机（IndexedDB），不写系统相册 / 文件。
              </span>
            </div>
            <NeumorphismSwitch
              :model-value="devToolsState.ballEnabled"
              :size="22"
              @update:model-value="setBallEnabled"
            />
          </div>
          <div class="panel__actions">
            <NeumorphismButton
              :size="32"
              variant="raised"
              :loading="capturing"
              :disabled="capturing"
              @click="captureNow"
            >
              立即截一张
            </NeumorphismButton>
            <NeumorphismButton
              :size="32"
              variant="ghost"
              :disabled="shotGallery.shots.length === 0"
              @click="clearAllShots"
            >
              清空图库
            </NeumorphismButton>
          </div>
        </div>

        <div class="panel__header">
          <span class="panel__label">内置图库 · {{ shotGallery.shots.length }} 张</span>
          <NeumorphismButton :size="28" variant="ghost" @click="refreshShots">刷新</NeumorphismButton>
        </div>

        <p v-if="shotGallery.error" class="panel__hint">{{ shotGallery.error }}</p>
        <p v-else-if="shotGallery.shots.length === 0" class="panel__empty">
          还没有截图。打开上面的悬浮球，或点「立即截一张」。
        </p>

        <div v-else class="shots">
          <figure v-for="shot in shotGallery.shots" :key="shot.id" class="shot">
            <button
              type="button"
              class="shot__thumb"
              :title="`查看大图 · ${formatFullTime(shot.createdAt)}`"
              @click="previewShot = shot"
            >
              <img :src="shot.url" :alt="`截图 ${formatFullTime(shot.createdAt)}`" />
            </button>
            <figcaption class="shot__meta">
              <span>{{ formatFullTime(shot.createdAt) }}</span>
              <span>{{ shot.width }}×{{ shot.height }}</span>
            </figcaption>
            <div class="shot__actions">
              <NeumorphismButton
                :size="26"
                variant="primary"
                :loading="sendingShotId === shot.id"
                :disabled="sendingShotId !== ''"
                @click="sendShot(shot)"
              >
                发送
              </NeumorphismButton>
              <NeumorphismButton :size="26" variant="ghost" @click="removeShot(shot.id)">
                删除
              </NeumorphismButton>
            </div>
          </figure>
        </div>

        <p class="panel__hint">
          「发送」把这张图作为一条图片消息发到当前频道（{{ currentChannel?.name ?? '未选择频道' }}）。
        </p>

        <NeumorphismModal
          v-model="previewOpen"
          :title="previewShot ? `截图 · ${formatFullTime(previewShot.createdAt)}` : '截图'"
          :size="760"
          :footer="false"
        >
          <div v-if="previewShot" class="shot-preview">
            <img class="shot-preview__img" :src="previewShot.url" alt="截图预览" />
            <div class="panel__actions">
              <NeumorphismButton
                :size="32"
                variant="primary"
                :loading="sendingShotId === previewShot.id"
                @click="sendShot(previewShot)"
              >
                发送到当前频道
              </NeumorphismButton>
              <NeumorphismButton :size="32" variant="ghost" @click="previewShot = null">
                关闭
              </NeumorphismButton>
            </div>
          </div>
        </NeumorphismModal>
      </section>

      <!-- ───────────── 加密身份 ───────────── -->
      <section v-else class="panel">
        <div class="panel__header">
          <span class="panel__label">本机 E2EE 身份</span>
          <NeumorphismButton :size="28" variant="ghost" @click="loadIdentity">刷新</NeumorphismButton>
        </div>

        <NeumorphismAlert
          v-if="!identityCryptoSupported"
          type="warning"
          title="当前环境不支持 E2EE"
          :message="identityError || '需要 https 或 localhost 才能使用 WebCrypto'"
          :closable="false"
        />

        <template v-else>
          <div class="panel__card">
            <div class="panel__meta panel__meta--column">
              <span>算法：ECDH P-256 + HKDF-SHA256 + AES-256-GCM</span>
              <span>
                服务端公钥：{{ identityServerKey === '' ? '尚未上传' : identityInSync ? '与本机一致' : '与本机不一致（需重新上传）' }}
              </span>
            </div>
          </div>

          <span class="panel__label">公钥（base64url，65 字节未压缩点）</span>
          <code class="key-block">{{ identityPublicKey || '正在生成…' }}</code>

          <div class="panel__actions">
            <NeumorphismButton
              :size="32"
              variant="raised"
              :disabled="identityPublicKey === ''"
              @click="copyText(identityPublicKey, 'identity')"
            >
              {{ copiedField === 'identity' ? '已复制' : '复制公钥' }}
            </NeumorphismButton>
            <NeumorphismButton
              :size="32"
              variant="primary"
              :loading="identityBusy"
              :disabled="identityPublicKey === '' || identityBusy"
              @click="uploadIdentity"
            >
              上传 / 更新公钥
            </NeumorphismButton>
          </div>

          <NeumorphismAlert
            type="info"
            title="私钥只在这台设备上"
            message="私钥保存在本机 IndexedDB，从不上传。它丢失（清缓存 / 换设备）后，之前用频道密钥加密的历史消息将无法再解密。"
            :closable="false"
          />

          <NeumorphismAlert
            v-if="identityError"
            type="error"
            title="身份操作失败"
            :message="identityError"
            :closable="false"
          />
        </template>
      </section>
    </NeumorphismTabs>

    <!--
      版本信息放在抽屉的 footer 槽里，而不是只做一个「关于」标签页。

      原因：抽屉宽 420px，已经排了 6 个标签（工作区/审计/Webhook/通知/加密身份/关于），
      「关于」在最右边，很可能被挤到看不见的位置——用户报过"没看到更新按钮"。
      footer 是 flex-shrink:0，任何标签页下都在，不存在"找不到"。
    -->
    <template #footer>
      <div class="about-bar">
        <div class="about-bar__text">
          <span class="about-bar__version">EchoTeam v{{ appVersion }}</span>
          <span class="about-bar__state">{{ updatePhaseLabel() }}</span>
          <span v-if="checkResult" class="about-bar__result">{{ checkResult }}</span>
        </div>
        <NeumorphismButton
          :size="30"
          :variant="updateStore.phase === 'available' ? 'primary' : 'raised'"
          :loading="checking || updateStore.phase === 'downloading'"
          :disabled="checking || updateStore.phase === 'downloading' || updateStore.phase === 'installing'"
          @click="onCheckUpdate"
        >
          {{ footerActionLabel }}
        </NeumorphismButton>
      </div>
    </template>
  </component>

  <NewWorkspaceModal v-model="newWorkspaceOpen" @created="onWorkspaceCreated" />
</template>

<style scoped lang="scss">
@use '../styles/mobile-page';

/*
 * 留白只能有一层。
 *
 * 420px 宽的抽屉里，原先是 Drawer body 32px + Tabs panel 16px = 左右各 48px，
 * 可排版宽度只剩 324px（实测），四分之一宽度被两层内边距吃掉。Tabs 这一层
 * 由本组件接管并归零，`.panel` 的间距成为唯一来源 → 内容宽 356px（+32）。
 *
 * Drawer body 那一层（32px）保留：它是 teleport 出去的根元素，不继承本组件的
 * scopeId，`:deep()` 与 class 透传都够不到（实测 attrs 不会落到 teleport 根上）。
 * 单层 32px 对 420px 的侧边抽屉是可接受的留白，不值得为它改 ui-frame。
 */
:deep(.nm-tabs__panel) {
  padding: 0;
}

/* 抽屉底部的版本条：任何标签页下都在，是"我在哪个版本"的唯一常驻答案 */
.about-bar {
  width: 100%;
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  min-width: 0;
}

.about-bar__text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
}

.about-bar__version {
  font-size: var(--nm-font-sm);
  font-weight: 600;
  color: var(--nm-text-primary);
}

/* 状态与检查结果都可能比容器宽（版本号、错误原文），必须允许截断，
   否则会把按钮挤出可视区 */
.about-bar__state,
.about-bar__result {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.about-bar__result {
  color: var(--nm-accent-text);
}

/*
 * 面板的垂直节律（"间隔一致"的可执行定义）。
 *
 * 原先是所有子元素一律 16px 等距——等距不等于整齐：一条解释性附注和一张
 * 信息卡片用同样的间隔，读起来就是"七件事平铺"，眼睛找不到分组。
 *
 * 现在只有两级：
 *   - gap-block(12)  区块之间（卡片 / 列表 / 操作按钮 / 提示条）
 *   - gap-inline(8)  组内（标题↔它的内容、附注↔它解释的对象）
 *
 * 组内那 4px 差用负 margin 实现：flex 的 gap 不与 margin 折叠，所以
 * `margin-top: 8 - 12 = -4px` 正好把间距收到 8。为什么不直接给每种组合
 * 写 gap：`.panel` 的子元素顺序由 template 决定（header 后面有时跟 list、
 * 有时跟 alert），逐个列举组合会在改动 template 时静默失效；
 * 用 `+` 相邻选择器表达"紧跟标题的就是它的内容"，语义稳定。
 */
.panel {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-block);
}

/*
 * 组内：标题或说明文字与它描述的对象贴得更近。
 * 选择器要写成 `.panel > ...`（特异性 0,2,0）：`.panel__hint` 自己的规则里
 * 有 `margin: 0`（覆盖 `<p>` 的默认外边距），弱选择器会被它压掉。
 *
 * `.panel__label + *` 只匹配**面板直属**的标签（如"公钥（base64url …）"与它下面
 * 那段 key-block）。卡片内的 `.panel__label` 是卡片标题，与首个字段保持区块级
 * 12px——标题加字段挤到 8px 会让表单读起来局促。
 */
.panel > .panel__header + *,
.panel > .panel__label + *,
.panel > .panel__hint {
  margin-top: calc(var(--et-gap-inline) - var(--et-gap-block));
}

/* 附注后面若还有内容，间距回到区块级 */
.panel > .panel__hint + * {
  margin-top: var(--et-gap-block);
}

/*
 * 卡片内是「padding 12 + 子块间距 12」——与主界面的消息流、输入卡片同一套
 * 节奏（它们也是 12+12），所以从外面切进设置抽屉时接缝看不出来。
 * 原来卡片 padding 16 而内部 gap 只有 8，内部比外部还紧，卡片显得空。
 */
.panel__card {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-block);
  padding: var(--et-pad-panel);
  border-radius: var(--nm-border-radius-md);
  background-color: var(--nm-surface-raised);
  box-shadow:
    2px 2px 6px var(--nm-shadow-dark),
    -2px -2px 6px var(--nm-shadow-light);
}

/*
 * 卡片里的 `.panel__label`（如"新建 Webhook"）是这张卡片的**标题**，
 * 不是普通字段标签：原来它和卡片外的标签同字号、同颜色，缩进却差 16px，
 * 于是同一列里出现两条不同的标签线。这里把它提成标题样式，让"缩进差"
 * 读作"层级"而不是"没对齐"。
 */
.panel__card > .panel__label {
  font-size: var(--nm-font-base);
  font-weight: 600;
  color: var(--nm-text-primary);
}

.panel__row {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
}

.panel__stack {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
  min-width: 0;
}

.panel__title {
  font-size: var(--nm-font-lg);
  font-weight: 700;
  color: var(--nm-text-primary);
}

.panel__muted {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}

/* 键值对信息行：同一组内的多行，用 gap-stack(4)，比区块间紧一档 */
.panel__meta {
  display: flex;
  flex-wrap: wrap;
  gap: var(--et-gap-stack) var(--et-gap-inline);
  font-size: var(--nm-font-xs);
  color: var(--nm-text-secondary);
}

.panel__meta--column {
  flex-direction: column;
  gap: var(--et-gap-stack);
}

.panel__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--et-gap-inline);
}

.panel__label {
  font-size: var(--nm-font-sm);
  font-weight: 600;
  color: var(--nm-text-secondary);
}

.panel__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--et-gap-inline);
}

.panel__hint {
  margin: 0;
  font-size: var(--nm-font-xs);
  line-height: 1.6;
  color: var(--nm-text-placeholder);
}

.panel__empty {
  margin: 0;
  padding: var(--et-pad-row);
  font-size: var(--nm-font-xs);
  color: var(--nm-text-disabled);
}

.list {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-stack);
}

.list--audit {
  gap: var(--et-gap-tight);
  max-height: 360px;
  overflow-y: auto;
  padding: var(--et-pad-gutter);
  border-radius: var(--nm-border-radius-sm);
  box-shadow:
    inset 1px 1px 4px var(--nm-shadow-dark),
    inset -1px -1px 3px var(--nm-shadow-light);
  scrollbar-width: thin;
}

/*
 * 行高固定 44：原来只有 padding 4/8，行高由内容撑（实测 44.8 / 36.8 / 33.6
 * 三种），列表里每一行都不一样高。固定 min-height 之后行与行才对得上，
 * 这也是"整齐"在读感上最直接的一条。
 */
.list-item {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  min-height: 44px;
  padding: var(--et-pad-row) var(--et-pad-panel);
  border-radius: var(--nm-border-radius-sm);
  background-color: var(--nm-surface-color);

  &--active {
    box-shadow:
      inset 1px 1px 3px var(--nm-shadow-dark),
      inset -1px -1px 3px var(--nm-shadow-light);
  }

  &--column {
    flex-direction: column;
    align-items: stretch;
    gap: var(--et-gap-stack);
  }
}

.list-item__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--et-gap-inline);
}

.list-item__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--et-gap-inline);
}

.list-item__body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
}

.list-item__title {
  font-size: var(--nm-font-sm);
  font-weight: 600;
  color: var(--nm-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;

  &--mono {
    font-family: var(--nm-font-mono);
    font-weight: 500;
  }
}

.list-item__sub {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.list-item__badge {
  font-size: var(--nm-font-xs);
  padding: var(--et-gap-tight) var(--et-gap-inline);
  border-radius: var(--nm-border-radius-full);
  color: var(--nm-accent-text);
  background-color: var(--nm-chat-user-bg);
}

.chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--et-gap-inline);
}

.chip {
  display: inline-flex;
  align-items: center;
  gap: var(--et-gap-stack);
  padding: var(--et-gap-stack) var(--et-gap-inline);
  border-radius: var(--nm-border-radius-full);
  font-size: var(--nm-font-xs);
  color: var(--nm-text-secondary);
  cursor: pointer;
  background-color: var(--nm-surface-color);
}

.audit-row {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
  padding: var(--et-gap-stack) var(--et-pad-row);
  border-radius: var(--nm-border-radius-sm);
}

.audit-row__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--et-gap-inline);
}

.audit-row__action {
  font-size: var(--nm-font-xs);
  font-weight: 600;
  color: var(--nm-text-primary);
  font-family: var(--nm-font-mono);
}

.audit-row__time {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-disabled);
  font-variant-numeric: tabular-nums;
}

.audit-row__sub {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-secondary);
}

.audit-row__detail {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  font-family: var(--nm-font-mono);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.secret {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--et-gap-block);
}

.key-block {
  display: block;
  padding: var(--et-pad-panel);
  border-radius: var(--nm-border-radius-sm);
  font-family: var(--nm-font-mono);
  font-size: var(--nm-font-xs);
  line-height: 1.5;
  overflow-wrap: anywhere;
  color: var(--nm-text-secondary);
  background-color: var(--nm-chat-sunk-bg);
  box-shadow:
    inset 1px 1px 4px var(--nm-shadow-dark),
    inset -1px -1px 3px var(--nm-shadow-light);
}

/* ═══════════════════════════════════════════════════════════════
   页面模式（移动端一级页面）

   手机上「设置」是底栏的第 4 项 —— 和其它三项一样：换页、底栏还在、
   当前项有高亮。抽屉那套（全屏盖住 + 遮罩关闭）是"临时遮一下"的语义，
   跟一级菜单不是一回事。

   布局沿用其它页面的骨架（`_mobile-page.scss` 的 .page / .page__head），
   区别只在内容区：这页的内容是 NeumorphismTabs，它自己带一条横向标签
   条 + 一块面板。让**面板自己滚**，标签条钉在上面 —— 而不是整个页面
   一起滚（滚下去之后标签条会被卷走，想换标签得先滚回顶部）。
   ═══════════════════════════════════════════════════════════════ */

.settings-page {
  /* .page 已提供 flex:1 / min-height:0 / flex-direction:column（见 partial） */
}

.settings-page__badge {
  flex: none;
  width: 40px;
  height: 40px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--nm-border-radius-sm);
  background-color: var(--nm-surface-color);
  box-shadow:
    inset 1px 1px 4px var(--nm-shadow-dark),
    inset -1px -1px 3px var(--nm-shadow-light);
}

/*
 * Tabs 撑满剩余高度：.nm-tabs 自身是 display:flex（top 档是纵向），
 * 但没写 flex:1/min-height:0 —— 那两样是"嵌进别的高度受限容器"时
 * 才需要的外部条件，组件里不能假设。
 */
.settings-page :deep(.nm-tabs) {
  flex: 1;
  min-height: 0;
}

/*
 * 标签条：nav 自己不留内边距，由每个标签的 padding 提供呼吸感。
 * 这样第一个标签的文字左缘正好在 12px（与页头 / 内容同一条骨架线）——
 * nav 若也留 12，第一个标签的文字就会缩进到 24。
 */
.settings-page :deep(.nm-tabs__nav) {
  flex: none;
  padding: 0;
}

/*
 * 面板：自己滚。
 *
 * padding 回到 12（抽屉模式是 0 —— 那边由 Drawer body 的 32 提供）：
 * 页面模式的滚动容器不再是 Drawer body，得自己给边距。
 */
.settings-page :deep(.nm-tabs__panel) {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  padding: var(--et-pad-panel);
}

/* ═══════════════════════════════════════════════════════════════
   标签条：普通文字标签（不用 NeumorphismTabs 默认的下凹胶囊）

   默认激活态是 `nm-inset(2px, 4px)` —— 一块按下去的内阴影胶囊。6 个中文标签
   全变成"按钮块"压在上面，和"顶部滑动条"这个语境不搭。这里改成：
     · 普通文字，激活态只换颜色（主色）+ 一条细下划线
     · 横向可滑，滚动条隐掉
     · 两端用 mask 淡出（只在**那一侧确实还有内容**时 —— 见 updateFade）
   ═══════════════════════════════════════════════════════════════ */

/*
 * 淡出：用 CSS mask 做「渐隐到透明」而不是叠两块渐变色块——
 * 后者要求底色是不透明的，而这里是卡片 / 凹槽混穿的背景。
 *
 * 宽度取 --settings-tab-fade-*：0 时渐变在 0 处即满色（等于没遮），
 * 由 JS 在滚动到边时加类改它。
 */
.settings-tabs :deep(.nm-tabs__nav) {
  --settings-tab-fade-l: 0px;
  --settings-tab-fade-r: 0px;
  gap: 0;
  scrollbar-width: none;
  -webkit-overflow-scrolling: touch;
  -webkit-mask-image: linear-gradient(
    to right,
    transparent 0,
    #000 var(--settings-tab-fade-l),
    #000 calc(100% - var(--settings-tab-fade-r)),
    transparent 100%
  );
  mask-image: linear-gradient(
    to right,
    transparent 0,
    #000 var(--settings-tab-fade-l),
    #000 calc(100% - var(--settings-tab-fade-r)),
    transparent 100%
  );
}

.settings-tabs :deep(.nm-tabs__nav::-webkit-scrollbar) {
  display: none;
}

.settings-tabs--fade-left :deep(.nm-tabs__nav) {
  --settings-tab-fade-l: 24px;
}

.settings-tabs--fade-right :deep(.nm-tabs__nav) {
  --settings-tab-fade-r: 24px;
}

/*
 * 标签本体：普通文字。
 *
 * min-height 44 是触屏命中区（与 ui-frame 给默认标签的 nm-touch-min 一致）。
 * 下划线用伪元素、左右各让出与 padding 同宽 —— 下划线只跟文字，不跟整块点击区。
 */
/*
 * `--settings-tab-pad` = 标签左右内边距，同时是下划线的两侧缩进。
 * 抽屉模式用 8（6 个标签在 356px 的抽屉里放得下，不出现横向滚动）；
 * 页面模式把它放宽到 16 —— 手机上 6 个标签刚好超出视口一点，于是「滑动 +
 * 两端淡出」这件事才真的成立（否则 390 宽时全都看得见，滑动无从谈起）。
 */
.settings-tab {
  --settings-tab-pad: var(--et-gap-inline);

  appearance: none;
  border: 0;
  flex: none;
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  padding: 0 var(--settings-tab-pad);
  background: transparent;
  font-size: var(--nm-font-md);
  font-weight: 500;
  line-height: 1;
  color: var(--nm-text-secondary);
  white-space: nowrap;
  cursor: pointer;
  position: relative;
  transition: color var(--nm-transition-fast);

  @media (hover: hover) {
    &:hover:not(.settings-tab--active) {
      color: var(--nm-text-primary);
    }
  }

  &:active:not(.settings-tab--active) {
    color: var(--nm-text-primary);
  }

  &--active {
    color: var(--nm-accent-text);
    font-weight: 600;
  }

  &--active::after {
    content: '';
    position: absolute;
    left: var(--settings-tab-pad);
    right: var(--settings-tab-pad);
    bottom: 3px;
    height: 2px;
    border-radius: 1px;
    background-color: currentColor;
  }
}

/* 页面模式：标签更松，6 个在 390 宽下微微超出 → 可滑动、两端淡出才看得见 */
.settings-page .settings-tab {
  --settings-tab-pad: 16px;
}

/* 第一个标签的 padding 收回到 12：文字左缘与页头 / 内容对齐（骨架线 x=12） */
.settings-page .settings-tab:first-child {
  --settings-tab-pad: var(--et-pad-panel);
}

/* ───────────── 开发辅助工具：内置图库 ───────────── */

.shots {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(132px, 1fr));
  gap: var(--et-gap-inline);
}

.shot {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-stack);
  margin: 0;
  padding: var(--et-gap-stack);
  border-radius: var(--nm-border-radius-md);
  background-color: var(--nm-surface-raised);
  box-shadow:
    1px 1px 4px var(--nm-shadow-dark),
    -1px -1px 4px var(--nm-shadow-light);
}

.shot__thumb {
  display: block;
  padding: 0;
  border: 0;
  border-radius: var(--nm-border-radius-sm);
  overflow: hidden;
  background: none;
  cursor: zoom-in;
  line-height: 0;

  img {
    display: block;
    width: 100%;
    height: 78px;
    object-fit: cover;
  }
}

.shot__meta {
  display: flex;
  justify-content: space-between;
  gap: var(--et-gap-stack);
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  font-variant-numeric: tabular-nums;

  span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

.shot__actions {
  display: flex;
  gap: var(--et-gap-stack);
}

.shot-preview {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-block);
}

.shot-preview__img {
  display: block;
  width: 100%;
  max-height: 62vh;
  object-fit: contain;
  border-radius: var(--nm-border-radius-sm);
}

</style>