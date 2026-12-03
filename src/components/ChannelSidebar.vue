<script setup lang="ts">
/**
 * 左栏：工作区 + 频道列表 + "我"。
 *
 * 频道按 kind 分组用图标区分（公开=消息气泡 / 私有=锁 / 单聊=人），
 * 而不是给每行加一段文字标签——列表要能一眼扫过，标签会挤占名字宽度。
 * 最近消息时间用相对格式（今天时刻 / 昨天 / 周几），这是 IM 侧栏的惯例。
 */
import { computed } from 'vue'
import {
  NeumorphismAvatar,
  NeumorphismButton,
  NeumorphismIcon,
  NeumorphismThemeToggle,
} from '@echolab-auto/ui-frame'
import { useTheme } from '@echolab-auto/ui-frame/composables/useTheme'
import type { Channel } from '../api/types'
import {
  channelTitle,
  dmChannels,
  roomChannels,
  setCurrentChannel,
  channelState,
} from '../stores/channels'
import { logout, session } from '../stores/session'
import { formatRelativeTime, initialsOf } from '../utils/format'

const emit = defineEmits<{ (e: 'new-channel'): void }>()

// 主题上下文来自 App.vue 的 provideTheme，切换后整个组件树 + document 同步
const { theme, setTheme } = useTheme()

const workspaceName = computed(() => session.workspace?.name ?? 'EchoTeam')
const me = computed(() => session.me)

function selectChannel(channel: Channel): void {
  setCurrentChannel(channel.id)
}

function channelIcon(channel: Channel): 'message' | 'lock' | 'users' {
  if (channel.kind === 'dm') return 'users'
  if (channel.kind === 'private') return 'lock'
  return 'message'
}

function channelHint(channel: Channel): string {
  if (channel.topic !== '') return channel.topic
  if (channel.kind === 'private') return '私有频道'
  if (channel.kind === 'dm') return '单聊'
  return '公开频道'
}
</script>

<template>
  <aside class="sidebar">
    <header class="sidebar__workspace">
      <NeumorphismAvatar
        :initials="initialsOf(workspaceName)"
        :size="34"
        shape="rounded"
        class="sidebar__workspace-avatar"
      />
      <div class="sidebar__workspace-text">
        <span class="sidebar__workspace-name">{{ workspaceName }}</span>
        <span class="sidebar__workspace-desc">
          {{ session.workspace?.description || 'Agent 也是一等成员' }}
        </span>
      </div>
    </header>

    <NeumorphismButton
      class="sidebar__new"
      variant="raised"
      :size="32"
      aria-label="新建频道"
      @click="emit('new-channel')"
    >
      <NeumorphismIcon name="plus" size="sm" />
      新建频道
    </NeumorphismButton>

    <nav class="sidebar__nav" aria-label="频道列表">
      <div class="sidebar__group">
        <span class="sidebar__group-title">频道</span>
        <button
          v-for="channel in roomChannels"
          :key="channel.id"
          type="button"
          class="channel"
          :class="{ 'channel--active': channel.id === channelState.currentChannelId }"
          :title="channelHint(channel)"
          @click="selectChannel(channel)"
        >
          <NeumorphismIcon
            :name="channelIcon(channel)"
            size="sm"
            class="channel__icon"
            :tone="channel.id === channelState.currentChannelId ? 'accent' : 'muted'"
          />
          <span class="channel__name">{{ channelTitle(channel, me?.id ?? '') }}</span>
          <span v-if="channel.last_seq === 0" class="channel__badge">新</span>
          <span class="channel__time">{{ formatRelativeTime(channel.last_message_at) }}</span>
        </button>
        <p v-if="roomChannels.length === 0" class="sidebar__empty">还没有频道</p>
      </div>

      <div v-if="dmChannels.length > 0" class="sidebar__group">
        <span class="sidebar__group-title">单聊</span>
        <button
          v-for="channel in dmChannels"
          :key="channel.id"
          type="button"
          class="channel"
          :class="{ 'channel--active': channel.id === channelState.currentChannelId }"
          :title="channelHint(channel)"
          @click="selectChannel(channel)"
        >
          <NeumorphismIcon
            name="users"
            size="sm"
            class="channel__icon"
            :tone="channel.id === channelState.currentChannelId ? 'accent' : 'muted'"
          />
          <span class="channel__name">{{ channelTitle(channel, me?.id ?? '') }}</span>
          <span class="channel__time">{{ formatRelativeTime(channel.last_message_at) }}</span>
        </button>
      </div>
    </nav>

    <footer class="sidebar__me">
      <NeumorphismAvatar :initials="initialsOf(me?.display_name ?? '我')" :size="30" shape="circle" />
      <div class="sidebar__me-text">
        <span class="sidebar__me-name">{{ me?.display_name ?? '未登录' }}</span>
        <span class="sidebar__me-username">@{{ me?.username ?? '-' }}</span>
      </div>
      <NeumorphismThemeToggle :model-value="theme" :size="5" @update:model-value="setTheme" />
      <NeumorphismButton
        variant="ghost"
        shape="square"
        :size="28"
        aria-label="退出登录"
        title="退出登录"
        @click="logout()"
      >
        <NeumorphismIcon name="arrow-right" size="sm" />
      </NeumorphismButton>
    </footer>
  </aside>
