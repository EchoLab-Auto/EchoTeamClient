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
  squircleClipPath,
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
  (e: 'new-channel', kind?: 'dm' | 'public', teamId?: string): void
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
 * 底栏是一枚**法向突起**的胶囊（见 .tabbar-dock）：与页面同色（--nm-surface-color），
 * 靠新拟态双阴影（relief.$raised：右下暗、左上亮）从页面平面上「鼓」出来 —— 是浮雕，
 * 不是浮起来（不用单向下坠的 drop-shadow），也不是从屏幕底长出来的一条（四周留白，
 * 阴影绕满一圈才对）。形状是连续曲率的超椭圆胶囊（x^n + y^n = R^n：直边到角曲率连续、
 * 没有突变点）：CSS 的 border-radius 只能画圆弧，iOS 原生角却是超椭圆；Safari 又不支持
 * corner-shape: superellipse() → 照旧走 clip-path: path()：ui-frame 的 squircle 内核
 * （squircleClipPath）按实测盒尺寸算折线，Chromium / WebKit 都认。
 *
 * 尺寸为什么要实测：`clip-path: path()` 用的是像素坐标，不能写百分比。转屏、改字号、
 * 以及 ≤480 高度那档（.tabbar__item 改成横排）都会改盒尺寸，所以挂 ResizeObserver 跟着重算。
 */
const tabbarRef = ref<HTMLElement | null>(null)
const tabbarBox = ref({ width: 0, height: 0 })
let tabbarObserver: ResizeObserver | null = null

const DOCK_SQUIRCLE_EXPONENT = 2.5
/**
 * wrapper 那圈 box-shadow 的轮廓半径系数。
 *
 * box-shadow 只跟 border-radius（圆弧）走，而底栏本体是超椭圆（跨度 = 盒高 / 2 的胶囊）——
 * 取「与超椭圆的最大偏差最小」的等效圆（0.95 × 跨度，最大偏差 ≈1.6px）给阴影定轮廓就够
 * 了：阴影本身是 7~8px 模糊的，看不出来。不能在 wrapper 上用 clip-path 塑形——那会把
 * box-shadow 一起裁掉；也不能用 filter: drop-shadow——filter 会建 backdrop root，
 * 选中项的 backdrop-filter 就糊不到东西了。
 */
const DOCK_SHADOW_RADIUS_RATIO = 0.95

/**
 * 玻璃片到 底栏轮廓 的内缩（**四边等距**）：上 / 下 / 左 / 右都是 4px。
 * 写进 CSS 变量 `--lens-inset` 给样式定位，同时用来算玻璃片的超椭圆轮廓
 * （以前是上下 4、左右 12——一选中就看出玻璃片贴上下边、离左右端远）。
 */
const DOCK_LENS_INSET = 4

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
 * 底栏本体（.tabbar-dock__surface）的内联样式：超椭圆胶囊轮廓 + 把 `border-radius` 归零。
 *
 * clip-path 与 border-radius 是**取交集**关系——留着圆弧会把超椭圆又裁回圆角
 * 矩形（ui-frame 的 NeumorphismCard 踩过），所以轮廓生效时圆角必须是 0。
 * 还没量到尺寸的首帧返回 undefined：那时用样式表里给的兜底胶囊圆角（32px）。
 */
const tabbarShapeStyle = computed<Record<string, string> | undefined>(() => {
  const { width, height } = tabbarBox.value
  if (width < 1 || height < 1) return undefined
  return {
    clipPath: squircleClipPath({ width, height, radius: height / 2, exponent: DOCK_SQUIRCLE_EXPONENT }),
    borderRadius: '0px',
  }
})

/**
 * 选中项磨砂玻璃片（.tabbar-dock__lens）的轮廓：**底栏超椭圆的等距偏移曲线**。
 *
 * 玻璃片四边内缩 DOCK_LENS_INSET（见样式里 --lens-inset 的定位），轮廓要是底栏轮廓往里
 * 推 4px 的那条线，四边 + 四角才处处等距。偏移曲线不留在超椭圆族内，但同族取「半径 =
 * 外层半径 − 内缩」（28 = 32 − 4）实测与真偏移曲线最大偏差仅 ≈0.3px（R=32、d=4、指数
 * 2.5），肉眼即等距；换成普通 border-radius: 28px 的圆弧则在 45° 处松到 ≈6.3px（偏差
 * 2.3px）——所以这里也要 clip-path。尺寸用底栏的实测值：宽 = 底栏宽 / 4 − 2×内缩
 * （与样式里的 width 一致），高 = 底栏高 − 2×内缩。和 __surface 一样：clip-path 生效时
 * 把 border-radius 归零；首帧没量到用样式表的 28px 兜底。
 */
