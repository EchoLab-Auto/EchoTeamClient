<script setup lang="ts">
/**
 * 图片预览浮层：深色遮罩 + 居中大图 + 一条底栏（文件名 / 下载 / 关闭），
 * 并带一组标注工具（画笔、矩形、箭头、橡皮擦、移动、撤销 / 前进 / 清空、颜色）。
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
 * 量过"：这时 canvas 走 CSS 的 max-width / max-height（老行为），量一次
 * stage 的可用尺寸就得到「适应窗口」的 `fitScale`（**上限 1**：小图不放大），
 * 然后改成显式宽高。
 *
 * 滚轮（以指针为锚点）——包括触摸板双指滑动（普通 wheel，delta 很小）与
 * 触摸板捏合（Chrome/Safari 的 ctrl+wheel；Safari/WKWebView 另走
 * gesturestart / gesturechange）——、底栏的 − / + / 还原 都改它；
 * 放大后 stage 出现滚动条，也可以切到「移动」工具直接拖。
 * 不在「适应窗口」时底栏才出现「还原」按钮（图片大小不正常时才给返回入口）。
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

type Tool = 'pen' | 'rect' | 'arrow' | 'eraser' | 'move'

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
  { key: 'eraser', label: '橡皮擦', icon: 'eraser' },
  { key: 'move', label: '移动', icon: 'pointer' },
]

const COLORS = ['#ff3b30', '#ffcc00', '#0a84ff']

/** 线宽：图片宽度的 0.4%（960 宽的预览里约 4px） */
const STROKE_RATIO = 0.004

const tool = ref<Tool>('pen')
const color = ref<string>(COLORS[0] as string)
const annotations = ref<Annotation[]>([])

/**
 * 历史：`past` / `future` 两个栈（栈底 → 栈顶 = 旧 → 新）。
 * 每一步都是一份「当时那份注解数组」的引用 —— 注解数组总是整体替换（不可变），
 * 所以存引用就够，不需要深拷贝。
 */
const past = ref<Annotation[][]>([])
const future = ref<Annotation[][]>([])
const canUndo = computed<boolean>(() => past.value.length > 0)
const canRedo = computed<boolean>(() => future.value.length > 0)
/** 历史最多留 100 步 */
const HISTORY_LIMIT = 100

function pushHistory(prev: Annotation[]): void {
  past.value = [...past.value, prev].slice(-HISTORY_LIMIT)
  future.value = []
}

/** 一次可逆的改动：记下当前 → 换成 next → 清空重做栈 → 重画。 */
function commit(next: Annotation[]): void {
  pushHistory(annotations.value)
  annotations.value = next
  redraw()
}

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
  () => fitScale.value === 0 || Math.abs(scale.value - fitScale.value) < 1e-4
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

/**
 * 滚轮：向上（deltaY<0）放大。
 *
 * 两个来源的 delta 量级差很多：
 * - 鼠标滚轮：一格 deltaY ≈ 100（deltaMode 可能是「行」= 1）；
 * - 触摸板双指滑动：每个事件 1~10，一秒几十个（deltaMode = 0 像素）。
 *
 * 所以先按 deltaMode 归一成像素，再指数换算成倍率（小 delta 累加也顺滑）。
 * 触摸板捏合在 Chrome / Safari 里是 ctrl+wheel（delta 极小），灵敏度单独给高。
 */
function onWheel(event: WheelEvent): void {
  if (image === null) return
  event.preventDefault()
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 300 : 1
  const delta = event.deltaY * unit
  const k = event.ctrlKey ? 0.01 : 0.0025
  const factor = Math.exp(-delta * k)
  void zoomAt(scale.value * factor, event.clientX, event.clientY)
}

/**
 * Safari / WKWebView 的触摸板捏合不走 ctrl+wheel，而是 GestureEvent
 * （gesturestart → gesturechange…→ gestureend，`scale` 是相对 gesturestart 的倍数）。
 * 这里按 gesturestart 时的比例做基准，免得多帧连乘越滚越大。
 */
let gestureStartScale = 0

function onGestureStart(): void {
  gestureStartScale = scale.value
  if (gestureStartScale <= 0) gestureStartScale = fitScale.value
}

function onGestureChange(event: Event): void {
  if (image === null) return
  const e = event as Event & { scale?: number; clientX?: number; clientY?: number }
  const k = typeof e.scale === 'number' && e.scale > 0 ? e.scale : 1
  if (gestureStartScale <= 0) gestureStartScale = scale.value
  const stage = stageRef.value
  const rect = stage?.getBoundingClientRect()
  const cx = typeof e.clientX === 'number' && e.clientX > 0 ? e.clientX : (rect?.left ?? 0) + (rect?.width ?? 0) / 2
  const cy = typeof e.clientY === 'number' && e.clientY > 0 ? e.clientY : (rect?.top ?? 0) + (rect?.height ?? 0) / 2
  void zoomAt(gestureStartScale * k, cx, cy)
}

function onGestureEnd(): void {
  gestureStartScale = 0
}

