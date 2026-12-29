<script setup lang="ts">
/**
 * 移动端外壳：会话列表页 + 账号页 + 底部 tab 栏。
 *
 * # 为什么是"页面"而不是"把三栏挤进一屏"
 *
 * 桌面是三栏（频道 / 消息 / 成员），三者同时可见、靠空间关系表达层级。
 * 手机上横向只有 360–414px，三栏加起来 560px——挤不下就只能叠，叠加之后
 * 「我在哪一层」全靠盖在别人上面，那是模态框的语义，不是导航的语义。
 *
 * 所以这里换一套：**列表页 → 详情页**。主页是会话列表，点一行进聊天，
 * 左上角返回。这是手机上所有人都熟悉的两层导航，也是微信 / Telegram /
 * Slack 移动版的同一套结构。
 * 底部四项是同级页面，进入聊天详情后隐藏。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  NeumorphismAlert,
  NeumorphismAvatar,
  NeumorphismButton,
  NeumorphismIcon,
  NeumorphismInput,
  NeumorphismModal,
  NeumorphismThemeToggle,
  pointsToClipPath,
  superellipseCorner,
  type SquirclePoint,
  useToast,
} from '@echolab-auto/ui-frame'
import { useTheme } from '@echolab-auto/ui-frame/composables/useTheme'
import { changePassword, errorMessage } from '../api/http'
import type { Channel } from '../api/types'
import { channelTitle, channelState, memberById, setCurrentChannel } from '../stores/channels'
import { logout, session } from '../stores/session'
import OrgBoard from './OrgBoard.vue'
import SettingsDrawer from './SettingsDrawer.vue'
import { countOf } from '../stores/unread'
import {
  channelTreeRows,
  hasChannelTree,
  toggleTeamCollapsed,
  type ChannelTreeRow,
} from '../stores/teams'
import { formatRelativeTime, initialsOf } from '../utils/format'
import { channelIcon } from '../utils/channel'

/**
 * 底部导航的页面：会话 / 组织 / 账号 / 设置。
 *
 * 四个都是**页面**——点哪个就换到哪一页，底栏常驻、当前项有高亮。
 * 「设置」曾经是打开全屏抽屉（6 个分区那套），但它是一级菜单的一项，
 * 与其它三项的语义相同（换页），抽屉那套"临时盖住、关掉回原处"的语义
 * 放在一级菜单上是错位的。现在它也走页面。
 */
export type MobileTab = 'chats' | 'org' | 'account' | 'settings'

const props = defineProps<{ tab: MobileTab }>()
const emit = defineEmits<{
  (e: 'update:tab', value: MobileTab): void
  /** 进入聊天页：由 AppShell 渲染（它掌握 banner / 审批 / 输入区） */
  (e: 'open-channel', channelId: string): void
  (e: 'search'): void
  (e: 'new-channel', kind?: 'dm' | 'public'): void
}>()

const { theme, setTheme } = useTheme()
const toast = useToast({ maxCount: 3 })

const me = computed(() => session.me)
const workspaceName = computed(() => session.workspace?.name ?? 'EchoTeam')
const roleLabel = computed(() => {
  const role = me.value?.role
  if (role === 'owner') return '所有者'
  if (role === 'admin') return '管理员'
  if (role === 'guest') return '访客'
  return '成员'
})

/**
 * 进入聊天。
 *
 * 只在这里 setCurrentChannel，AppShell 那边只负责切页面——导航状态（我在哪一页）
 * 与数据状态（我在哪个频道）分开，是为了让"返回列表"不必清空频道：用户从聊天
 * 返回后，那个频道仍是"上次看的"，再进去时消息与滚动位置都还在。
 */
function openChannel(channel: Channel): void {
  setCurrentChannel(channel.id)
  emit('open-channel', channel.id)
}