const tabbarLensShapeStyle = computed<Record<string, string> | undefined>(() => {
  const { width, height } = tabbarBox.value
  const lensWidth = width / 4 - DOCK_LENS_INSET * 2
  const lensHeight = height - DOCK_LENS_INSET * 2
  if (lensWidth < 1 || lensHeight < 1) return undefined
  return {
    clipPath: squircleClipPath({
      width: lensWidth,
      height: lensHeight,
      radius: lensHeight / 2,
      exponent: DOCK_SQUIRCLE_EXPONENT,
    }),
    borderRadius: '0px',
  }
})

/** 当前选中的标签序号：选中项的磨砂玻璃片（.tabbar-dock__lens）靠它平移 */
const activeTabSlot = computed(() =>
  Math.max(0, TAB_ITEMS.findIndex(item => item.key === props.tab)),
)

/**
 * dock 根节点的内联样式：`--slot` 交给玻璃片定位；`--lens-inset` 是玻璃片四边到轮廓的
 * 等距内缩；border-radius 只给 box-shadow 定轮廓（超椭圆的等效圆；wrapper 不
 * overflow: hidden，不裁内容）。
 */
const tabbarDockStyle = computed<Record<string, string>>(() => {
  const { height } = tabbarBox.value
  const shadowRadius = height > 0 ? (height / 2) * DOCK_SHADOW_RADIUS_RATIO : 32
  return {
    '--slot': String(activeTabSlot.value),
    '--lens-inset': `${DOCK_LENS_INSET}px`,
    borderRadius: `${shadowRadius}px`,
  }
})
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
    <OrgBoard
      v-else-if="tab === 'org'"
      @new-channel="(kind, teamId) => emit('new-channel', kind, teamId)"
      @open-channel="emit('open-channel', $event)"
    />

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

    <!-- ═══════════════ 底部导航（法向突起的浮雕 dock） ═══════════════ -->
    <!--
      四项都是页面切换：同一套渲染、同一个 switchTab、同一个高亮态。
      .tabbar-dock 是一枚「法向突起」的超椭圆胶囊：四周留白，和页面同色，靠 wrapper 上的
      新拟态双阴影（relief.$raised）从平面上鼓出来。里面从下到上三层：__surface（超椭圆
      clip-path 的实心表面，和页面同色）→ __lens（选中项的磨砂玻璃片，靠 --slot 平移）→
      nav（按钮）。选中项的玻璃片必须和 nav 平级、不能套在 clip-path 的元素里面：
      clip-path 会建 backdrop root，嵌套的话 backdrop-filter 就糊不到东西了。
    -->
    <div class="tabbar-dock" :style="tabbarDockStyle">
      <div class="tabbar-dock__surface" :style="tabbarShapeStyle" aria-hidden="true" />
      <span class="tabbar-dock__lens" :style="tabbarLensShapeStyle" aria-hidden="true" />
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
 * 底栏（.tabbar-dock 是绝对定位，不占布局）→ 滚动区 / 底部动作区要自己留出它占的
 * 底部空间：dock 高 64 + 底距 12 = 76，再叠一条安全区（刘海机的手势条）。
 * 见 _mobile-page.scss 的 .page__scroll / .page__foot（读 var(--et-dock-space)）。
 */
