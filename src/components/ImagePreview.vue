<script setup lang="ts">
/**
 * 图片预览浮层：深色遮罩 + 居中大图 + 一条底栏（文件名 / 下载 / 关闭），
 * 并带一组标注工具（画笔、矩形、箭头、撤销、清空、颜色）。
 *
 * ## 为什么是 canvas 而不是 SVG 叠层
 *
 * 标注要能「完成」成一张新图（待发图片替换回输入框），canvas 的 `toBlob`
 * 直接给结果；SVG 还得再光栅化一遍。预览时也只是画在 canvas 上，不需要
 * 额外的合成步骤。
 *
 * ## 坐标
 *
 * 标注的坐标一律是「相对图片的 0..1」，线宽是「占图片宽度的比例」：
 * canvas 的像素尺寸 = 图片原始尺寸（保存下来是全分辨率），CSS 上按 `scale`
 * 缩放显示。指针坐标按 `getBoundingClientRect()` 换算成 0..1 —— 缩放多少、
 * dpr 多少都不影响落点。
 *
 * ## 缩放
 *
 * `scale` = 显示像素 / 图片像素（1 = 原始大小）。初始 `scale = 0` 表示 "还没
 * 量过"：这时 canvas 走 CSS 的 max-width / max-height（老行为），量一次它的
 * 显示宽度就得到「适应窗口」的 `fitScale`，然后改成显式宽高。
 * 滚轮（以指针为锚点）、底栏的 − / + / 适应 都改它；放大后 stage 出现滚动条，
 * 也可以切到「移动」工具直接拖。
 *
 * ## 两种出路
 *
 * - `下载`：有标注 → 导出的 PNG；没标注 → 直接下载原图
 * - `applyLabel`（如「完成」）：emit('apply', blob)，由调用方决定拿去做什么
 *   （ComposerBar 用它把待发图片换成编辑后的版本）
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { NeumorphismIcon } from '@echolab-auto/ui-frame'
import type { IconName } from '@echolab-auto/ui-frame/icons'

type Tool = 'pen' | 'rect' | 'arrow' | 'move'

interface Pt {
  x: number
  y: number
}

interface Annotation {
  tool: Tool
  color: string
  /** 线宽占图片宽度的比例（缩放后看起来一样粗） */
  width: number
  /** pen：一路按下的点；rect / arrow：起点 + 终点 */
  points: Pt[]
}

const props = withDefaults(
  defineProps<{
    src: string
    name: string
    /** 给了就在底栏最右显示这个按钮（如「完成」）；点它 emit('apply', blob) */
    applyLabel?: string
  }>(),
  { applyLabel: '' },
)

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'apply', blob: Blob): void
}>()

const TOOLS: Array<{ key: Tool; label: string; icon: IconName }> = [
  { key: 'pen', label: '画笔', icon: 'pencil' },
  { key: 'rect', label: '矩形', icon: 'square' },
  { key: 'arrow', label: '箭头', icon: 'arrow-right' },
  { key: 'move', label: '移动', icon: 'pointer' },
]

const COLORS = ['#ff3b30', '#ffcc00', '#0a84ff']

/** 线宽：图片宽度的 0.4%（960 宽的预览里约 4px） */
const STROKE_RATIO = 0.004

const tool = ref<Tool>('pen')
const color = ref<string>(COLORS[0] as string)
const annotations = ref<Annotation[]>([])
const canUndo = computed<boolean>(() => annotations.value.length > 0)

const canvasRef = ref<HTMLCanvasElement | null>(null)
const stageRef = ref<HTMLDivElement | null>(null)
const failed = ref(false)

let image: HTMLImageElement | null = null
/** 正在画的这一笔（没进 annotations；抬手才提交） */
let draft: Annotation | null = null

// ─────────────────────────── 缩放 ───────────────────────────

/** 缩放上下限（相对原始像素） */
const ZOOM_MIN = 0.05
const ZOOM_MAX = 16
/** 底栏 − / + 一次的倍率 */
const ZOOM_STEP = 1.25

