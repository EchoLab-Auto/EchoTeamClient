<script setup lang="ts">
/**
 * 更新提示条：贴在主界面顶部，一条横幅把「有新版本」讲清楚并给出一个动作。
 *
 * 为什么不复用 `NeumorphismAlert`（AppShell 里已经在用的那个）：那是"报错
 * 提示"，5 秒自动消失、不承载操作。更新提示必须**一直待在屏幕上直到用户做
 * 决定**——自动消失等于用户永远不知道该更新，而这个功能存在的全部意义就是
 * 让用户看见它。
 *
 * 三种形态对应三步：
 * - `available`：说清新版本是什么、多大、要不要重启，两个按钮（更新 / 以后再说）
 * - `downloading` / `installing`：不给按钮，避免重复点击把两次更新叠起来
 * - `error`：把失败原因原样显示，用户可以重试
 */
import { computed } from 'vue'
import { NeumorphismButton, NeumorphismIcon } from '@echolab-auto/ui-frame'
import { apply, dismiss, flavor, isAndroid, update, type UpdateState } from '../stores/update'

const busy = computed(() => update.phase === 'downloading' || update.phase === 'installing')
const isWeb = computed(() => flavor() === 'web')

/** 人类可读的体积。安装包 50~120 MB 常见，MB 起步就够。 */
const sizeText = computed<string>(() => {
  const release = update.release
  if (release === null || release.size <= 0) return ''
  const mb = release.size / (1024 * 1024)
  if (mb >= 1) return `${mb.toFixed(1)} MB`
  return `${Math.max(1, Math.round(release.size / 1024))} KB`
})

const title = computed<string>(() => {
  const release = update.release
  switch (update.phase) {
    case 'downloading':
      return '正在下载新版本…'
    case 'installing':
      if (isWeb.value) return '正在刷新到新版本…'
      // Android 不会"自动重启"：它把 APK 交给系统安装器，用户点完安装后由
      // 系统杀掉旧进程。写成"自动重启"是承诺一件这个平台做不到的事。
      if (isAndroid) return '请在弹出的安装界面点「安装」'
      return '正在安装，程序会自动重启'
    case 'error':
      return '更新没能完成'
    default:
      return release === null ? '有新版本可用' : `新版本 ${release.version} 可用`
  }
})

/**
 * 说明文字要回答用户唯一真正关心的问题：**点下去会发生什么**。
 *
 * 网页形态只能刷新（做不到替换自己），如果写「自动安装」就是骗人——用户点完
 * 发现只是页面闪了一下，下次就不会再信这个按钮。
 */
const detail = computed<string>(() => {
  const release = update.release
  switch (update.phase) {
    case 'downloading':
      return sizeText.value === ''
        ? '下载完成后会自动安装并重启。'
        : `${sizeText.value} · 下载完成后会自动安装并重启。`
    case 'installing':
      if (isWeb.value) return '页面马上重新加载。'
      if (isAndroid) {
        return '安装包已下载并校验通过。若没看到安装界面，去系统设置里给本应用开启「安装未知应用」后重试。'
      }
      return '请稍等，结束后会自动打开新版本。'
    case 'error':
      return update.error ?? '未知原因。'
    default: {
      if (release === null) return ''
      const lines: string[] = []
      // Android 拉起安装器后回到 available，用这句说明"刚才发生了什么"
      if (update.notice !== null) lines.push(update.notice)
      const notes = release.notes.trim()
      if (notes !== '') lines.push(notes)
      if (isWeb.value) {
        lines.push('点「立即更新」会重新加载页面。')
      } else if (isAndroid) {
        // Android 不会"自己重启"：它把 APK 交给系统安装器，装完由系统换掉进程。
        // 承诺"自动重启"是骗人，用户装完回到桌面才发现还得自己点开。
        lines.push(
          sizeText.value === ''
            ? '点「立即更新」会下载并校验安装包，然后打开系统安装界面。'
            : `点「立即更新」会下载（${sizeText.value}）并校验安装包，然后打开系统安装界面。`
        )
      } else {
        lines.push(
          sizeText.value === ''
            ? '点「立即更新」会在后台下载并自动装好，装完程序自己重启。'
            : `点「立即更新」会在后台下载（${sizeText.value}）并自动装好，装完程序自己重启。`
        )
      }
      return lines.join(' ')
    }
  }
})

async function onApply(): Promise<void> {
  await apply()
}

function onDismiss(): void {
  dismiss()
}

/** 给模板用的类型收窄（`update` 是 reactive 的 UpdateState）。 */
const state = update as UpdateState
</script>

<template>
  <div class="update-bar" :class="`update-bar--${state.phase}`" role="status">
    <span class="update-bar__icon" aria-hidden="true">
      <NeumorphismIcon
        :name="state.phase === 'error' ? 'warning' : 'download'"
        size="sm"
        :tone="state.phase === 'error' ? 'error' : 'accent'"
      />
    </span>

    <div class="update-bar__body">
      <p class="update-bar__title">{{ title }}</p>
      <p class="update-bar__detail">{{ detail }}</p>
    </div>

    <div class="update-bar__actions">
      <NeumorphismButton
        v-if="!busy"
        variant="primary"
        :size="30"
        @click="onApply"
      >
        {{ state.phase === 'error' ? '重试' : '立即更新' }}
      </NeumorphismButton>
      <NeumorphismButton v-if="!busy" variant="ghost" :size="30" @click="onDismiss">
        以后再说
      </NeumorphismButton>
      <span v-else class="update-bar__busy">处理中…</span>
    </div>
  </div>
</template>

<style scoped lang="scss">
.update-bar {
  display: flex;
  align-items: flex-start;
  gap: var(--et-gap-inline);
  padding: var(--et-pad-row) var(--et-pad-panel);
  border-radius: var(--nm-border-radius-md);
  background-color: var(--nm-surface-raised);
  box-shadow:
    4px 4px 10px var(--nm-shadow-dark),
    -4px -4px 10px var(--nm-shadow-light);
  // 不自动消失：用户没做决定之前它一直在（见组件顶部说明）
  flex-shrink: 0;

  &--error {
    box-shadow:
      4px 4px 10px var(--nm-shadow-dark),
      -4px -4px 10px var(--nm-shadow-light),
      inset 2px 0 0 var(--nm-color-error);
  }

  &--installing,
  &--downloading {
    // 进行中不给按钮，用一点透明度暗示"这会儿别的地方也点不了"
    opacity: 0.92;
  }
}

.update-bar__icon {
  display: inline-flex;
  align-items: center;
  color: var(--nm-color-primary);
  padding-top: var(--et-gap-tight);
}

.update-bar__body {
  flex: 1;
  min-width: 0;
}

.update-bar__title {
  margin: 0;
  font-size: var(--nm-font-sm);
  font-weight: 600;
  color: var(--nm-text-primary);
}

.update-bar__detail {
  margin: var(--et-gap-tight) 0 0;
  font-size: var(--nm-font-xs);
  line-height: 1.5;
  color: var(--nm-text-secondary);
  // 发行说明可能很长，最多两行——再多就把聊天界面挤没了
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.update-bar__actions {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  flex-shrink: 0;
}

.update-bar__busy {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-secondary);
  white-space: nowrap;
}
</style>