.mobile {
  --et-dock-space: calc(76px + env(safe-area-inset-bottom, 0px));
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
 * 突起底栏（dock）：一枚「法向突起」的超椭圆胶囊 —— 四周留白（左 / 右 16、底 12 + 安全区），
 * 和页面同色（--nm-surface-color），靠 wrapper 上的新拟态双阴影（relief.$raised）从平面上
 * 「鼓」出来。不是浮起来（不用单向下坠的 drop-shadow，那是悬浮），也不是从屏幕底长出来的
 * 一条（贴边的话下 / 左 / 右三面的阴影都被屏幕边裁掉，只剩顶边亮线 —— 读作台阶）。
 * - 表面：__surface 是实心表面色 + 超椭圆 clip-path（见 tabbarShapeStyle）；
 *   装玻璃的是**选中项**那一片（__lens），不是整条底栏。
 * - 阴影：box-shadow 只跟 border-radius（圆弧）走 → wrapper 的圆角取超椭圆的等效圆
 *   （JS 写进来，见 DOCK_SHADOW_RADIUS_RATIO）；wrapper 自己不能上 clip-path（会裁掉
 *   box-shadow），也不能用 filter: drop-shadow（filter 会建 backdrop root，里头的
 *   backdrop-filter 就糊不到东西了）。
 * - 内容从它下面滚过去：滚动区底部留了 --et-dock-space 的余量。
 */
.tabbar-dock {
  position: absolute;
  left: 16px;
  right: 16px;
  bottom: calc(12px + env(safe-area-inset-bottom, 0px));
  z-index: 5;
  pointer-events: none;
  box-shadow: relief.$raised;
}
.tabbar-dock__surface {
  position: absolute;
  inset: 0;
  /* 兜底：首帧还没量到尺寸时用胶囊圆角；量到之后由 clip-path 接管（JS 把圆角归零） */
  border-radius: 32px;
  background: var(--nm-surface-color);
}
/*
 * 选中项的磨砂玻璃片：盖在底栏表面上、按钮下面（「选中 = 覆盖磨砂玻璃」，不是内凹）。
 * 位置跟 --slot 走：**四边等距**内缩 --lens-inset（= 4px，JS 的 DOCK_LENS_INSET）——
 * 四列各占 25%，玻璃片 = 一列左右各缩 2×内缩：宽 = 100% / 4 - 2×内缩，平移步长
 * 100% + 2×内缩 = 一列（translate 的 % 是自己的宽）。轮廓是底栏超椭圆的等距偏移曲线
 * （clip-path，见 tabbarLensShapeStyle；首帧兜底 28px 圆角）——不只是上下 / 左右留白
 * 相等，四个角也跟着平行。
 * clip-path 会把元素自己的 box-shadow 一起裁掉，所以投影改由 .tabbar-dock::after
 * 这枚同形、同步平移的伪元素来画（只画阴影，不画表面）。
 * 玻璃材质同 ui-frame 的玻璃档位：半透明亮底 + backdrop-filter + 1px 高光内描边。
 */
@mixin dock-lens-box {
  position: absolute;
  top: var(--lens-inset, 4px);
  bottom: var(--lens-inset, 4px);
  left: var(--lens-inset, 4px);
  width: calc(100% / 4 - 2 * var(--lens-inset, 4px));
  border-radius: 28px;
  transform: translateX(calc(var(--slot, 0) * (100% + 2 * var(--lens-inset, 4px))));
  @media (prefers-reduced-motion: no-preference) {
    transition: transform 305ms cubic-bezier(.25, 1.14, .4, 1);
  }
}
.tabbar-dock::after {
  content: '';
  z-index: 0;
  box-shadow: 0 2px 6px color-mix(in srgb, var(--nm-shadow-dark) 60%, transparent);
  @include dock-lens-box;
}
.tabbar-dock__lens {
  z-index: 1;
  background: color-mix(in srgb, var(--nm-shadow-light) 50%, transparent);
  backdrop-filter: blur(14px) saturate(1.3);
  -webkit-backdrop-filter: blur(14px) saturate(1.3);
  box-shadow:
    inset 0 0 0 1px color-mix(in srgb, var(--nm-shadow-light) 60%, transparent),
    inset 0 1px 0 color-mix(in srgb, var(--nm-shadow-light) 80%, transparent);
  @include dock-lens-box;
}
.tabbar {
  position: relative;
  z-index: 2;
  display: grid; grid-template-columns: repeat(4, 1fr);
  /* 横向不留 padding：四列就是底栏宽度的四等分，列中心 = 玻璃片中心（玻璃片四边等距
     4px、宽 = 100%/4 - 8 时中心在 46 + k·92）。原来 8px 的左右 padding 会让网格列
     整体内缩 8、每列窄 4 左右——玻璃片跟图标就差 6px（越靠边差得越多）。 */
  padding: 6px 0;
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
