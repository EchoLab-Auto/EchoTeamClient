<script setup lang="ts">
/**
 * 开发辅助工具：截图悬浮球。
 *
 * 开着的时候浮在页面右下角（Teleport 到 body，层级压过抽屉 / 弹窗的遮罩——
 * 这样打开设置抽屉时也点得到它）。**点一下展开一个小菜单，两个选择**：
 * - 「截图」→ 抓一张当前页面 → 存进内置图库（`stores/devTools.ts`）并放进
 *   输入框的待发区（`stores/composerDraft.ts`）；
 * - 「选择图片」→ 打开系统选图（`<input type="file" accept="image/*">`），
 *   选中的图同样直接进输入框的待发区。
 *
 * 两条路都走 ComposerBar 的待发 chip（跟 ComposerBar 的「添加附件」完全一样）：
 * 写点字、回车才发出去。
 *
 * 它自己带 `data-shot-ignore`：截图时会被剔除，不会把自己拍进去。
 *
 * 还带 `data-nm-outside-click-ignore`（ui-frame 的「外点关闭」豁免标记）：
 * 点悬浮球 / 它的菜单**不算**「点了外面」——用户先展开某个下拉（组织切换、Select、
 * Popover、消息操作条…）再点球截图，那个下拉不会被收起来（截图里也就拍得到它）。
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { NeumorphismIcon, useToast } from '@echolab-auto/ui-frame'
import { currentChannel } from '../stores/channels'
import { stageComposerAttachment } from '../stores/composerDraft'
import { captureToGallery, devToolsState, shotFileName, shotGallery } from '../stores/devTools'

const toast = useToast({ maxCount: 4 })

/** 菜单是否展开（点球切换）。 */
const menuOpen = ref(false)
/** 正在截图（球上转圈）。 */
const busy = ref(false)
/** 隐藏的选图 input（「选择图片」那个菜单项点的就是它）。 */
const fileInputRef = ref<HTMLInputElement | null>(null)

const rootRef = ref<HTMLElement | null>(null)

function toggleMenu(): void {
  menuOpen.value = !menuOpen.value
}

function closeMenu(): void {
  menuOpen.value = false
}

async function takeScreenshot(): Promise<void> {
  closeMenu()
  if (busy.value) return
  if (currentChannel.value === null) {
    toast.addToast({ message: '先在左侧选一个频道，再截图', type: 'warning' })
    return
  }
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

function pickImage(): void {
  closeMenu()
  if (currentChannel.value === null) {
    toast.addToast({ message: '先在左侧选一个频道，再选图片', type: 'warning' })
    return
  }
  fileInputRef.value?.click()
}

/**
 * 选图回调：与 ComposerBar 的「添加附件」同一段 uploadFile（走待发 chip）。
 * 这里只把文件塞进 `composerDraft`，真正上传由 ComposerBar 做。
 */
function onFileChange(event: Event): void {
  const target = event.target
  if (!(target instanceof HTMLInputElement)) return
  const files = target.files
  if (files !== null && files.length > 0) {
    for (const file of Array.from(files)) stageComposerAttachment(file)
    toast.addToast({
      message:
        files.length === 1
          ? `已放进输入框：${files[0]?.name ?? '图片'}`
          : `已放进输入框：${files.length} 张图片`,
      type: 'success',
    })
  }
  // 清空 value：连续选同一张图也能再触发 change
  target.value = ''
}

/** 点菜单 / 球以外的任何地方 → 收起菜单。 */
function onDocumentPointerDown(event: PointerEvent): void {
  if (!menuOpen.value) return
  const root = rootRef.value
  if (root !== null && event.target instanceof Node && root.contains(event.target)) return
  menuOpen.value = false
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') menuOpen.value = false
}

onMounted(() => {
  document.addEventListener('pointerdown', onDocumentPointerDown, true)
  document.addEventListener('keydown', onKeydown)
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocumentPointerDown, true)
  document.removeEventListener('keydown', onKeydown)
})