/**
 * 显示像素 / 图片像素。`0` = 还没量过（canvas 走 CSS 的 max-width/max-height
 * 自适应，量完第一次就变成「适应窗口」的 fitScale）。
 */
const scale = ref(0)
const fitScale = ref(0)
/** 图片原始像素尺寸（给显式宽高用：width = naturalW * scale） */
const naturalW = ref(0)
const naturalH = ref(0)
const zoomPercent = computed<string>(() =>
  scale.value > 0 ? `${Math.round(scale.value * 100)}%` : ''
)
const atFit = computed<boolean>(
  () => fitScale.value > 0 && Math.abs(scale.value - fitScale.value) < 1e-4
)

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value
}

// ─────────────────────────── 画 ───────────────────────────

function paint(ctx: CanvasRenderingContext2D, a: Annotation, w: number, h: number): void {
  if (a.points.length === 0) return
  const line = Math.max(1, a.width * w)
  ctx.save()
  ctx.strokeStyle = a.color
  ctx.fillStyle = a.color
  ctx.lineWidth = line
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'

  if (a.tool === 'pen') {
    const first = a.points[0] as Pt
    ctx.beginPath()
    ctx.moveTo(first.x * w, first.y * h)
    for (let i = 1; i < a.points.length; i += 1) {
      const p = a.points[i] as Pt
      ctx.lineTo(p.x * w, p.y * h)
    }
    if (a.points.length === 1) {
      // 只点了一下：画一个圆点（lineTo 同点画不出来）
      ctx.lineTo(first.x * w + 0.01, first.y * h + 0.01)
    }
    ctx.stroke()
  } else {
    const start = a.points[0] as Pt
    const end = a.points[a.points.length - 1] as Pt
    const x1 = start.x * w
    const y1 = start.y * h
    const x2 = end.x * w
    const y2 = end.y * h
    if (a.tool === 'rect') {
      ctx.strokeRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1))
    } else {
      ctx.beginPath()
      ctx.moveTo(x1, y1)
      ctx.lineTo(x2, y2)
      ctx.stroke()
      // 箭头两条翼：从端点往回、左右各偏 25°
      const angle = Math.atan2(y2 - y1, x2 - x1)
      const head = Math.max(line * 3.2, 6)
      const spread = Math.PI / 7
      ctx.beginPath()
      ctx.moveTo(x2, y2)
      ctx.lineTo(x2 - head * Math.cos(angle - spread), y2 - head * Math.sin(angle - spread))
      ctx.moveTo(x2, y2)
      ctx.lineTo(x2 - head * Math.cos(angle + spread), y2 - head * Math.sin(angle + spread))
      ctx.stroke()
    }
  }
  ctx.restore()
}

function redraw(): void {
  const canvas = canvasRef.value
  if (canvas === null || image === null) return
  const ctx = canvas.getContext('2d')
  if (ctx === null) return
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
  for (const a of annotations.value) paint(ctx, a, canvas.width, canvas.height)
  if (draft !== null) paint(ctx, draft, canvas.width, canvas.height)
}

// ─────────────────────────── 缩放 ───────────────────────────

/** 把 scale 夹到 [ZOOM_MIN, ZOOM_MAX]。 */
function clampScale(value: number): number {
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value))
}

/**
 * 以「屏幕上的某个点」为锚点改 scale：缩放后这个点底下还是同一块内容。
 *
 * 做法：记下锚点在画布上的相对位置（0..1）→ 改 scale → 等一帧 → 把
 * scrollLeft/Top 补齐到「锚点又回到原处」。stage 不滚动（图片比窗口小）时
 * scrollLeft 改不动，这时就是普通的居中缩放，没问题。
 */
async function zoomAt(next: number, clientX: number, clientY: number): Promise<void> {
  const canvas = canvasRef.value
  const stage = stageRef.value
  if (canvas === null || stage === null) return
  const clamped = clampScale(next)
  if (Math.abs(clamped - scale.value) < 1e-4) return

  const before = canvas.getBoundingClientRect()
  const fx = before.width > 0 ? (clientX - before.left) / before.width : 0.5
  const fy = before.height > 0 ? (clientY - before.top) / before.height : 0.5
  scale.value = clamped
  await nextTick()
  const after = canvas.getBoundingClientRect()
  stage.scrollLeft += after.left + fx * after.width - clientX
  stage.scrollTop += after.top + fy * after.height - clientY
}

