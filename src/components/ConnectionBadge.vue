<script setup lang="ts">
/**
 * 顶部连接状态徽标。
 *
 * 状态来源是 ws.ts 的 ConnectionState（单一真相），这里只做文案映射：
 * 状态点用 connecting 的呼吸脉冲表达"正在尝试"，重连时把次数与倒计时写出来，
 * 让用户知道系统在自愈，而不是"卡住了"。
 */
import { computed } from 'vue'
import { NeumorphismStatusDot } from '@echolab-auto/ui-frame'
import type { ConnectionState } from '../api/ws'

const props = defineProps<{ state: ConnectionState }>()

const dotStatus = computed<'online' | 'offline' | 'busy' | 'connecting'>(() => {
  switch (props.state.status) {
    case 'open':
      return 'online'
    case 'connecting':
    case 'reconnecting':
      return 'connecting'
    default:
      return 'offline'
  }
})

const label = computed<string>(() => {
  switch (props.state.status) {
    case 'open':
      return '实时已连接'
    case 'connecting':
      return '连接中…'
    case 'reconnecting': {
      const seconds = props.state.retryInMs !== undefined
        ? Math.max(1, Math.round(props.state.retryInMs / 1000))
        : null
      return seconds === null
        ? `重连中（第 ${props.state.attempt} 次）`
        : `重连中（第 ${props.state.attempt} 次，${seconds}s 后重试）`
    }
    case 'closed':
      return '连接已断开'
    default:
      return '未连接'
  }
})

const hint = computed<string>(() => {
  switch (props.state.status) {
    case 'open':
      return 'WebSocket 实时通道正常，消息与流式增量会即时到达'
    case 'reconnecting':
      return '连接中断，客户端正在指数退避重连（上限 10s）'
    case 'closed':
      return '连接已关闭，请刷新页面或重新登录'
    default:
      return '正在建立 WebSocket 实时通道'
  }
})
</script>

<template>
  <span class="conn-badge" :class="`conn-badge--${state.status}`" :title="hint">
    <NeumorphismStatusDot :status="dotStatus" :size="8" :pulse="dotStatus !== 'online'" />
    <span class="conn-badge__text">{{ label }}</span>
  </span>
</template>

<style scoped lang="scss">
.conn-badge {
  display: inline-flex;
  align-items: center;
  gap: var(--nm-spacing-xs);
  padding: 3px var(--nm-spacing-10);
  border-radius: var(--nm-border-radius-full);
  font-size: var(--nm-font-xs);
  color: var(--nm-text-secondary);
  background-color: var(--nm-surface-raised);
  box-shadow:
    2px 2px 6px var(--nm-shadow-dark),
    -2px -2px 6px var(--nm-shadow-light);
  white-space: nowrap;

  &--open {
    color: var(--nm-text-primary);
  }

  &--reconnecting,
  &--connecting {
    color: var(--nm-color-warning);
  }

  &--closed {
    color: var(--nm-color-error);
  }
}

.conn-badge__text {
  font-variant-numeric: tabular-nums;
}
</style>