/**
 * 重新量「适应窗口」的 scale：用 stage 的可用尺寸（canvas 在 scale===0 时
 * 走 CSS 的 max-width / max-height 自适应，两者量出来一样）。
 *
 * fitScale 封顶 1——小图（比如 200×200 的表情）适应窗口不该被放大成糊掉的大图，
 * 那才算「图片大小不正常」。
 */
function recomputeFit(): void {
  const stage = stageRef.value
  if (stage === null || naturalW.value === 0 || naturalH.value === 0) return
  const fit = Math.min(1, stage.clientWidth / naturalW.value, stage.clientHeight / naturalH.value)
  if (fit <= 0) return
  const wasFit = atFit.value || scale.value === 0
  fitScale.value = fit
  if (wasFit) scale.value = fit
}

/** 回到「适应窗口」（还原）：scale 回 fitScale，滚动条归零。 */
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

// ─────────────────────────── 橡皮擦 ───────────────────────────

/** 橡皮擦半径：占图片宽度的 2%（960 宽的预览里约 19px） */
const ERASER_RATIO = 0.02

/** 点到线段的距离（都是像素坐标）。 */
function distPointSeg(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1
  const dy = y2 - y1
  const len2 = dx * dx + dy * dy
  if (len2 === 0) return Math.hypot(px - x1, py - y1)
  let t = ((px - x1) * dx + (py - y1) * dy) / len2
  t = t < 0 ? 0 : t > 1 ? 1 : t
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))
}

/** 一条注解的「骨架线」（像素坐标）：画笔=折线各段；矩形=四条边；箭头=杆 + 两翼。 */
function skeletonOf(a: Annotation, w: number, h: number): Array<[number, number, number, number]> {
  const segs: Array<[number, number, number, number]> = []
  if (a.tool === 'pen') {
    for (let i = 1; i < a.points.length; i += 1) {
      const p0 = a.points[i - 1] as Pt
      const p1 = a.points[i] as Pt
      segs.push([p0.x * w, p0.y * h, p1.x * w, p1.y * h])
    }
    if (a.points.length === 1) {
      const only = a.points[0] as Pt
      segs.push([only.x * w, only.y * h, only.x * w, only.y * h])
    }
    return segs
  }
  const start = a.points[0] as Pt
  const end = a.points[a.points.length - 1] as Pt
  const x1 = start.x * w
  const y1 = start.y * h
  const x2 = end.x * w
  const y2 = end.y * h
  if (a.tool === 'rect') {
    segs.push([x1, y1, x2, y1], [x2, y1, x2, y2], [x2, y2, x1, y2], [x1, y2, x1, y1])
  } else {
    segs.push([x1, y1, x2, y2])
    // 跟 paint() 里同一套箭头两翼
    const angle = Math.atan2(y2 - y1, x2 - x1)
    const line = Math.max(1, a.width * w)
    const head = Math.max(line * 3.2, 6)
    const spread = Math.PI / 7
    segs.push([x2, y2, x2 - head * Math.cos(angle - spread), y2 - head * Math.sin(angle - spread)])
    segs.push([x2, y2, x2 - head * Math.cos(angle + spread), y2 - head * Math.sin(angle + spread)])
  }
  return segs
}

/** 橡皮擦的圆（像素坐标）有没有碰到这条注解。 */
function hitsEraser(a: Annotation, px: number, py: number, r: number, w: number, h: number): boolean {
  const tol = r + Math.max(1, a.width * w) / 2
  for (const [x1, y1, x2, y2] of skeletonOf(a, w, h)) {
    if (distPointSeg(px, py, x1, y1, x2, y2) <= tol) return true
  }
  return false
}

/**
 * 在 p 点擦一下。
 *
 * - 画笔：按点切开——被碰到的点删掉，剩下的连续段拼成新的小笔画；
 * - 矩形 / 箭头：碰到就整条删掉（它们是个整体，切不出"半个矩形"）。
 *
 * 返回有没有改动。
 */
function eraseAt(p: Pt): boolean {
  const w = naturalW.value
  const h = naturalH.value
  if (w === 0 || h === 0) return false
  const r = ERASER_RATIO * w
  const px = p.x * w
  const py = p.y * h
  let changed = false
  const next: Annotation[] = []

  for (const a of annotations.value) {
    if (a.tool !== 'pen') {
      if (hitsEraser(a, px, py, r, w, h)) changed = true
      else next.push(a)
      continue
    }
    // 逐点判碰：留下的连续点段各自成一条新笔画
    let run: Pt[] = []
    let touched = false
    const flush = (): void => {
      if (run.length >= 2) next.push({ ...a, points: run })
      run = []
    }
    for (const pt of a.points) {
      if (Math.hypot(pt.x * w - px, pt.y * h - py) <= r) {
        touched = true
        flush()
      } else {
        run.push(pt)
      }
    }
    flush()
    if (touched) changed = true
    else next.push(a)
  }

  if (changed) annotations.value = next
  return changed
}