/** 以 stage 中心为锚点缩放（底栏 − / + 按钮）。 */
function zoomBy(factor: number): void {
  const stage = stageRef.value
  if (stage === null) return
  const rect = stage.getBoundingClientRect()
  void zoomAt(scale.value * factor, rect.left + rect.width / 2, rect.top + rect.height / 2)
}

/** 滚轮：向上（deltaY<0）放大。指数换成倍率，触控板的细碎 delta 也顺滑。 */
function onWheel(event: WheelEvent): void {
  if (image === null) return
  event.preventDefault()
  const factor = Math.exp(-event.deltaY * 0.0015)
  void zoomAt(scale.value * factor, event.clientX, event.clientY)
}

/** 回到「适应窗口」：scale 回 fitScale，滚动条归零。 */
function resetZoom(): void {
  scale.value = fitScale.value
  const stage = stageRef.value
  if (stage !== null) {
    stage.scrollLeft = 0
    stage.scrollTop = 0
  }
}

// ─────────────────────────── 指针 ───────────────────────────

function pointOf(event: PointerEvent): Pt {
  const canvas = canvasRef.value
  if (canvas === null) return { x: 0, y: 0 }
  const rect = canvas.getBoundingClientRect()
  return {
    x: clamp01(rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0),
    y: clamp01(rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0),
  }
}

/** 拖动画布（「移动」工具）：记下按下时的指针与 scroll 位置。 */
interface PanState {
  startX: number
  startY: number
  scrollLeft: number
  scrollTop: number
}
let pan: PanState | null = null

function onPointerDown(event: PointerEvent): void {
  if (image === null) return
  if (event.button !== 0) return
  const canvas = canvasRef.value
  const stage = stageRef.value
  if (canvas === null || stage === null) return
  event.preventDefault()
  try {
    canvas.setPointerCapture(event.pointerId)
  } catch {
    /* 老引擎没有 pointer capture：不致命，移出画布时丢一笔而已 */
  }
  if (tool.value === 'move') {
    pan = {
      startX: event.clientX,
      startY: event.clientY,
      scrollLeft: stage.scrollLeft,
      scrollTop: stage.scrollTop,
    }
    return
  }
  draft = { tool: tool.value, color: color.value, width: STROKE_RATIO, points: [pointOf(event)] }
  redraw()
}

function onPointerMove(event: PointerEvent): void {
  if (pan !== null) {
    const stage = stageRef.value
    if (stage === null) return
    stage.scrollLeft = pan.scrollLeft - (event.clientX - pan.startX)
    stage.scrollTop = pan.scrollTop - (event.clientY - pan.startY)
    return
  }
  if (draft === null) return
  const p = pointOf(event)
  if (draft.tool === 'pen') draft.points.push(p)
  else draft.points[1] = p
  redraw()
}

function onPointerUp(event: PointerEvent): void {
  if (pan !== null) {
    pan = null
    return
  }
  if (draft === null) return
  try {
    canvasRef.value?.releasePointerCapture(event.pointerId)
  } catch {
    /* 没 capture 过会抛：忽略 */
  }
  // 矩形 / 箭头只是点了一下（没拖动）就当误触丢弃
  const start = draft.points[0] as Pt
  const end = draft.points[draft.points.length - 1] as Pt
  const tiny = draft.tool !== 'pen' && Math.abs(end.x - start.x) < 0.004 && Math.abs(end.y - start.y) < 0.004
  if (!tiny) annotations.value = [...annotations.value, draft]
  draft = null
  redraw()
}

// ─────────────────────────── 撤销 / 清空 ───────────────────────────

function undo(): void {
  if (annotations.value.length === 0) return
  annotations.value = annotations.value.slice(0, -1)
  redraw()
}

function clearAll(): void {
  if (annotations.value.length === 0) return
  annotations.value = []
  redraw()
}

// ─────────────────────────── 导出 ───────────────────────────

