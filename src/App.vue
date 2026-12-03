<script setup lang="ts">
/**
 * 根组件：主题上下文 + Toast Provider + 登录态路由。
 *
 * 没有 vue-router：这个应用只有"登录 / 主界面"两个状态，用一个 session.status
 * 切换比引入路由表更直接，也避免为两个页面维护一套路径约定。
 *
 * provideTheme 在根组件调用一次，整个组件树（含侧栏的主题开关）共享同一个
 * theme/isDark；同时 useTheme 内部会把 data-theme 同步到 <html>，
 * 这样 Teleport 到 body 的 Modal / Toast 也能正确继承暗色变量。
 */
import { computed, onMounted } from 'vue'
import { NeumorphismSpinner, NeumorphismToastProvider } from '@echolab-auto/ui-frame'
import { provideTheme } from '@echolab-auto/ui-frame/composables/useTheme'
import AppShell from './components/AppShell.vue'
import { restore, session } from './stores/session'
import LoginView from './views/LoginView.vue'

const { isDark } = provideTheme()

const status = computed(() => session.status)

onMounted(() => {
  // 刷新后带着 localStorage 里的 token 自动恢复；失败会回到登录页
  void restore()
})
</script>

<template>
  <div class="app-root" :data-theme="isDark ? 'dark' : undefined">
    <NeumorphismToastProvider position="top-right" :max-count="4" />

    <div v-if="status === 'restoring'" class="app-root__boot">
      <NeumorphismSpinner :size="26" label="正在恢复会话" />
      <span>正在恢复会话…</span>
    </div>

    <AppShell v-else-if="status === 'authenticated'" />
    <LoginView v-else />
  </div>
</template>

<style scoped lang="scss">
.app-root {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background-color: var(--nm-bg-color);
  color: var(--nm-text-primary);
  transition:
    background-color var(--nm-transition-slow),
    color var(--nm-transition-slow);
}

.app-root__boot {
  margin: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--nm-spacing-sm);
  font-size: var(--nm-font-sm);
  color: var(--nm-text-secondary);
}
</style>