const filters = ['全部', '未读', '频道', '单聊'] as const
type Filter = typeof filters[number]
const filter = ref<Filter>('全部')
const emptyText: Record<Filter, string> = {
  全部: '还没有会话', 未读: '没有未读消息', 频道: '还没有频道', 单聊: '暂无单聊',
}
// 手机把频道和单聊交错展示，不改变桌面侧栏的排序。
const recent = computed(() => [...channelState.channels].sort((a, b) =>
  Number(!!b.pinned) - Number(!!a.pinned) || b.last_message_at - a.last_message_at || a.name.localeCompare(b.name)
))
const unread = computed(() => recent.value.filter(c => countOf(c.id) > 0))
const unreadRooms = computed(() => unread.value.length)
const visible = computed(() => {
  switch (filter.value) {
    case '未读': return unread.value
    case '频道': return recent.value.filter(c => c.kind !== 'dm')
    case '单聊': return recent.value.filter(c => c.kind === 'dm')
    default: return recent.value
  }
})
/**
 * 列表要渲染的行。「频道」这一档在有子组织挂频道时按「组织（子组织）→ 频道」
 * 分组（与桌面侧栏同源：`stores/teams` 的 `channelTreeRows`）；其它筛选
 * 仍是平铺（未读 / 全部 里还混着单聊，没法套同一棵树）。
 */
const visibleRows = computed<ChannelTreeRow[]>(() => {
  if (filter.value === '频道' && hasChannelTree.value) return channelTreeRows.value
  return visible.value.map(channel => ({ kind: 'channel' as const, channel, depth: 0 }))
})
function subtitle(channel: Channel): string {
  if (channel.kind === 'dm') {
    const peer = memberById(channel.member_ids.find(id => id !== me.value?.id) ?? '')
    if (!peer) return '单聊'
    const status = { online: '在线', offline: '离线', busy: '忙碌', away: '离开' }
    return `${peer.kind === 'agent' ? 'Agent · ' : ''}@${peer.username} · ${peer.disabled ? '已停用' : status[peer.presence]}`
  }
  const kind = channel.kind === 'private' ? '私有频道' : '公开频道'
  return channel.topic ? `${kind} · ${channel.topic}` : kind
}

function badgeOf(channel: Channel): string {
  const count = countOf(channel.id)
  if (count <= 0) return ''
  return count > 99 ? '99+' : String(count)
}

// ─────────────────────────── 账号页：改密码 ───────────────────────────

/*
 * 改密码表单在账号页里再实现一遍，而不是复用 MemberPanel 的弹窗。
 *
 * 原因：MemberPanel 那个弹窗只在「右栏成员面板」挂载时存在，而移动端根本
 * 不渲染那个面板——把它抽成独立组件要连带把表单状态、校验、toast 一起抽，
 * 收益（省 60 行）不如风险（动到桌面端已验证的路径）。这里是一份独立的
 * 最小实现，校验规则与服务端口径保持一致。
 */
const showPassword = ref(false)
const currentPassword = ref('')
const newPassword = ref('')
const confirmPassword = ref('')
const passwordError = ref('')
const changingPassword = ref(false)
const MIN_PASSWORD_LENGTH = 8

function openPasswordModal(): void {
  currentPassword.value = ''
  newPassword.value = ''
  confirmPassword.value = ''
  passwordError.value = ''
  changingPassword.value = false
  showPassword.value = true
}

async function submitPassword(): Promise<void> {
  if (changingPassword.value) return
  passwordError.value = ''
  // 本地能判的先判：这三条不需要往返
  if (currentPassword.value === '') {
    passwordError.value = '请输入当前密码'
    return
  }
  if (newPassword.value.length < MIN_PASSWORD_LENGTH) {
    passwordError.value = `新密码至少 ${MIN_PASSWORD_LENGTH} 个字符`
    return
  }
  if (newPassword.value !== confirmPassword.value) {
    passwordError.value = '两次输入的新密码不一致'
    return
  }
  changingPassword.value = true
  try {
    await changePassword(currentPassword.value, newPassword.value)
    toast.addToast({ message: '密码已修改', type: 'success' })
    showPassword.value = false
  } catch (cause) {
    passwordError.value = errorMessage(cause)
  } finally {
    changingPassword.value = false
  }
}

/*
 * 图标选的语义：
 * - 会话 → message（对话气泡）
 * - 组织 → grid（看板/仪表盘）
 * - 账号 → user
 * - 设置 → gear
 *
 * 四项同一套渲染：都参与"当前页"高亮、都是 switchTab。
 */
const TAB_ITEMS = [
  { key: 'chats' as const, label: '会话', icon: 'message' as const },
  { key: 'org' as const, label: '组织', icon: 'grid' as const },
  { key: 'account' as const, label: '账号', icon: 'user' as const },
  { key: 'settings' as const, label: '设置', icon: 'gear' as const },
]