/** 拖动画布（「移动」工具）：记下按下时的指针与 scroll 位置。 */
interface PanState {
  startX: number
  startY: number
  scrollLeft: number
  scrollTop: number
}
let pan: PanState | null = null

/** 一次橡皮擦拖动：`before` 是按下前的注解数组（抬手时整体记进历史）。 */
interface EraseState {
  before: Annotation[]
  changed: boolean
  last: Pt | null
}
let erase: EraseState | null = null

/** 从 last 擦到 p（中间按半个橡皮直径插值，快速划动也不会漏）。 */
function eraseAlong(state: EraseState, p: Pt): void {
  const w = naturalW.value
  if (w === 0) return
  const from = state.last
  if (from === null) {
    if (eraseAt(p)) state.changed = true
    state.last = p
    return
  }
  const dist = Math.hypot((p.x - from.x) * w, (p.y - from.y) * naturalH.value)
  const step = ERASER_RATIO * w * 0.5
  const steps = Math.max(1, Math.ceil(dist / step))
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps
    if (eraseAt({ x: from.x + (p.x - from.x) * t, y: from.y + (p.y - from.y) * t })) state.changed = true
  }
  state.last = p
}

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
  if (tool.value === 'eraser') {
    erase = { before: annotations.value, changed: false, last: null }
    eraseAlong(erase, pointOf(event))
    redraw()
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
  if (erase !== null) {
    eraseAlong(erase, pointOf(event))
    redraw()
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
  if (erase !== null) {
    // 一次拖动 = 一步历史（不管擦了几下）；没擦到东西就不占历史
    if (erase.changed) pushHistory(erase.before)
    erase = null
    redraw()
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
  if (!tiny) commit([...annotations.value, draft])
  draft = null
  redraw()
}

// ─────────────────────────── 撤销 / 前进 / 清空 ───────────────────────────

function undo(): void {
  if (past.value.length === 0) return
  const prev = past.value[past.value.length - 1] as Annotation[]
  past.value = past.value.slice(0, -1)
  future.value = [...future.value, annotations.value]
  annotations.value = prev
  redraw()
}

function redo(): void {
  if (future.value.length === 0) return
  const next = future.value[future.value.length - 1] as Annotation[]
  future.value = future.value.slice(0, -1)
  past.value = [...past.value, annotations.value]
  annotations.value = next
  redraw()
}

function clearAll(): void {
  if (annotations.value.length === 0) return
  commit([])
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
  if (!(event.ctrlKey || event.metaKey)) return
  const key = event.key.toLowerCase()
  if (key === 'z') {
    event.preventDefault()
    if (event.shiftKey) redo()
    else undo()
    return
  }
  if (key === 'y') {
    event.preventDefault()
    redo()
    return
  }
  if (key === '0') {
    // Ctrl/Cmd+0：还原（适应窗口）
    event.preventDefault()
    resetZoom()
  }
}

/** 窗口 / 容器尺寸变了（窗口缩放、手机转屏）→ 重新量适应尺寸 */
let fitObserver: ResizeObserver | null = null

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
    // 量一次 stage 的可用尺寸就得到 fitScale；之后 scale 变成显式的 px 宽高。
    void nextTick(() => recomputeFit())
  }
  img.onerror = () => {
    failed.value = true
  }
  img.src = props.src

  // 容器尺寸变化：atFit 时跟着重新适应；用户已经缩放过就不动 scale，只更新 fit
  const stage = stageRef.value
  if (stage !== null && typeof ResizeObserver !== 'undefined') {
    fitObserver = new ResizeObserver(() => recomputeFit())
    fitObserver.observe(stage)
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  fitObserver?.disconnect()
  fitObserver = null
})
</script>

<template>
  <Teleport to="body">
    <div
      class="image-preview"
      role="dialog"
      aria-modal="true"
      :aria-label="name"
      @click.self="emit('close')"
      @wheel="onWheel"
      @gesturestart.prevent="onGestureStart"
      @gesturechange.prevent="onGestureChange"
      @gestureend.prevent="onGestureEnd"
    >
      <figure class="image-preview__frame">
        <!-- 标注工具条：画笔 / 矩形 / 箭头 / 橡皮擦 / 移动 + 三色 + 撤销 / 前进 / 清空 -->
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
            :disabled="!canRedo"
            title="前进（Ctrl+Shift+Z）"
            @click="redo"
          >
            <NeumorphismIcon name="redo" size="xs" />
            前进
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

        <div ref="stageRef" class="image-editor__stage">
          <canvas
            ref="canvasRef"
            class="image-editor__canvas"
            :class="{
              'image-editor__canvas--fit': scale === 0,
              'image-editor__canvas--move': tool === 'move',
              'image-editor__canvas--eraser': tool === 'eraser',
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
              v-if="!atFit"
              type="button"
              class="image-editor__zoom-btn image-editor__zoom-btn--text"
              title="还原到适应窗口（Ctrl+0）"
              @click="resetZoom"
            >
              还原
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

/* 「橡皮擦」工具：cell 光标（与画笔的十字区分开） */
.image-editor__canvas--eraser {
  cursor: cell;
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
