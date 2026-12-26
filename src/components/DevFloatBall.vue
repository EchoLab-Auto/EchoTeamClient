<script setup lang="ts">
/**
 * 开发辅助工具：截图悬浮球。
 *
 * 开着的时候浮在页面右下角（Teleport 到 body，层级压过抽屉 / 弹窗的遮罩——
 * 这样打开设置抽屉时也点得到它）。点一下 → 抓一张当前页面 → 存进内置图库
 * （IndexedDB，`stores/devTools.ts`）**并立刻放进输入框的待发区**
 * （`stores/composerDraft.ts`）—— 截完就能写点字、回车发出去，不用再去设置里找。
 * 不写系统相册 / 文件。
 *
 * 它自己带 `data-shot-ignore`：截图时会被剔除，不会把自己拍进去。
 */
import { ref } from 'vue'
import { NeumorphismIcon, useToast } from '@echolab-auto/ui-frame'
import { stageComposerAttachment } from '../stores/composerDraft'
import { captureToGallery, devToolsState, shotFileName, shotGallery } from '../stores/devTools'

const toast = useToast({ maxCount: 4 })
const busy = ref(false)

async function take(): Promise<void> {
  if (busy.value) return
  busy.value = true
  try {
    const shot = await captureToGallery()
    if (shot === null) {
      toast.addToast({ message: devToolsState.error || '截图失败', type: 'error' })
      return
    }
    // 截图 → 待发附件：输入框上方出现 chip，写点字回车就发出去
    stageComposerAttachment(new File([shot.blob], shotFileName(shot), { type: 'image/png' }))
    toast.addToast({
      message: '截图已放进输入框，写点字后回车发送（也存进了内置图库）',
      type: 'success',
    })
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <Teleport to="body">
    <button
      v-if="devToolsState.ballEnabled"
      type="button"
      class="dev-ball"
      :class="{ 'dev-ball--busy': busy }"
      data-shot-ignore
      title="截图（存进内置图库）"
      aria-label="截图存进内置图库"
      @click="take"
    >
      <NeumorphismIcon :name="busy ? 'spinner' : 'monitor'" size="sm" :spin="busy" />
      <span v-if="shotGallery.shots.length > 0" class="dev-ball__count">
        {{ shotGallery.shots.length }}
      </span>
    </button>
  </Teleport>
</template>

<style scoped lang="scss">
.dev-ball {
  position: fixed;
  right: 22px;
  bottom: 140px;
  /* 压过抽屉 / 弹窗的遮罩（--nm-z-overlay 400），又低于 toast（500） */
  z-index: calc(var(--nm-z-overlay) + 20);
  width: 44px;
  height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 0;
  border-radius: 50%;
  color: var(--nm-accent-text);
  background-color: var(--nm-surface-raised);
  box-shadow:
    2px 2px 6px var(--nm-shadow-dark),
    -2px -2px 6px var(--nm-shadow-light);
  cursor: pointer;
  touch-action: none;
  user-select: none;
  transition:
    box-shadow var(--nm-transition-fast),
    transform var(--nm-transition-fast);

  &:hover {
    transform: translateY(-1px);
    box-shadow:
      3px 3px 8px var(--nm-shadow-dark),
      -2px -2px 6px var(--nm-shadow-light);
  }

  &:active {
    transform: translateY(0);
    box-shadow:
      inset 2px 2px 5px var(--nm-shadow-dark),
      inset -1px -1px 4px var(--nm-shadow-light);
  }

  &--busy {
    cursor: progress;
  }
}

.dev-ball__count {
  position: absolute;
  top: -4px;
  right: -4px;
  min-width: 18px;
  height: 18px;
  padding: 0 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--nm-border-radius-full);
  background-color: var(--nm-accent-text);
  color: var(--nm-text-on-primary, #fff);
  font-size: 10px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  line-height: 1;
}

@media (max-width: 768px) {
  .dev-ball {
    right: 14px;
    bottom: calc(120px + env(safe-area-inset-bottom, 0px));
  }
}

@media (prefers-reduced-motion: reduce) {
  .dev-ball {
    transition: none;
  }
}
</style>