function switchTab(tab: MobileTab): void {
  if (tab !== props.tab) emit('update:tab', tab)
}

// ─────────────────── 突起底栏：连续曲率（超椭圆）轮廓 + 玻璃片定位 ───────────────────

/*
 * 底栏不再是浮在内容上的胶囊，而是从屏幕底部「凸起」的一整条（见 .tabbar-dock）：
 * 底边贴齐屏幕底、左右不留缝，只有**上角**是连续曲率的超椭圆圆角（x^n + y^n = R^n：
 * 直边到角曲率连续，没有突变点）。CSS 的 `border-radius` 只能画圆弧，而 iOS 的原生角
 * 是超椭圆；`corner-shape: superellipse()` Safari 还不支持，所以照旧走 clip-path: path()：
 * ui-frame 的 squircle 内核（superellipseCorner）按实测盒尺寸算出折线，Chromium / WebKit
 * 都认。
 *
 * 尺寸为什么要实测：`clip-path: path()` 用的是像素坐标，不能写百分比。转屏、改字号、
 * 以及 ≤480 高度那档（.tabbar__item 改成横排）都会改盒尺寸，所以挂 ResizeObserver 跟着重算。
 */
const tabbarRef = ref<HTMLElement | null>(null)
const tabbarBox = ref({ width: 0, height: 0 })
let tabbarObserver: ResizeObserver | null = null

/** 上角的超椭圆「跨度」（px）；量纲的定义见 ui-frame squircle.ts 的 SquircleOptions.radius */
const DOCK_CORNER_SPAN = 28
const DOCK_CORNER_EXPONENT = 2.5
/**
 * wrapper 那圈 box-shadow 的轮廓半径。
 *
 * box-shadow 只跟 border-radius（圆弧）走，而底栏本体是超椭圆——取「与超椭圆的最大
 * 偏差最小」的等效圆（0.95 × 跨度，最大偏差 ≈1.4px）给阴影定轮廓就够了：阴影本身是
 * 7~8px 模糊的，这点差别看不出来。不能在 wrapper 上用 clip-path 塑形——那会把
 * box-shadow 一起裁掉；也不能用 filter: drop-shadow——filter 会建 backdrop root，
 * 里面的 backdrop-filter 就糊不到页面内容了。
 */
const DOCK_SHADOW_RADIUS = 26.6

function measureTabbar(): void {
  const el = tabbarRef.value
  if (el === null) return
  const rect = el.getBoundingClientRect()
  if (tabbarBox.value.width !== rect.width || tabbarBox.value.height !== rect.height) {
    tabbarBox.value = { width: rect.width, height: rect.height }
  }
}

onMounted(() => {
  measureTabbar()
  if (typeof ResizeObserver === 'undefined' || tabbarRef.value === null) return
  tabbarObserver = new ResizeObserver(() => measureTabbar())
  tabbarObserver.observe(tabbarRef.value)
})

onBeforeUnmount(() => {
  tabbarObserver?.disconnect()
  tabbarObserver = null
})

/**
 * 「底边贴屏幕底、上角连续曲率」的轮廓：TL / TR 两角用超椭圆，底边两角是直角
 * （底边就在屏幕底上，没有角可言）。`superellipseCorner` 的绕行方向见 squircle.ts：
 * TL 自己就是顺时针，TR 得 reverse 一下才接得上。
 */
function dockOutline(width: number, height: number, span: number): string {
  const r = Math.max(0, Math.min(span, width / 2, height))
  const points: SquirclePoint[] = [
    ...superellipseCorner(0, 0, r, r, 1, 1, DOCK_CORNER_EXPONENT),
    ...superellipseCorner(width, 0, r, r, -1, 1, DOCK_CORNER_EXPONENT).reverse(),
    [width, height],
    [0, height],
  ]
  return pointsToClipPath(points)
}

/**
 * 玻璃表面（.tabbar-dock__surface）的内联样式：超椭圆轮廓 + 把 `border-radius` 归零。
 *
 * clip-path 与 border-radius 是**取交集**关系——留着圆弧会把超椭圆又裁回圆角
 * 矩形（ui-frame 的 NeumorphismCard 踩过），所以轮廓生效时圆角必须是 0。
 * 还没量到尺寸的首帧返回 undefined：那时用样式表里给的兜底上圆角（28px）。
 */