/** 编辑后的文件名：把扩展名换成 .png（canvas.toBlob 一律出 PNG）。 */
function editedName(): string {
  const dot = props.name.lastIndexOf('.')
  const stem = dot > 0 ? props.name.slice(0, dot) : props.name
  return `${stem}.png`
}

function exportBlob(): Promise<Blob | null> {
  const canvas = canvasRef.value
  if (canvas === null) return Promise.resolve(null)
  return new Promise(resolve => canvas.toBlob(blob => resolve(blob), 'image/png'))
}

function triggerDownload(href: string, filename: string): void {
  const link = document.createElement('a')
  link.href = href
  link.download = filename
  link.rel = 'noreferrer'
  document.body.append(link)
  link.click()
  link.remove()
}

async function download(): Promise<void> {
  if (annotations.value.length === 0) {
    // 没画东西：下载原图（跟以前一样的语义）
    triggerDownload(props.src, props.name)
    return
  }
  const blob = await exportBlob()
  if (blob === null) return
  const url = URL.createObjectURL(blob)
  triggerDownload(url, editedName())
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

async function apply(): Promise<void> {
  if (annotations.value.length === 0) {
    // 没动过：直接关掉，不产生新图
    emit('close')
    return
  }
  const blob = await exportBlob()
  if (blob !== null) emit('apply', blob)
}

// ─────────────────────────── 生命周期 ───────────────────────────

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    emit('close')
    return
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
    event.preventDefault()
    undo()
  }
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  const img = new Image()
  img.onload = () => {
    image = img
    naturalW.value = img.naturalWidth
    naturalH.value = img.naturalHeight
    const canvas = canvasRef.value
    if (canvas !== null) {
      canvas.width = img.naturalWidth
      canvas.height = img.naturalHeight
    }
    redraw()
    // scale 还是 0 → canvas 走 CSS 的 max-width/max-height（「适应窗口」的尺寸）。
    // 量一次它的显示宽度，就得到 fitScale；之后 scale 变成显式的 px 宽高。
    void nextTick(() => {
      const el = canvasRef.value
      if (el === null || img.naturalWidth === 0 || img.naturalHeight === 0) return
      // 取宽、高两个方向里更"紧"的那个（只按宽度算的话，竖图会因取整多出
      // 1~2px 的滚动条）
      const fit = Math.min(
        el.clientWidth / img.naturalWidth,
        el.clientHeight / img.naturalHeight,
      )
      if (fit <= 0) return
      fitScale.value = fit
      scale.value = fit
    })
  }
  img.onerror = () => {
    failed.value = true
  }
  img.src = props.src
})

onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
</script>

