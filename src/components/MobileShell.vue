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
 *
 * # 为什么底部 tab 只有两项
 *
 * 用户要求底部从左到右是菜单栏，账号和设置都放这里。这里给三个位置：
 * 会话 / 账号 / 设置。前两个是**页面**（切换时列表与账号内容互斥显示，
 * 底部栏常驻、当前项高亮）；设置不占一格高亮状态——它打开的是全屏设置
 * 抽屉（6 个分区那套），关闭后回到原来的 tab。
 *
 * 设置不复用成"页面"的原因：它内部已经是完整的 Tab 容器（工作区 / 审计 /
 * Webhook / 通知 / 加密身份 / 关于），再套一层页面切换会变成"tab 里点 tab"，
 * 面包屑有两级、返回行为有两义。抽屉铺满全屏时视觉上就是页面，只是关闭
 * 方式不同——这个取舍比复制一份 900 行的设置界面更划算。
 */
import { computed, ref } from 'vue'
import {
  NeumorphismAlert,
  NeumorphismAvatar,
  NeumorphismButton,
  NeumorphismIcon,
  NeumorphismInput,
  NeumorphismModal,
  NeumorphismThemeToggle,
  useToast,
} from '@echolab-auto/ui-frame'
import { useTheme } from '@echolab-auto/ui-frame/composables/useTheme'
import { changePassword, errorMessage } from '../api/http'
import type { Channel } from '../api/types'
import { channelTitle, dmChannels, roomChannels, setCurrentChannel } from '../stores/channels'
import { logout, session } from '../stores/session'
import OrgBoard from './OrgBoard.vue'
import SettingsDrawer from './SettingsDrawer.vue'
import { countOf } from '../stores/unread'
import { formatRelativeTime, initialsOf } from '../utils/format'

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
  (e: 'new-channel'): void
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

function channelIcon(channel: Channel): 'message' | 'lock' | 'users' {
  if (channel.kind === 'dm') return 'users'
  if (channel.kind === 'private') return 'lock'
  return 'message'
}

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

/** 列表行右侧：有未读显示数字，没有则显示相对时间（与侧栏同一套规则）。 */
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
            {{ session.workspace?.description || 'Agent 也是一等成员' }}
          </span>
        </div>
        <NeumorphismButton
          variant="ghost"
          shape="square"
          :size="40"
          title="搜索消息"
          aria-label="搜索消息"
          @click="emit('search')"
        >
          <NeumorphismIcon name="search" size="sm" />
        </NeumorphismButton>
      </header>

      <div class="page__scroll">
        <div class="group">
          <h2 class="group__title">
            频道
            <span class="group__count">{{ roomChannels.length }}</span>
          </h2>
          <button
            v-for="channel in roomChannels"
            :key="channel.id"
            type="button"
            class="row"
            @click="openChannel(channel)"
          >
            <span class="row__icon">
              <NeumorphismIcon :name="channelIcon(channel)" size="sm" tone="muted" />
            </span>
            <span class="row__body">
              <span class="row__title">{{ channelTitle(channel, me?.id ?? '') }}</span>
              <span v-if="channel.topic" class="row__sub">{{ channel.topic }}</span>
            </span>
            <span v-if="badgeOf(channel)" class="row__badge">{{ badgeOf(channel) }}</span>
            <span v-else class="row__time">{{ formatRelativeTime(channel.last_message_at) }}</span>
          </button>
          <p v-if="roomChannels.length === 0" class="group__empty">还没有频道</p>
        </div>

        <div v-if="dmChannels.length > 0" class="group">
          <h2 class="group__title">
            单聊
            <span class="group__count">{{ dmChannels.length }}</span>
          </h2>
          <button
            v-for="channel in dmChannels"
            :key="channel.id"
            type="button"
            class="row"
            @click="openChannel(channel)"
          >
            <span class="row__icon">
              <NeumorphismIcon name="users" size="sm" tone="muted" />
            </span>
            <span class="row__body">
              <span class="row__title">{{ channelTitle(channel, me?.id ?? '') }}</span>
            </span>
            <span v-if="badgeOf(channel)" class="row__badge">{{ badgeOf(channel) }}</span>
            <span v-else class="row__time">{{ formatRelativeTime(channel.last_message_at) }}</span>
          </button>
        </div>
      </div>

      <div class="page__foot">
        <NeumorphismButton variant="raised" :size="44" class="page__new" @click="emit('new-channel')">
          <NeumorphismIcon name="plus" size="sm" />
          新建频道
        </NeumorphismButton>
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

    <!-- ═══════════════ 底部导航 ═══════════════ -->
    <!-- 四项都是页面切换：同一套渲染、同一个 switchTab、同一个高亮态 -->
    <nav class="tabbar" aria-label="主导航">
      <button
        v-for="item in TAB_ITEMS"
        :key="item.key"
        type="button"
        class="tabbar__item"
        :class="{ 'tabbar__item--active': tab === item.key }"
        :aria-current="tab === item.key ? 'page' : undefined"
        @click="switchTab(item.key)"
      >
        <NeumorphismIcon :name="item.icon" size="sm" :tone="tab === item.key ? 'accent' : 'muted'" />
        <span class="tabbar__label">{{ item.label }}</span>
      </button>
    </nav>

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

/*
 * 这一整套只在 ≤768px 下被渲染（AppShell 的 v-if 判断），
 * 所以样式里不再写媒体查询——宽度条件由挂载与否表达，避免"两条判据"。
 * 唯一按设备变化的是安全区，用 @supports 式的 env() 兜底（桌面下取 0）。
 */