const tabbarShapeStyle = computed<Record<string, string> | undefined>(() => {
  const { width, height } = tabbarBox.value
  if (width < 1 || height < 1) return undefined
  return {
    clipPath: dockOutline(width, height, DOCK_CORNER_SPAN),
    borderRadius: '0px',
  }
})

/** 当前选中的标签序号：选中项的磨砂玻璃片（.tabbar-dock__lens）靠它平移 */
const activeTabSlot = computed(() =>
  Math.max(0, TAB_ITEMS.findIndex(item => item.key === props.tab)),
)

/**
 * dock 根节点的内联样式：`--slot` 交给玻璃片定位；border-radius 只给 box-shadow
 * 定轮廓（wrapper 不 overflow: hidden，不裁内容）。
 */
const tabbarDockStyle = computed<Record<string, string>>(() => ({
  '--slot': String(activeTabSlot.value),
  borderTopLeftRadius: `${DOCK_SHADOW_RADIUS}px`,
  borderTopRightRadius: `${DOCK_SHADOW_RADIUS}px`,
}))
</script>

<template>
  <div class="mobile">
    <!-- ═══════════════ 会话列表页 ═══════════════ -->
    <section v-if="tab === 'chats'" class="page" aria-label="会话列表">
      <!--
        页头不用全局顶栏：这一页的标题是"工作区 + 描述"，与聊天页的"频道名 +
        返回"语义不同。共用一条顶栏会让两页看起来像同一个地方，而它们不是。
      -->
      <header class="page__head">
        <NeumorphismAvatar
          :initials="initialsOf(workspaceName)"
          :size="40"
          shape="rounded"
        />
        <div class="page__head-text">
          <span class="page__head-name">{{ workspaceName }}</span>
          <span class="page__head-desc">
            {{ unreadRooms ? `${unreadRooms} 个会话有未读` : `${recent.length} 个会话` }}
          </span>
        </div>
        <button class="action" type="button" aria-label="搜索消息" @click="emit('search')">
          <NeumorphismIcon name="search" size="sm" />
        </button>
        <button class="action" type="button" :aria-label="filter === '单聊' ? '发起私聊' : '新建会话'" @click="emit('new-channel', filter === '单聊' ? 'dm' : 'public')">
          <NeumorphismIcon name="plus" size="sm" tone="accent" />
        </button>
      </header>
      <div class="filters" role="group" aria-label="筛选会话" :style="{ '--slot': filters.indexOf(filter) }">
        <button v-for="item in filters" :key="item" type="button"
          :aria-pressed="filter === item" @click="filter = item">{{ item }}</button>
      </div>
      <div :key="filter" class="page__scroll inbox">
        <template v-for="row in visibleRows" :key="row.kind === 'team' ? `team:${row.id}` : row.channel.id">
          <button v-if="row.kind === 'team'" type="button" class="team-head"
            :style="{ '--depth': row.depth }" :aria-expanded="!row.collapsed"
            @click="toggleTeamCollapsed(row.id)">
            <NeumorphismIcon :name="row.collapsed ? 'chevron-right' : 'chevron-down'" size="xs" />
            <span class="team-head__name">{{ row.name }}</span>
            <span class="team-head__count">{{ row.channelCount }}</span>
          </button>
          <button v-else type="button" class="row thread"
            :data-kind="row.channel.kind" :style="{ '--depth': row.depth }"
            @click="openChannel(row.channel)">
            <span class="row__icon" aria-hidden="true">
              <template v-if="row.channel.kind === 'dm'">{{ initialsOf(channelTitle(row.channel, me?.id ?? '')) }}</template>
              <NeumorphismIcon v-else :name="channelIcon(row.channel)" size="sm" tone="accent" />
            </span>
            <span class="row__body">
              <span class="thread-line">
                <span class="row__title">{{ channelTitle(row.channel, me?.id ?? '') }}</span>
                <span v-if="row.channel.last_message_at" class="row__time">{{ formatRelativeTime(row.channel.last_message_at) }}</span>
              </span>
              <span class="thread-line">
                <span class="row__sub">{{ row.channel.pinned ? '置顶 · ' : '' }}{{ subtitle(row.channel) }}</span>
                <span v-if="countOf(row.channel.id)" class="row__badge" :aria-label="`${countOf(row.channel.id)} 条未读`">{{ badgeOf(row.channel) }}</span>
              </span>
            </span>
          </button>
        </template>
        <div v-if="!visible.length" class="empty">
          <p role="status">{{ emptyText[filter] }}</p>
          <button v-if="filter === '单聊' && me?.role !== 'guest'" @click="emit('new-channel', 'dm')">发起私聊</button>
          <button v-else-if="filter === '未读' || filter === '单聊'" @click="filter = '全部'">查看全部会话</button>
          <button v-else @click="emit('new-channel')">新建频道</button>
        </div>
      </div>
    </section>

    <!-- ═══════════════ 组织看板 ═══════════════ -->
    <!--
      用 v-else-if 显式判断而不是让账号页吃兜底 v-else：新增标签时忘了加分支，
      症状会是"点组织结果显示了账号页"，很难一眼看出是漏了分支。
      显式列举之后漏掉的分支表现为**空白**，一眼可见。
    -->
    <OrgBoard v-else-if="tab === 'org'" />

    <!-- ═══════════════ 设置页 ═══════════════ -->
    <!--
      复用 SettingsDrawer 的内容，`inline` 让它换成页面外壳（`<div class=page>` +
      页头），而不是弹一个 420px 的抽屉。6 个标签页 / 懒加载 / 所有请求原封不动。
    -->
    <SettingsDrawer v-else-if="tab === 'settings'" inline />

    <!-- ═══════════════ 账号页 ═══════════════ -->
    <section v-else-if="tab === 'account'" class="page" aria-label="账号">
      <header class="page__head">
        <NeumorphismAvatar :initials="initialsOf(me?.display_name ?? '我')" :size="40" shape="circle" />
        <div class="page__head-text">
          <span class="page__head-name">{{ me?.display_name ?? '未登录' }}</span>
          <span class="page__head-desc">@{{ me?.username ?? '-' }} · {{ roleLabel }}</span>
        </div>
      </header>

      <div class="page__scroll">
        <div class="group">
          <h2 class="group__title">当前工作区</h2>
          <div class="card">
            <span class="card__title">{{ workspaceName }}</span>
            <span class="card__sub">
              {{ session.workspace?.description || '无描述' }}
            </span>
            <span class="card__sub">成员身份 @{{ me?.username ?? '-' }}</span>
          </div>
        </div>

        <div class="group">
          <h2 class="group__title">外观</h2>
          <div class="card card--row">
            <span class="card__label">主题</span>
            <NeumorphismThemeToggle :model-value="theme" :size="5" @update:model-value="setTheme" />
          </div>
        </div>

        <div class="group">
          <h2 class="group__title">安全</h2>
          <button type="button" class="row" @click="openPasswordModal">
            <span class="row__icon">
              <NeumorphismIcon name="lock" size="sm" tone="muted" />
            </span>
            <span class="row__body"><span class="row__title">修改密码</span></span>
            <NeumorphismIcon name="arrow-right" size="xs" />
          </button>
        </div>

        <div class="group">
          <NeumorphismButton variant="raised" :size="44" class="page__new" @click="logout()">
            <NeumorphismIcon name="arrow-right" size="sm" />
            退出登录
          </NeumorphismButton>
        </div>
      </div>
    </section>

    <!-- ═══════════════ 底部导航（贴底突起的磨砂玻璃 dock） ═══════════════ -->
    <!--
      四项都是页面切换：同一套渲染、同一个 switchTab、同一个高亮态。
      .tabbar-dock 从屏幕底「凸起」：底边贴屏幕底、左右不留缝，上角是连续曲率（超椭圆）。
      里面从下到上三层：__surface（超椭圆 clip-path 的磨砂玻璃面）→ __lens（选中项的
      磨砂玻璃片，靠 --slot 平移）→ nav（按钮）。玻璃面必须和 nav 平级、不能套在
      clip-path 的元素里面：clip-path 会建 backdrop root，嵌套的话 backdrop-filter
      就糊不到页面内容了。
    -->
    <div class="tabbar-dock" :style="tabbarDockStyle">
      <div class="tabbar-dock__surface" :style="tabbarShapeStyle" aria-hidden="true" />
      <span class="tabbar-dock__lens" aria-hidden="true" />
      <nav ref="tabbarRef" class="tabbar" aria-label="主导航">
        <button
          v-for="item in TAB_ITEMS"
          :key="item.key"
          type="button"
          class="tabbar__item"
          :class="{ 'tabbar__item--active': tab === item.key }"
          :aria-current="tab === item.key ? 'page' : undefined"
          @click="switchTab(item.key)"
        >
          <span class="nav-icon">
            <NeumorphismIcon :name="item.icon" size="sm" :tone="tab === item.key ? 'accent' : 'muted'" />
            <span v-if="item.key === 'chats' && unreadRooms && tab !== 'chats'" class="nav-dot" aria-label="有未读消息" />
          </span>
          <span class="tabbar__label">{{ item.label }}</span>
        </button>
      </nav>
    </div>

    <!-- 改密码：只有账号页会触发，但挂在根上——弹窗是 teleport 的，位置无关 -->
    <NeumorphismModal
      v-model="showPassword"
      title="修改密码"
      :size="420"
      :mask-closable="false"
      :footer="false"
    >
      <div class="password-form">
        <NeumorphismInput
          v-model="currentPassword"
          type="password"
          label="当前密码"
          autocomplete="current-password"
          :size="44"
        />
        <NeumorphismInput
          v-model="newPassword"
          type="password"
          :label="`新密码（至少 ${MIN_PASSWORD_LENGTH} 个字符）`"
          autocomplete="new-password"
          :size="44"
        />
        <NeumorphismInput
          v-model="confirmPassword"
          type="password"
          label="确认新密码"
          autocomplete="new-password"
          :size="44"
        />

        <NeumorphismAlert
          v-if="passwordError"
          type="error"
          title="修改失败"
          :message="passwordError"
          :closable="false"
        />

        <div class="password-form__actions">
          <NeumorphismButton variant="ghost" :size="44" @click="showPassword = false">取消</NeumorphismButton>
          <NeumorphismButton
            variant="primary"
            :size="44"
            :loading="changingPassword"
            :disabled="changingPassword"
            @click="submitPassword"
          >
            保存
          </NeumorphismButton>
        </div>
      </div>
    </NeumorphismModal>
  </div>