<template>
  <Teleport to="body">
    <div
      class="image-preview"
      role="dialog"
      aria-modal="true"
      :aria-label="name"
      @click.self="emit('close')"
    >
      <figure class="image-preview__frame">
        <!-- 标注工具条：画笔 / 矩形 / 箭头 + 三色 + 撤销 / 清空 -->
        <div class="image-editor__toolbar" role="toolbar" aria-label="图片标注">
          <button
            v-for="item in TOOLS"
            :key="item.key"
            type="button"
            class="image-editor__tool"
            :class="{ 'image-editor__tool--active': tool === item.key }"
            :aria-pressed="tool === item.key"
            :title="item.label"
            @click="tool = item.key"
          >
            <NeumorphismIcon :name="item.icon" size="xs" />
            {{ item.label }}
          </button>

          <span class="image-editor__sep" aria-hidden="true" />

          <button
            v-for="c in COLORS"
            :key="c"
            type="button"
            class="image-editor__swatch"
            :class="{ 'image-editor__swatch--active': color === c }"
            :style="{ '--swatch': c }"
            :aria-label="`颜色 ${c}`"
            :title="c"
            @click="color = c"
          />

          <span class="image-editor__spacer" />

          <button
            type="button"
            class="image-editor__tool"
            :disabled="!canUndo"
            title="撤销（Ctrl+Z）"
            @click="undo"
          >
            <NeumorphismIcon name="undo" size="xs" />
            撤销
          </button>
          <button
            type="button"
            class="image-editor__tool"
            :disabled="!canUndo"
            title="清空标注"
            @click="clearAll"
          >
            <NeumorphismIcon name="trash" size="xs" />
            清空
          </button>
        </div>

        <div ref="stageRef" class="image-editor__stage" @wheel="onWheel">
          <canvas
            ref="canvasRef"
            class="image-editor__canvas"
            :class="{
              'image-editor__canvas--fit': scale === 0,
              'image-editor__canvas--move': tool === 'move',
            }"
            :style="
              scale > 0
                ? { width: `${Math.round(naturalW * scale)}px`, height: `${Math.round(naturalH * scale)}px` }
                : undefined
            "
            :aria-label="`${name}（可标注）`"
            @pointerdown="onPointerDown"
            @pointermove="onPointerMove"
            @pointerup="onPointerUp"
            @pointercancel="onPointerUp"
          />
          <p v-if="failed" class="image-editor__failed">图片加载失败</p>
        </div>

        <figcaption class="image-preview__bar">
          <span class="image-preview__name">{{ name }}</span>

          <span class="image-editor__zoom" role="group" aria-label="缩放">
            <button
              type="button"
              class="image-editor__zoom-btn"
              title="缩小"
              aria-label="缩小"
              @click="zoomBy(1 / ZOOM_STEP)"
            >
              <NeumorphismIcon name="zoom-out" size="xs" />
            </button>
            <span class="image-editor__zoom-value" aria-live="polite">{{ zoomPercent }}</span>
            <button
              type="button"
              class="image-editor__zoom-btn"
              title="放大"
              aria-label="放大"
              @click="zoomBy(ZOOM_STEP)"
            >
              <NeumorphismIcon name="zoom-in" size="xs" />
            </button>
            <button
              type="button"
              class="image-editor__zoom-btn image-editor__zoom-btn--text"
              :disabled="atFit"
              title="适应窗口"
              @click="resetZoom"
            >
              适应
            </button>
          </span>

          <button type="button" class="image-preview__action" @click="download">下载</button>
          <button type="button" class="image-preview__action" @click="emit('close')">关闭</button>
          <button
            v-if="applyLabel !== ''"
            type="button"
            class="image-preview__action image-preview__action--primary"
            @click="apply"
          >
            {{ applyLabel }}
          </button>
        </figcaption>
      </figure>
    </div>
  </Teleport>
</template>

<style scoped lang="scss">
/* 遮罩：深色 + 背景模糊（毛玻璃），点背景关闭（cursor: zoom-out 也是提示） */
.image-preview {
  position: fixed;
  inset: 0;
  z-index: var(--nm-z-overlay);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background-color: var(--nm-overlay-bg);
  backdrop-filter: blur(14px) saturate(1.08);
  -webkit-backdrop-filter: blur(14px) saturate(1.08);
  cursor: zoom-out;
}

.image-preview__frame {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-width: min(960px, 100%);
  /* height 100%：不管图片多大，浮层始终占满可用高度 —— 缩放时工具条 / 底栏
     不跟着上下跳（之前 stage 按内容高，从适应放大那一瞬间会整块位移） */
  height: 100%;
  margin: 0;
  cursor: default;
}

/* ── 工具条 ── */

.image-editor__toolbar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  padding: 4px 6px;
  border-radius: var(--nm-border-radius-sm);
  background-color: var(--nm-surface-color);
  color: var(--nm-text-primary);
}

.image-editor__tool {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 8px;
  border: 1px solid transparent;
  border-radius: var(--nm-border-radius-full);
  background: transparent;
  color: var(--nm-text-secondary);
  font-size: var(--nm-font-xs);
  cursor: pointer;

  &:hover:not(:disabled) {
    color: var(--nm-text-primary);
  }

  &:disabled {
    opacity: 0.4;
    cursor: default;
  }

  &--active {
    color: var(--nm-accent-text);
    border-color: currentColor;
    background-color: color-mix(in srgb, var(--nm-accent-text) 10%, transparent);
  }
}

.image-editor__sep {
  width: 1px;
  height: 16px;
  margin: 0 4px;
  background-color: var(--nm-border-color);
}

