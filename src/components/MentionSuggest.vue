<script setup lang="ts">
/**
 * @ 成员补全列表（纯展示 + 点击选择）。
 *
 * 键盘上下选择、Enter 确认放在 ComposerBar：那是输入框的所有者，
 * 需要在 window 捕获阶段拦截按键，才能抢在 ChatComposer 的"Enter 发送"之前生效。
 * 这里只负责渲染与鼠标交互，保持哑组件。
 */
import { NeumorphismAvatar, NeumorphismTag } from '@echolab-auto/ui-frame'
import type { Member } from '../api/types'
import { initialsOf } from '../utils/format'

defineProps<{ members: Member[]; activeIndex: number }>()

const emit = defineEmits<{ (e: 'pick', member: Member): void }>()
</script>

<template>
  <div class="mention" role="listbox" aria-label="成员补全">
    <button
      v-for="(member, index) in members"
      :key="member.id"
      type="button"
      class="mention__item"
      :class="{ 'mention__item--active': index === activeIndex }"
      role="option"
      :aria-selected="index === activeIndex"
      @mousedown.prevent
      @click="emit('pick', member)"
    >
      <NeumorphismAvatar :initials="initialsOf(member.display_name)" :size="22" shape="circle" />
      <span class="mention__name">{{ member.display_name }}</span>
      <span class="mention__username">@{{ member.username }}</span>
      <NeumorphismTag v-if="member.kind === 'agent'" variant="primary" :size="10" rounded>
        Agent
      </NeumorphismTag>
    </button>
  </div>
</template>

<style scoped lang="scss">
.mention {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
  padding: var(--et-pad-row);
  border-radius: var(--nm-border-radius-md);
  background-color: var(--nm-surface-raised);
  box-shadow:
    6px 6px 18px var(--nm-shadow-dark),
    -4px -4px 14px var(--nm-shadow-light),
    0 0 0 1px var(--nm-shadow-ambient-subtle);
  max-height: 260px;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.mention__item {
  appearance: none;
  border: 0;
  background: transparent;
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  padding: var(--et-pad-row) var(--et-pad-panel);
  border-radius: var(--nm-border-radius-sm);
  color: var(--nm-text-primary);
  font-size: var(--nm-font-sm);
  text-align: left;
  cursor: pointer;

  &--active,
  &:hover {
    background-color: var(--nm-chat-user-bg);
  }
}

.mention__name {
  min-width: 0;
  max-width: 140px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mention__username {
  color: var(--nm-text-placeholder);
  font-size: var(--nm-font-xs);
  font-family: var(--nm-font-mono);
}
</style>