</template>

<style scoped lang="scss">
/*
 * 页面骨架（页头 / 滚动区 / 分组 / 行 / 卡片）来自公共 partial：
 * 组织看板用的是同一套，两边必须长得一样。见该文件顶部说明。
 */
@use '../styles/mobile-page';
@use '../styles/mobile-relief' as relief;

/*
 * 这一整套只在 ≤768px 下被渲染（AppShell 的 v-if 判断），
 * 所以样式里不再写媒体查询——宽度条件由挂载与否表达，避免"两条判据"。
 * 唯一按设备变化的是安全区，用 @supports 式的 env() 兜底（桌面下取 0）。
 */
/*
 * 底栏从屏幕底「凸起」（.tabbar-dock 是绝对定位，不占布局）→ 滚动区 / 底部动作区要
 * 自己留出它占的底部空间：dock 高 64（安全区另算，见 .tabbar 的 padding-bottom）。
 * 见 _mobile-page.scss 的 .page__scroll / .page__foot（读 var(--et-dock-space)）。
 */
.mobile {
  --et-dock-space: calc(64px + env(safe-area-inset-bottom, 0px));
  --line: color-mix(in srgb, var(--nm-text-primary) 10%, transparent);
  --soft: color-mix(in srgb, var(--nm-accent-text) 12%, transparent);
  --secondary: color-mix(in srgb, var(--nm-text-primary) 74%, var(--nm-surface-color));
  position: relative;
  background: var(--nm-surface-color);
  display: flex; flex-direction: column; grid-column: 1 / -1;
  min-width: 0; min-height: 0; height: 100%;
  padding-inline: env(safe-area-inset-left, 0px) env(safe-area-inset-right, 0px);
  button { font-family: inherit; touch-action: manipulation; }
  button:focus-visible { outline: 2px solid var(--nm-accent-text); outline-offset: -3px; }
}
.page__head { border: 0; padding-inline: 16px; gap: 10px; }
.page__head-desc, .row__time, .row__sub, .card__sub { color: var(--secondary); }
.action, .filters button, .tabbar__item {
  display: flex; align-items: center; justify-content: center;
  min-height: 44px; min-width: 44px; border: 0; padding: 0;
  background: transparent; color: var(--secondary); cursor: pointer;
  &:active { background-color: var(--soft); }
}
.action { border-radius: 15px; background: var(--nm-surface-color); @include relief.key; }
.action + .action { color: var(--nm-accent-text); background: var(--soft); }
.filters {
  flex: none; display: grid; grid-template-columns: repeat(4, 1fr);
  position: relative; margin: 4px 14px 10px; border-radius: 18px;
  background: var(--nm-surface-color); box-shadow: relief.$well;
  &::before {
    content: ''; position: absolute; inset: 5px auto 5px 5px; width: calc(25% - 10px);
    border-radius: 13px; background: var(--nm-surface-raised); box-shadow: relief.$raised;
    transform: translateX(calc(var(--slot) * (100% + 10px)));
    @media (prefers-reduced-motion: no-preference) {
      transition: transform 305ms cubic-bezier(.25, 1.14, .4, 1);
    }
  }
  button { position: relative; font-size: 14px; border-radius: 16px; }
  button[aria-pressed=true] { color: var(--nm-accent-text); font-weight: 700; }
}
.inbox { display: block; padding: 0 0 calc(var(--et-pad-panel) + var(--et-dock-space, 0px)); }
.thread {
  background: transparent; border-radius: 0; gap: 12px; padding: 0 16px;
  &:active { background: var(--soft); }
  &:active .row__icon {
    box-shadow: relief.$well;
    @media (prefers-reduced-motion: no-preference) { transform: translateY(1px) scale(.96); transition-duration: 75ms; }
  }
  .row__icon { width: 46px; height: 46px; box-shadow: relief.$raised; border-radius: 15px;
    transition: transform 250ms relief.$spring, box-shadow 160ms ease-out;
    @media (prefers-reduced-motion: reduce) { transition: none; }
    background: var(--soft); color: var(--nm-accent-text); font-size: 17px; font-weight: 700; }
  .row__body { border-bottom: 1px solid var(--line); padding: 13px 0; gap: 5px; }
  .row__title { font-size: 16px; line-height: 22px; }
  .row__sub { font-size: 13px; line-height: 20px; }
  .row__time { font-size: 12px; }
  .row__badge { background: var(--nm-accent-text); color: var(--nm-surface-color); }
  &[data-kind=dm] .row__icon { border-radius: 50%; background: color-mix(in srgb, #12b58c 17%, transparent); color: var(--nm-text-primary); }
  &[data-kind=private] .row__icon { background: color-mix(in srgb, #9362dc 16%, transparent); }
}
.thread-line { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
/* 「频道」筛选按子组织分组时：频道行缩进一级，子组织行是分组的标题 */
.thread { padding-left: calc(16px + var(--depth, 0) * 12px); }
.team-head {
  appearance: none; border: 0; background: transparent; width: 100%;
  min-height: 44px; display: flex; align-items: center; gap: 6px;
  padding: 0 16px 0 calc(16px + var(--depth, 0) * 12px);
  font-size: 13px; font-weight: 600; color: var(--nm-text-placeholder);
  text-align: left; cursor: pointer;
  &:active { background: var(--soft); }
}
.team-head__name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.team-head__count { flex: none; font-variant-numeric: tabular-nums; }
.empty { text-align: center; padding: 12vh 16px 0; color: var(--secondary); }
.empty button { border: 0; background: none; color: var(--nm-accent-text); font-size: 15px; min-height: 44px; }
/*
 * 突起底栏（dock）：从屏幕底部凸起的一整条 —— 底边贴齐屏幕底、左右不留缝，
 * 两个上角是连续曲率（超椭圆，见 tabbarShapeStyle）；内容从它下面滚过去
 * （滚动区底部留了 --et-dock-space 的余量）。
 * - 材质：磨砂玻璃。__surface 用 --nm-glass-bg 半透明底 + backdrop-filter 糊住背后滚
 *   过的内容，顶边压一条高光渐变（--nm-shadow-light，亮/暗主题各自取值）。
 * - 凸起感：wrapper 上的新拟态双阴影（relief.$raised）。用 box-shadow 而不用
 *   filter: drop-shadow —— filter 会建 backdrop root，里面就糊不到页面内容了。
 *   box-shadow 只认 border-radius（圆弧）→ wrapper 的圆角取超椭圆的等效圆（JS 写进
 *   来，见 DOCK_SHADOW_RADIUS）；阴影是模糊的，1px 上下的偏差看不出来。
 * - wrapper 自己不能上 clip-path：那会把它的 box-shadow 一起裁掉。
 */
.tabbar-dock {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 5;
  pointer-events: none;
  box-shadow: relief.$raised;
}
.tabbar-dock__surface {
  position: absolute;
  inset: 0;
  /* 兜底：首帧还没量到尺寸时用普通圆角；量到之后由 clip-path 接管（JS 把圆角归零） */
  border-radius: 28px 28px 0 0;
  background:
    linear-gradient(to bottom, color-mix(in srgb, var(--nm-shadow-light) 55%, transparent), transparent 22px),
    var(--nm-glass-bg);
  backdrop-filter: blur(var(--nm-glass-blur)) saturate(1.15);
  -webkit-backdrop-filter: blur(var(--nm-glass-blur)) saturate(1.15);
}
/* 不支持 backdrop-filter 时退回近不透明的表面色（同 ui-frame 玻璃组件的兜底） */
@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
  .tabbar-dock__surface { background: color-mix(in srgb, var(--nm-surface-color) 94%, transparent); }
}
/*
 * 选中项的磨砂玻璃片：盖在玻璃面上、按钮下面。位置跟 --slot 走（四等分，每边留 4px）：
 * 宽 = 一列 - 8；平移步长 100% + 8 = 一列（translate 的 % 是自己的宽）。
 */
.tabbar-dock__lens {
  position: absolute;
  z-index: 1;
  top: 4px;
  bottom: calc(4px + env(safe-area-inset-bottom, 0px));
  left: 12px;
  width: calc((100% - 16px) / 4 - 8px);
  border-radius: 20px;
  transform: translateX(calc(var(--slot, 0) * (100% + 8px)));
  background: color-mix(in srgb, var(--nm-shadow-light) 50%, transparent);
  backdrop-filter: blur(14px) saturate(1.3);
  -webkit-backdrop-filter: blur(14px) saturate(1.3);
  box-shadow:
    inset 0 0 0 1px color-mix(in srgb, var(--nm-shadow-light) 60%, transparent),
    inset 0 1px 0 color-mix(in srgb, var(--nm-shadow-light) 80%, transparent),
    0 2px 6px color-mix(in srgb, var(--nm-shadow-dark) 60%, transparent);
  @media (prefers-reduced-motion: no-preference) {
    transition: transform 305ms cubic-bezier(.25, 1.14, .4, 1);
  }
}
.tabbar {
  position: relative;
  z-index: 2;
  display: grid; grid-template-columns: repeat(4, 1fr);
  /* 底边留出安全区：dock 一直铺到屏幕底，玻璃面也跟着铺到那儿 */
  padding: 6px 8px calc(6px + env(safe-area-inset-bottom, 0px));
  pointer-events: none;
}
.tabbar__item {
  pointer-events: auto;
  flex-direction: column; gap: 3px; font-size: 12px; min-height: 52px;
  border-radius: 20px;
  &--active { color: var(--nm-accent-text); font-weight: 700; }
  .nav-icon { transition: transform 240ms relief.$spring; }
  &:active .nav-icon { transform: translateY(2px) scale(.93); transition-duration: 70ms; }
  @media (prefers-reduced-motion: reduce) {
    .nav-icon, &:active .nav-icon { transform: none; transition: none; }
  }
}
.nav-icon { position: relative; display: grid; place-items: center; width: 52px; height: 28px; border-radius: 20px; }
.nav-dot { position: absolute; right: 7px; top: 1px; width: 8px; height: 8px; border-radius: 50%; background: var(--nm-color-error); }
@media (max-height: 480px) {
  .tabbar__item { flex-direction: row; min-height: 44px; }
  .nav-icon { width: 32px; }
  .page__head { padding-block: max(4px, env(safe-area-inset-top, 0px)) 4px; }
}

/* ── 改密码表单 ─────────────────────────────────────────────── */
.password-form {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-block);
}

.password-form__actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--et-gap-inline);
  margin-top: var(--et-gap-block);
}
</style>
