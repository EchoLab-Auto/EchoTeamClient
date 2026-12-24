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
import { computed, onMounted, ref, watch } from 'vue'
import { NeumorphismSpinner, NeumorphismToastProvider } from '@echolab-auto/ui-frame'
import { provideTheme } from '@echolab-auto/ui-frame/composables/useTheme'
import AppShell from './components/AppShell.vue'
import { restore, session } from './stores/session'
import LoginView from './views/LoginView.vue'

const { isDark } = provideTheme()

const status = computed(() => session.status)

/**
 * 登录成功 → 主界面的交接。
 *
 * 不能一置 `authenticated` 就换掉登录页：先让登录卡片「沉回背景平面」退场
 * （见 LoginView 的 `leaving`，时长由它掌握、演完回 `leave-end`），
 * 然后才挂 AppShell。
 *
 * 只拦「从登录页进来」（anonymous → authenticated）。刷新恢复走的是
 * restoring → authenticated，那时登录页本来就没挂载，不该白等这一拍；
 * 其它状态（例如退场途中被登出）把交接旗标收回去即可。
 */
const loginLeaving = ref(false)

watch(status, (next, previous) => {
  if (next === 'authenticated' && previous === 'anonymous') loginLeaving.value = true
  else if (next !== 'authenticated') loginLeaving.value = false
})

/**
 * 兜底禁止缩放。
 *
 * `<meta name="viewport">` 里的 `user-scalable=no` 已经覆盖了绝大多数情况，
 * 但 **iOS 10+ 的 Safari/WKWebView 会主动忽略它**（无障碍考虑，官方立场是
 * "页面不该剥夺用户的缩放能力"）。桌面浏览器的 Ctrl+滚轮同理。
 *
 * 所以再补两条：
 * - `gesturestart/gesturechange/gestureend`：Safari 的双指捏合专用事件，
 *   只有它会触发整页缩放（普通 touchmove 不会）。preventDefault 掉即可。
 * - `wheel` + `ctrlKey`：桌面浏览器/触控板捏合走的是这条路径。
 *
 * 为什么值得这么做：这是个**类 App 界面**，底栏、抽屉、补全列表全都按视口
 * 尺寸算位置。一旦用户捏合放大，固定定位的元素会停在原地而内容放大，看起来
 * 像布局坏了；而且没有"缩回去"的自然手势（用户往往只能杀掉重开）。
 */
function preventZoom(): void {
  const stop = (event: Event): void => event.preventDefault()
  // `passive: false` 是必须的：默认的被动监听器里 preventDefault 无效
  window.addEventListener('gesturestart', stop, { passive: false })
  window.addEventListener('gesturechange', stop, { passive: false })
  window.addEventListener('gestureend', stop, { passive: false })
  window.addEventListener(
    'wheel',
    event => {
      if (event.ctrlKey) event.preventDefault()
    },
    { passive: false }
  )
}

onMounted(() => {
  preventZoom()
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

    <AppShell v-else-if="status === 'authenticated' && !loginLeaving" />
    <LoginView v-else :leaving="loginLeaving" @leave-end="loginLeaving = false" />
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