/*
 * 底栏是**悬浮**的（position: fixed），已经脱离文档流。所以页面自己必须
 * 让出那块空间，否则最后一屏内容会被它盖住——而且滚到底也滚不出来，
 * 因为滚动容器根本不知道自己被遮了。
 *
 * 三个量在这里定义、由 .tabbar 与 .mobile 共同消费：改一处就同时改了
 * "底栏多高"与"内容留多宽"，不会出现两边对不上。
 */
.mobile {
  --tabbar-height: 56px;
  /* 左右缩进：与屏幕边缘的等距留白（有刘海的横屏会自动让开，见 .tabbar） */
  --tabbar-inset: var(--et-pad-panel);
  /* 与屏幕底部的距离（手势条区域在 .tabbar 里另算） */
  --tabbar-gap: var(--et-pad-panel);

  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  grid-column: 1 / -1;

  /*
   * padding 而不是给 .page 加 margin-bottom：padding 让 flex 子项的可用
   * 高度直接缩短，滚动区自己就会在底栏上方结束。用 margin 的话滚动区
   * 仍然满高，只是被顶上去一截——滚到底还是会被遮。
   */
  padding-bottom: calc(
    var(--tabbar-height) + var(--tabbar-gap) + env(safe-area-inset-bottom, 0px)
  );
}


/* ── 底部导航 ────────────────────────────────────────────────── */
/*
 * 悬浮胶囊底栏。
 *
 * ## 为什么是 fixed 而不是贴在页面底部
 *
 * 贴底（原来那样）会把底栏算进文档流：页面高度 = 视口 - 底栏，滚动区到
 * 底栏就结束。悬浮之后底栏浮在内容之上，滚动内容能一直延伸到屏幕边缘，
 * 视觉上是"App 的操作层"，而不是"页面的一部分"——这也是 iOS/Android 原生
 * 应用里 tab bar 的常规形态。
 *
 * 代价是内容会被盖住，所以 `.mobile` 用 padding-bottom 让出了同等的空间。
 * 两个量都来自 `.mobile` 上的 CSS 变量，只可能同进同出。
 *
 * ## 等距
 *
 * `left`/`right` 用同一个 `--tabbar-inset`，所以左右到屏幕边缘的距离相等。
 * 外面再套一层 `max(…, env(safe-area-inset-*))`：横屏刘海机上，视觉边界是
 * **物理边缘**，只按 12px 算会让底栏压进刘海里。max() 在有刘海时取安全区、
 * 没有刘海时取 12px，两种情况下"到可见边缘等距"都成立。
 *
 * ## 一字排开
 *
 * `flex-direction: row`（图标与文字并排），而不是原来的一上一下。4 个位置
 * 在 390px 屏上每个 91px，图标 20 + 间距 6 + 两个汉字 24 = 50px，还有余量。
 *
 * ## 不用 NeumorphismButton
 *
 * 导航项需要"无背景、仅当前项变色 + 凹陷"的表现，而按钮组件在触屏下限
 * （44×44）下会被规则二次改写尺寸。直接写一个受控的命中区更准。
 */
.tabbar {
  position: fixed;
  left: max(var(--tabbar-inset), env(safe-area-inset-left, 0px));
  right: max(var(--tabbar-inset), env(safe-area-inset-right, 0px));
  bottom: calc(var(--tabbar-gap) + env(safe-area-inset-bottom, 0px));
  /*
   * 层级：在页面内容之上，在抽屉/弹窗之下。
   * `--nm-z-dropdown`(100) 正好在这个位置——抽屉是 `--nm-z-overlay`(400)，
   * 所以设置抽屉盖上来时底栏会被正确遮住。
   */
  z-index: var(--nm-z-dropdown);

  height: var(--tabbar-height);
  display: flex;
  align-items: center;
  gap: var(--et-gap-stack);
  padding: var(--et-gap-stack);
  border-radius: var(--nm-border-radius-full);

  background-color: var(--nm-surface-color);
  /*
   * 凸起阴影比页面里的卡片更"厚"一点（8/14 而不是 6/6）：它是浮在内容
   * 之上的操作层，需要更强的距离感才不会被下面的消息气泡糊成一片。
   */
  box-shadow:
    3px 3px 10px var(--nm-shadow-dark),
    -2px -2px 8px var(--nm-shadow-light);
}

.tabbar__item {
  appearance: none;
  border: 0;
  background: transparent;
  /* 等分剩余宽度（不写 flex-basis，靠 flex: 1 自己摊平） */
  flex: 1;
  min-width: 0;
  height: 100%;
  /* 一字排开：图标在左、文字在右 */
  display: flex;
  flex-direction: row;
  align-items: center;
  justify-content: center;
  gap: var(--et-gap-stack);
  padding: 0 var(--et-gap-tight);
  border-radius: var(--nm-border-radius-full);
  color: var(--nm-text-placeholder);
  /* 字号提到 sm：比原来的 xs 大一号，因为文字现在与图标并排，横向空间宽裕 */
  font-size: var(--nm-font-sm);
  cursor: pointer;
  transition:
    color var(--nm-transition-fast),
    box-shadow var(--nm-transition-fast),
    background-color var(--nm-transition-fast);

  /* 当前项：凹陷 + 主色文字，与侧栏"按下去=选中"是同一套语汇 */
  &--active {
    color: var(--nm-accent-text);
    background-color: var(--nm-surface-raised);
    box-shadow:
      inset 2px 2px 5px var(--nm-shadow-dark),
      inset -1px -1px 3px var(--nm-shadow-light);
  }

  /*
   * 按下反馈：悬浮层没有"贴边"的视觉锚点，不给即时反馈会显得点空了。
   * 这里用轻微下沉（transform）而不是改阴影——改阴影与 `--active` 的
   * 凹陷态会打架，下沉不会。
   */
  &:active {
    transform: scale(0.96);
  }
}

.tabbar__label {
  line-height: 1;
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