</template>

<style scoped lang="scss">
.sidebar {
  display: flex;
  flex-direction: column;
  min-height: 0;
  padding: var(--nm-spacing-md) var(--nm-spacing-sm) var(--nm-spacing-sm);
  gap: var(--nm-spacing-sm);
  background-color: var(--nm-surface-color);
  border-right: 1px solid var(--nm-shadow-dark);
  box-shadow: 1px 0 0 var(--nm-shadow-light);
}

.sidebar__workspace {
  display: flex;
  align-items: center;
  gap: var(--nm-spacing-sm);
  padding: 0 var(--nm-spacing-xs);
  min-width: 0;
}

.sidebar__workspace-avatar {
  flex: none;
}

.sidebar__workspace-text {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.sidebar__workspace-name {
  font-size: var(--nm-font-lg);
  font-weight: 700;
  color: var(--nm-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sidebar__workspace-desc {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sidebar__new {
  margin: 0 var(--nm-spacing-xs);
  width: calc(100% - var(--nm-spacing-md));
  justify-content: center;
}

.sidebar__nav {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: var(--nm-spacing-12);
  padding: var(--nm-spacing-xs);
  scrollbar-width: thin;
}

.sidebar__group {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.sidebar__group-title {
  padding: 0 var(--nm-spacing-sm);
  font-size: var(--nm-font-xs);
  font-weight: 600;
  color: var(--nm-text-placeholder);
  letter-spacing: 0.06em;
}

.sidebar__empty {
  margin: 0;
  padding: var(--nm-spacing-xs) var(--nm-spacing-sm);
  font-size: var(--nm-font-xs);
  color: var(--nm-text-disabled);
}

.channel {
  appearance: none;
  border: 0;
  background: transparent;
  display: flex;
  align-items: center;
  gap: var(--nm-spacing-xs);
  width: 100%;
  padding: 6px var(--nm-spacing-sm);
  border-radius: var(--nm-border-radius-sm);
  color: var(--nm-text-secondary);
  font-size: var(--nm-font-base);
  text-align: left;
  cursor: pointer;
  transition:
    background-color var(--nm-transition-fast),
    color var(--nm-transition-fast);

  &:hover {
    color: var(--nm-text-primary);
    background-color: color-mix(in srgb, var(--nm-shadow-ambient-md) 70%, transparent);
  }

  // 当前频道：凹陷 + 主色强调文字，用"按下去"表达选中
  &--active {
    color: var(--nm-text-primary);
    font-weight: 600;
    background-color: var(--nm-surface-raised);
    box-shadow:
      inset 2px 2px 5px var(--nm-shadow-dark),
      inset -1px -1px 3px var(--nm-shadow-light);
  }
}

.channel__icon {
  flex: none;
}

.channel__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.channel__time {
  flex: none;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-disabled);
  font-variant-numeric: tabular-nums;
}

.channel__badge {
  flex: none;
  font-size: 9px;
  line-height: 1;
  padding: 2px 4px;
  border-radius: var(--nm-border-radius-full);
  color: var(--nm-text-on-primary);
  background-color: var(--nm-primary-color);
}

.sidebar__me {
  display: flex;
  align-items: center;
  gap: var(--nm-spacing-xs);
  padding: var(--nm-spacing-sm) var(--nm-spacing-xs) 0;
  border-top: 1px solid var(--nm-shadow-dark);
  box-shadow: 0 -1px 0 var(--nm-shadow-light);
}

.sidebar__me-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.sidebar__me-name {
  font-size: var(--nm-font-sm);
  font-weight: 600;
  color: var(--nm-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sidebar__me-username {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  font-family: var(--nm-font-mono);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