// 悬浮球被关掉时把菜单也收起来（不然菜单会浮在页面上没入口可关）
watch(
  () => devToolsState.ballEnabled,
  enabled => {
    if (!enabled) menuOpen.value = false
  }
)
</script>

<template>
  <Teleport to="body">
    <div
      v-if="devToolsState.ballEnabled"
      ref="rootRef"
      class="dev-ball-root"
      data-shot-ignore
      data-nm-outside-click-ignore
    >
      <!--
        菜单：球上方弹出的一枚小卡片，两个动作。带 data-shot-ignore，截图时
        不会把菜单自己拍进去。
      -->
      <div v-if="menuOpen" class="dev-ball-menu" role="menu" aria-label="开发辅助工具">
        <button
          type="button"
          class="dev-ball-menu__item"
          role="menuitem"
          @click="takeScreenshot"
        >
          <NeumorphismIcon name="monitor" size="sm" />
          <span>截屏</span>
        </button>
        <button
          type="button"
          class="dev-ball-menu__item"
          role="menuitem"
          @click="pickImage"
        >
          <NeumorphismIcon name="image" size="sm" />
          <span>选择图片</span>
        </button>
      </div>

      <button
        type="button"
        class="dev-ball"
        :class="{ 'dev-ball--busy': busy }"
        :aria-expanded="menuOpen"
        aria-haspopup="menu"
        :title="menuOpen ? '收起' : '开发辅助工具：截屏 / 选择图片'"
        :aria-label="menuOpen ? '收起开发辅助工具菜单' : '打开开发辅助工具菜单'"
        @click="toggleMenu"
      >
        <NeumorphismIcon :name="busy ? 'spinner' : 'monitor'" size="sm" :spin="busy" />
        <span v-if="shotGallery.shots.length > 0" class="dev-ball__count">
          {{ shotGallery.shots.length }}
        </span>
      </button>

      <!-- 选图：accept=image/*，多选；隐藏的 input 由「选择图片」触发 -->
      <input
        ref="fileInputRef"
        type="file"
        class="dev-ball__file"
        accept="image/*"
        multiple
        @change="onFileChange"
      />
    </div>
  </Teleport>
</template>

<style scoped lang="scss">
.dev-ball-root {
  position: fixed;
  right: 22px;
  bottom: 140px;
  /* 压过抽屉 / 弹窗的遮罩（--nm-z-overlay 400），又低于 toast（500） */
  z-index: calc(var(--nm-z-overlay) + 20);
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: var(--et-gap-inline);
}

.dev-ball {
  position: relative;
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

/* 菜单：球上方的一枚小卡片，两项竖排 */
.dev-ball-menu {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 128px;
  padding: 4px;
  border-radius: var(--nm-border-radius-md);
  background-color: var(--nm-surface-raised);
  box-shadow:
    3px 4px 10px var(--nm-shadow-dark),
    -2px -2px 6px var(--nm-shadow-light);
}

.dev-ball-menu__item {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  padding: 8px 10px;
  border: 0;
  border-radius: var(--nm-border-radius-sm);
  background: transparent;
  color: var(--nm-text-primary);
  font-size: var(--nm-font-sm);
  text-align: left;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color var(--nm-transition-fast);

  &:hover {
    background-color: color-mix(in srgb, var(--nm-text-primary) 8%, transparent);
  }

  .nm-icon {
    color: var(--nm-accent-text);
  }
}

.dev-ball__file {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  border: 0;
  clip-path: inset(50%);
  overflow: hidden;
  white-space: nowrap;
}

@media (max-width: 768px) {
  .dev-ball-root {
    right: 14px;
    bottom: calc(120px + env(safe-area-inset-bottom, 0px));
  }

  /* 触屏：菜单项抬高到 44 的命中区 */
  .dev-ball-menu__item {
    min-height: 44px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .dev-ball,
  .dev-ball-menu__item {
    transition: none;
  }
}
</style>
