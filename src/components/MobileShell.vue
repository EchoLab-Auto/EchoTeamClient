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
import { countOf } from '../stores/unread'
import { formatRelativeTime, initialsOf } from '../utils/format'

/** 底部导航的两个页面。设置不在此列（它打开抽屉），见文件头说明。 */
export type MobileTab = 'chats' | 'account'

const props = defineProps<{ tab: MobileTab }>()
const emit = defineEmits<{
  (e: 'update:tab', value: MobileTab): void
  /** 进入聊天页：由 AppShell 渲染（它掌握 banner / 审批 / 输入区） */
  (e: 'open-channel', channelId: string): void
  (e: 'open-settings'): void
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
 * 只在这里 setCurrentChannel，AppShell 那边只负责切页面——导航���态（我在哪一页）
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

const TAB_ITEMS = [
  { key: 'chats' as const, label: '会话', icon: 'message' as const },
  { key: 'account' as const, label: '账号', icon: 'user' as const },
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

    <!-- ═══════════════ 账号页 ═══════════════ -->
    <section v-else class="page" aria-label="账号">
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
    <!--
      三个位置：会话 / 账号 是页面切换（有高亮态），设置是打开全屏抽屉
      （没有高亮态——它关掉之后你还在原来那一页，把"设置"标成当前页会
      让用户以为返回按钮该回到别处）。
    -->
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
      <button type="button" class="tabbar__item" @click="emit('open-settings')">
        <NeumorphismIcon name="gear" size="sm" tone="muted" />
        <span class="tabbar__label">设置</span>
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
 * 这一整套只在 ≤768px 下被渲染（AppShell 的 v-if 判断），
 * 所以样式里不再写媒体查询——宽度条件由挂载与否表达，避免"两条判据"。
 * 唯一按设备变化的是安全区，用 @supports 式的 env() 兜底（桌面下取 0）。
 */
.mobile {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  grid-column: 1 / -1;
}

.page {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.page__head {
  flex: none;
  display: flex;
  align-items: center;
  gap: var(--et-gap-block);
  padding: var(--et-pad-panel);
  padding-top: max(var(--et-pad-panel), env(safe-area-inset-top, 0px));
  border-bottom: 1px solid var(--nm-shadow-dark);
}

.page__head-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
}

.page__head-name {
  font-size: var(--nm-font-lg);
  font-weight: 700;
  color: var(--nm-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.page__head-desc {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.page__scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-section);
  padding: var(--et-pad-panel);
  scrollbar-width: thin;
}

.page__foot {
  flex: none;
  padding: var(--et-pad-panel);
  padding-bottom: max(var(--et-pad-panel), env(safe-area-inset-bottom, 0px));
  border-top: 1px solid var(--nm-shadow-dark);
}

.page__new {
  width: 100%;
  justify-content: center;
}

.group {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-stack);
}

.group__title {
  margin: 0;
  padding: 0 var(--et-gap-inline);
  display: flex;
  align-items: baseline;
  gap: var(--et-gap-inline);
  font-size: var(--nm-font-xs);
  font-weight: 600;
  letter-spacing: 0.06em;
  color: var(--nm-text-placeholder);
}

.group__count {
  font-variant-numeric: tabular-nums;
  letter-spacing: 0;
}

.group__empty {
  margin: 0;
  padding: var(--et-pad-row);
  font-size: var(--nm-font-xs);
  color: var(--nm-text-disabled);
}

/*
 * 列表行：64px 高。
 *
 * 侧栏的 32px 是按鼠标定的（一屏能看更多频道），手指点 32px 命中率明显不够，
 * 而且这一页的每一行是"进入对话"的唯一入口，值得给足高度。64 = 40 头像 + 上下 12。
 */
.row {
  appearance: none;
  border: 0;
  width: 100%;
  min-height: 64px;
  display: flex;
  align-items: center;
  gap: var(--et-gap-block);
  padding: var(--et-pad-row) var(--et-pad-panel);
  border-radius: var(--nm-border-radius-md);
  background-color: var(--nm-surface-raised);
  text-align: left;
  cursor: pointer;
  transition: background-color var(--nm-transition-fast);

  &:active {
    background-color: var(--nm-surface-color);
  }
}

.row__icon {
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

.row__body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
}

.row__title {
  font-size: var(--nm-font-base);
  font-weight: 600;
  color: var(--nm-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.row__sub {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.row__time {
  flex: none;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  font-variant-numeric: tabular-nums;
}

.row__badge {
  flex: none;
  min-width: 20px;
  height: 20px;
  padding: 0 var(--et-gap-inline);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--nm-border-radius-full);
  background-color: var(--nm-color-error);
  color: #fff;
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.card {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-stack);
  padding: var(--et-pad-panel);
  border-radius: var(--nm-border-radius-md);
  background-color: var(--nm-surface-raised);
  box-shadow:
    2px 2px 6px var(--nm-shadow-dark),
    -2px -2px 6px var(--nm-shadow-light);
}

.card--row {
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
}

.card__title {
  font-size: var(--nm-font-base);
  font-weight: 600;
  color: var(--nm-text-primary);
}

.card__label {
  font-size: var(--nm-font-base);
  color: var(--nm-text-primary);
}

.card__sub {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-secondary);
}

/* ── 底部导航 ────────────────────────────────────────────────── */
.tabbar {
  flex: none;
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: var(--et-gap-stack);
  padding: var(--et-pad-row) var(--et-pad-panel);
  /* 手势条区域：底部再多让出安全区，否则 Home 条会压在图标上 */
  padding-bottom: max(var(--et-pad-row), env(safe-area-inset-bottom, 0px));
  border-top: 1px solid var(--nm-shadow-dark);
  box-shadow: 0 -1px 0 var(--nm-shadow-light);
  background-color: var(--nm-surface-color);
}

/*
 * tab 按钮 56px 高：图标 20 + 标签 12 + 间距 4 + 上下内边距。
 * 不用 NeumorphismButton 是因为导航项需要"无背景、仅当前项变色"的表现，
 * 而那正是 ghost 变体在 44px 触屏下限下的形状——不如直接写一个 56px 的
 * 命中区，避免点击区域被组件的最小高度规则二次改写。
 */
.tabbar__item {
  appearance: none;
  border: 0;
  background: transparent;
  min-height: 56px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--et-gap-stack);
  border-radius: var(--nm-border-radius-sm);
  color: var(--nm-text-placeholder);
  font-size: var(--nm-font-xs);
  cursor: pointer;
  transition: color var(--nm-transition-fast);

  /* 当前项：凹陷底 + 主色文字，与侧栏"按下去=选中"的语汇一致 */
  &--active {
    color: var(--nm-accent-text);
    background-color: var(--nm-surface-raised);
    box-shadow:
      inset 2px 2px 5px var(--nm-shadow-dark),
      inset -1px -1px 3px var(--nm-shadow-light);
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