.image-editor__swatch {
  width: 18px;
  height: 18px;
  padding: 0;
  border: 2px solid transparent;
  border-radius: 50%;
  background-color: var(--swatch);
  cursor: pointer;

  &--active {
    border-color: var(--nm-text-primary);
  }
}

.image-editor__spacer {
  flex: 1;
  min-width: 8px;
}

/* ── 画布 ── */

/*
 * 画布视口：flex 子项（可收缩）+ 自己滚。
 * 用 child 的 margin:auto 来做居中 —— 不用 justify/align:center，那样内容
 * 比视口大时左边的会滚不到（居中会把溢出推到负方向）。
 */
.image-editor__stage {
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  scrollbar-width: thin;
}

.image-editor__canvas {
  display: block;
  flex: none;
  margin: auto;
  border-radius: var(--nm-border-radius-sm);
  background-color: var(--nm-surface-color);
  cursor: crosshair;
  touch-action: none;
}

/* 还没量过（scale === 0）：走 CSS 自适应，量出「适应窗口」的尺寸 */
.image-editor__canvas--fit {
  max-width: 100%;
  max-height: 100%;
}

/* 「移动」工具：抓手光标（放大后拖画布） */
.image-editor__canvas--move {
  cursor: grab;

  &:active {
    cursor: grabbing;
  }
}

.image-editor__failed {
  margin: 0;
  padding: 24px;
  color: var(--nm-text-placeholder);
  font-size: var(--nm-font-sm);
}

/* ── 底栏 ── */

.image-preview__bar {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  padding: 8px 12px;
  border-radius: var(--nm-border-radius-sm);
  background-color: var(--nm-surface-color);
  color: var(--nm-text-primary);
  font-size: var(--nm-font-sm);
}

.image-preview__name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ── 缩放组（底栏）：− 100% + 适应 ── */

.image-editor__zoom {
  display: inline-flex;
  align-items: center;
  flex: none;
  gap: 2px;
}

.image-editor__zoom-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 22px;
  height: 22px;
  padding: 0 4px;
  border: 1px solid transparent;
  border-radius: var(--nm-border-radius-full);
  background: transparent;
  color: var(--nm-text-secondary);
  font-size: var(--nm-font-xs);
  cursor: pointer;

  &:hover:not(:disabled) {
    color: var(--nm-text-primary);
    background-color: color-mix(in srgb, var(--nm-shadow-ambient-md) 60%, transparent);
  }

  &:disabled {
    opacity: 0.35;
    cursor: default;
  }

  &--text {
    padding: 0 8px;
  }
}

.image-editor__zoom-value {
  min-width: 38px;
  text-align: center;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-secondary);
  font-variant-numeric: tabular-nums;
}

.image-preview__action {
  flex: none;
  padding: 4px 10px;
  border: 1px solid var(--nm-border-color);
  border-radius: var(--nm-border-radius-full);
  background-color: transparent;
  color: var(--nm-text-primary);
  font-size: var(--nm-font-xs);
  text-decoration: none;
  cursor: pointer;

  &:hover {
    color: var(--nm-accent-text);
  }

  &--primary {
    border-color: transparent;
    background-color: var(--nm-primary-color);
    color: var(--nm-text-on-primary);

    &:hover {
      color: var(--nm-text-on-primary);
      filter: brightness(1.05);
    }
  }
}

/* 手机：工具按钮的命中区抬到 44 */
@media (max-width: 768px) {
  .image-preview {
    padding: 12px;
  }

  .image-editor__tool {
    min-height: 44px;
  }

  .image-editor__swatch {
    width: 32px;
    height: 32px;
  }

  .image-preview__action {
    min-height: 44px;
  }

  /* 手机底栏放不下「文件名 + 缩放组 + 三个按钮」一行：文件名单独占一行，
     下面一行是缩放组和操作按钮（可换行） */
  .image-preview__bar {
    flex-wrap: wrap;
    row-gap: 4px;
  }

  .image-preview__name {
    flex: 1 1 100%;
  }

  .image-editor__zoom-btn {
    min-width: 44px;
    height: 44px;
  }

  .image-editor__zoom-value {
    min-width: 44px;
  }
}
</style>
