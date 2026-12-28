/**
 * 页面内截图：把**当前页面 DOM** 快照成一张 PNG（不需要系统截屏权限）。
 *
 * 为什么不用其它路：
 * - `getDisplayMedia`（浏览器选屏）在 WKWebView 里不可用 —— 桌面壳是
 *   WKWebView（macOS）/ WebView2（Windows），这条路走不通；
 * - 不引入依赖（项目约定），html2canvas 那类库也解析不了我们的
 *   `color-mix()` 颜色；
 * - 所以走经典 foreignObject 路线：clone → 内联 CSS → SVG → Image → canvas。
 *
 * 步骤：
 *   1. `document.body` clone 一份，去掉 `[data-shot-ignore]`（悬浮球自己、toast）；
 *   2. 把 `document.styleSheets` 里的 CSS 全文拼出来（同源才读得到 cssRules），
 *      `:root` 改写成 `.shot-root`（快照的根节点），CSS 变量才能生效；
 *   3. `<img>` 转 data URL（fetch → blob → FileReader）；`<canvas>` 转成 `<img>`；
 *      `textarea` / `input` 的当前值写回快照（innerHTML 里没有 value）；
 *   4. 套进 `<svg><foreignObject>`，`new Image()` 加载 → drawImage 到 canvas → toBlob。
 *
 * 已知边界（写在这里，免得以后拿它当"完美截图"用）：
 * - 滚动容器（消息流）的 scrollTop **不会**带进快照 —— 快照里它们回到顶部；
 * - 跨域且没有 CORS 的图片会保持原地址（在 SVG 图片里可能画不出来）；
 * - 只在 Chromium 实测过；WKWebView 的 foreignObject 渲染未在真机验证。
 */

/** 标记：「这一块不要进截图」。悬浮球 / toast 容器都带它。 */
export const SHOT_IGNORE_ATTR = 'data-shot-ignore'

export interface PageShot {
  blob: Blob
  /** 像素尺寸（已乘 devicePixelRatio） */
  width: number
  height: number
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error ?? new Error('读取图片失败'))
    reader.readAsDataURL(blob)
  })
}

/**
 * 取一份样式表的**原始文本**。
 *
 * 为什么不能只靠 `rule.cssText`（CSSOM 序列化）：Chromium 在「简写 + 长写覆盖」时
 * 会把简写里的 `var()` 展开成空串——例如
 *   padding: var(--et-pad-panel); padding-left: max(...);
 * 经 `cssText` 变成 `padding-top: ; padding-bottom: ; padding-left: max(...)`，
 * 放进快照后 padding-top/bottom 直接失效（消息列表整块上移 12px、.page__head 的
 * 内边距没了…）。原始文本没有这个问题。
 *
 * 顺序：`<style>` 元素读 textContent（不落盘、无网络）；`<link>` 同源 fetch；
 * 都不行（跨域 / 取不到）再退回 CSSOM 的 cssRules。
 */
async function sheetText(sheet: CSSStyleSheet): Promise<string | null> {
  const owner = sheet.ownerNode
  if (owner instanceof HTMLStyleElement) return owner.textContent ?? ''
  const href = sheet.href
  if (href === null) return null
  try {
    const response = await fetch(href)
    if (!response.ok) return null
    return await response.text()
  } catch {
    return null
  }
}

/** 样式表的规则文本（原始文本优先；跨域表读 cssRules 会抛，跳过它）。 */
async function collectCss(): Promise<string> {
  const chunks: string[] = []
  for (const sheet of Array.from(document.styleSheets)) {
    const raw = await sheetText(sheet)
    if (raw !== null) {
      // @charset 在 <style> 里非法（会被当普通规则忽略），顺手去掉
      chunks.push(raw.replace(/@charset\s+[^;]+;/g, ''))
      continue
    }
    let rules: CSSRuleList | null = null
    try {
      rules = sheet.cssRules
    } catch {
      continue
    }
    if (rules === null) continue
    for (const rule of Array.from(rules)) chunks.push(rule.cssText)
  }
  return chunks.join('\n')
}

async function toDataUrlIfPossible(src: string): Promise<string | null> {
  try {
    const response = await fetch(src)
    if (!response.ok) return null
    return await blobToDataUrl(await response.blob())
  } catch {
    return null
  }
}

/**
 * 把 body 里"值不在 HTML 里"的表单控件状态写回 clone。
 * textarea 的值在 `value` 属性上，innerHTML 只带最初的 textContent。
 */
function syncFormValues(clone: HTMLElement): void {
  const liveControls = document.body.querySelectorAll('textarea, input')
  const cloneControls = clone.querySelectorAll('textarea, input')
  cloneControls.forEach((control, index) => {
    const live = liveControls[index]
    if (live === undefined) return
    if (control instanceof HTMLTextAreaElement && live instanceof HTMLTextAreaElement) {
      control.textContent = live.value
    } else if (control instanceof HTMLInputElement && live instanceof HTMLInputElement) {
      if (live.type === 'checkbox' || live.type === 'radio') {
        if (live.checked) control.setAttribute('checked', '')
        else control.removeAttribute('checked')
      } else if (live.value !== '') {
        control.setAttribute('value', live.value)
      }
    }
  })
}

/**
 * 滚动位置：clone 的 scrollTop 是 0，快照里滚动容器会回到顶部。
 * 对每个 scrollTop > 0 的容器：把它的子节点包进一个 wrapper，抄一份原容器的
 * 排列样式（display / flex / gap），再把它上移 scrollTop（负 margin-top）——
 * 出来的就是"当前看到的那一段"。
 */
function syncScroll(originals: NodeListOf<Element>, clones: NodeListOf<Element>): void {
  for (let index = 0; index < originals.length; index += 1) {
    const original = originals[index]
    const cloned = clones[index]
    if (original === undefined || cloned === undefined) continue
    const offset = original.scrollTop
    if (offset <= 0) continue

    const style = getComputedStyle(original)
    const wrapper = document.createElement('div')
    wrapper.setAttribute(
      'style',
      [
        `display:${style.display}`,
        `flex-direction:${style.flexDirection}`,
        `flex-wrap:${style.flexWrap}`,
        `justify-content:${style.justifyContent}`,
        `align-items:${style.alignItems}`,
        `gap:${style.gap}`,
        /*
         * 用负 margin-top 而不是 `transform: translateY(-offset)`：
         * 实测（Chromium）外层的 transform 会让 foreignObject 里的 <img>
         * 整块画不出来——页面里明明有图（消息里的截图），快照里那块是空白。
         * 同一份快照换成 margin-top 就是对的（像素对上了）。
         */
        `margin-top:${-offset}px`,
      ].join(';')
    )
    while (cloned.firstChild !== null) wrapper.appendChild(cloned.firstChild)
    cloned.appendChild(wrapper)
  }
}

/** `<canvas>` 的内容不在 HTML 里：先转成 `<img>` 再进快照。 */
function replaceCanvases(clone: HTMLElement): void {
  const live = document.body.querySelectorAll('canvas')
  const cloned = clone.querySelectorAll('canvas')
  cloned.forEach((canvas, index) => {
    const source = live[index]
    if (source === undefined) return
    try {
      const img = document.createElement('img')
      img.setAttribute('src', source.toDataURL('image/png'))
      img.setAttribute('style', canvas.getAttribute('style') ?? '')
      // 标一下：prepareImages 的「clone img ↔ live img」按下标对齐，这些是凭空多出来的
      img.setAttribute('data-shot-canvas', '')
      canvas.replaceWith(img)
    } catch {
      /* 画布被污染时 toDataURL 会抛：保留空 canvas，不影响其它部分 */
    }
  })
}

/** 1×1 透明 GIF：占位用（详情见 prepareImages 的注释）。 */
const TRANSPARENT_PIXEL =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

interface ImageJob {
  /** 图片的 data URL（绘制时喂给一个 2D canvas 的 Image） */
  src: string
  /** 图片盒子的视口坐标（css px） */
  box: Rect
  /** 可见区域：盒子 ∩ 视口 ∩ 所有 overflow != visible 的祖先盒子 */
  clip: Rect
  /** object-fit */
  fit: string
}

function intersectRect(a: Rect, b: Rect): Rect {
  const x = Math.max(a.x, b.x)
  const y = Math.max(a.y, b.y)
  const right = Math.min(a.x + a.w, b.x + b.w)
  const bottom = Math.min(a.y + a.h, b.y + b.h)
  return { x, y, w: Math.max(0, right - x), h: Math.max(0, bottom - y) }
}

/** 一个元素被祖先的滚动 / 裁剪容器挡掉之后，还看得见的那一块（视口坐标）。 */
function clipRectOf(element: Element, viewport: { w: number; h: number }): Rect {
  let clip: Rect = { x: 0, y: 0, w: viewport.w, h: viewport.h }
  let node: Element | null = element
  while (node !== null && node !== document.body) {
    const style = getComputedStyle(node)
    if (style.overflowX !== 'visible' || style.overflowY !== 'visible') {
      const r = node.getBoundingClientRect()
      clip = intersectRect(clip, { x: r.x, y: r.y, w: r.width, h: r.height })
    }
    node = node.parentElement
  }
  return clip
}

/**
 * 图片的两种处理：**快照里的 <img> 一律置成透明占位，真正的图像事后自己画**。
 *
 * 为什么不用 foreignObject 里的 <img>（哪怕 src 已经换成 data URL）：
 * 实测（Chromium，1280×900，消息里有截图）——同一份快照里文字、气泡、布局
 * 都对，唯独 <img> 那块是空白，而且时灵时不灵（取决于浏览器有没有把 data URL
 * 解码好）。html-to-image 的 issue #592 说的也是这件事：「data URL 的 img
 * 还没加载完就被栅格化了，浏览器会悄悄把它漏掉」。
 *
 * 所以改成确定性的做法：
 *   - 快照里只留一个同尺寸的空盒子（1×1 透明像素 + 显式宽高，布局不变）；
 *   - 画完快照后，把每张图片按 object-fit 的规则**自己 drawImage 到 canvas 上**，
 *     并裁到它的可见区域（视口 ∩ 祖先 overflow 容器）。
 */
async function prepareImages(
  clone: HTMLElement,
  viewport: { w: number; h: number }
): Promise<ImageJob[]> {
  const cloneImages = Array.from(clone.querySelectorAll('img')).filter(
    img => !img.hasAttribute('data-shot-canvas')
  )
  const liveImages = Array.from(document.body.querySelectorAll('img')).filter(
    img => img.closest(`[${SHOT_IGNORE_ATTR}], .nm-toast-container`) === null
  )
  const jobs: ImageJob[] = []

  for (let index = 0; index < cloneImages.length; index += 1) {
    const cloneImg = cloneImages[index]
    const live = liveImages[index]
    if (cloneImg === undefined || live === undefined) continue

    const rect = live.getBoundingClientRect()
    cloneImg.setAttribute('src', TRANSPARENT_PIXEL)
    cloneImg.style.width = `${rect.width}px`
    cloneImg.style.height = `${rect.height}px`
    if (rect.width < 1 || rect.height < 1) continue

    const box: Rect = { x: rect.x, y: rect.y, w: rect.width, h: rect.height }
    const visible = intersectRect(box, clipRectOf(live, viewport))
    if (visible.w < 1 || visible.h < 1) continue

    const src = live.currentSrc !== '' ? live.currentSrc : live.src
    if (src === '') continue
    const dataUrl = src.startsWith('data:') ? src : await toDataUrlIfPossible(src)
    if (dataUrl === null) continue

    jobs.push({ src: dataUrl, box, clip: visible, fit: getComputedStyle(live).objectFit })
  }
  return jobs
}

/** 等图片解码好（带超时：`decode()` 在异常情况下会一直不 resolve）。 */
async function decodeImage(image: HTMLImageElement): Promise<void> {
  await Promise.race([
    image.decode().catch(() => undefined),
    new Promise(resolve => window.setTimeout(resolve, 1200)),
  ])
}

/** 把 prepareImages 记下的图片按 object-fit 的规则画到 canvas 上（坐标是 css px）。 */
async function drawImageJobs(ctx: CanvasRenderingContext2D, jobs: ImageJob[]): Promise<void> {
  for (const job of jobs) {
    const image = new Image()
    image.src = job.src
    await decodeImage(image)
    const nw = image.naturalWidth
    const nh = image.naturalHeight
    if (nw === 0 || nh === 0) continue

    const { box } = job
    let dx = box.x
    let dy = box.y
    let dw = box.w
    let dh = box.h

    if (job.fit === 'contain' || job.fit === 'scale-down') {
      const k = Math.min(box.w / nw, box.h / nh, job.fit === 'scale-down' ? 1 : Infinity)
      dw = nw * k
      dh = nh * k
      dx = box.x + (box.w - dw) / 2
      dy = box.y + (box.h - dh) / 2
    } else if (job.fit === 'cover') {
      const k = Math.max(box.w / nw, box.h / nh)
      dw = nw * k
      dh = nh * k
      dx = box.x + (box.w - dw) / 2
      dy = box.y + (box.h - dh) / 2
    }

    ctx.save()
    ctx.beginPath()
    ctx.rect(job.clip.x, job.clip.y, job.clip.w, job.clip.h)
    ctx.clip()
    ctx.drawImage(image, dx, dy, dw, dh)
    ctx.restore()
  }
}

/** 快照的根节点（`.shot-root`）：CSS 里的 `:root` 都改成指向它。 */
async function buildSnapshotRoot(width: number, height: number): Promise<HTMLElement> {
  const root = document.createElement('div')
  root.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml')
  root.className = 'shot-root'
  /*
   * 把 html 上的 data-theme 抄过来：暗色 token 是 `[data-theme=dark]{...}` 这种
   * 属性选择器，原本靠 `<html data-theme="dark">` 命中的。快照的根是 .shot-root，
   * 不抄的话它拿的是 :root 的亮色 token —— 页面里的 .app-root 自己有 data-theme
   * 还能变暗，但 Teleport 到 body 的弹窗 / 抽屉 / 菜单（不在 .app-root 里）
   * 会整块变亮。
   */
  const htmlTheme = document.documentElement.getAttribute('data-theme')
  if (htmlTheme !== null) root.setAttribute('data-theme', htmlTheme)
  /* lang 也要抄：SVG 图片是独立文档，没有 lang 时中日韩字符的字体回退会换一个
   * （字宽一样、行高不一样 → 每行文本的高度差 1~2px，列表越往下偏得越多）。 */
  const htmlLang = document.documentElement.getAttribute('lang')
  if (htmlLang !== null) root.setAttribute('lang', htmlLang)

  const bodyStyle = getComputedStyle(document.body)
  root.setAttribute(
    'style',
    [
      `width:${width}px`,
      `height:${height}px`,
      'overflow:hidden',
      'background-color:var(--nm-bg-color)',
      'color:var(--nm-text-primary)',
      `font-family:${bodyStyle.fontFamily}`,
      `font-size:${bodyStyle.fontSize}`,
      /*
       * 把 body 上这两条也抄过来（`body` 选择器管不到 `.shot-root`）。
       * 注意：SVG 图像里的文字在 Chromium 下仍比页面细一档（灰阶抗锯齿 vs 页面
       * 的抗锯齿渲染，同区域深色像素 1289 → 701）—— 这是这条路线抹不掉的差异，
       * 布局、内容都一致。
       */
      `-webkit-font-smoothing:${bodyStyle.getPropertyValue('-webkit-font-smoothing')}`,
      `text-rendering:${bodyStyle.textRendering}`,
    ].join(';')
  )

  const style = document.createElement('style')
  /*
   * `:root` → `.shot-root` 用**类选择器**而不是 `#shot-root`：`:root` 原本的
   * 特异性是 (0,1,0)，暗色 token 的 `[data-theme=dark]` 也是 (0,1,0)、靠"写在后
   * 面"赢；改成 id 选择器 (1,0,0) 后亮色 token 会反压过暗色。类选择器让两者回到
   * 同一档，暗色才能压过它。
   */
  style.textContent = (await collectCss()).replace(/:root/g, '.shot-root')
  root.appendChild(style)

  /*
   * overlay 滚动条（macOS / 移动端：不滚动时不显示、不占布局宽度）在快照里要藏掉：
   * foreignObject 栅格化会把每个 overflow 容器画成一根常驻的粗滚动条（实测：
   * 成员的滚动列表右缘多出一根 176 灰的竖条，页面里根本没有）。
   * 经典滚动条（Windows / Linux：本来就一直显示、占着 8px 槽）不能藏——
   * 藏了内容会变宽 8px。滚动位置仍由 syncScroll 的负 margin 表达。
   */
  if (usesOverlayScrollbars()) {
    const noScrollbar = document.createElement('style')
    noScrollbar.textContent =
      '.shot-root * { scrollbar-width: none !important; }' +
      '.shot-root *::-webkit-scrollbar { display: none !important; width: 0 !important; height: 0 !important; }'
    root.appendChild(noScrollbar)
  }

  return root
}

/** 当前环境的滚动条是不是 overlay（不占布局宽度）。探针：overflow:scroll 的差值为 0 就是。 */
function usesOverlayScrollbars(): boolean {
  const probe = document.createElement('div')
  probe.style.cssText =
    'position:absolute;top:-9999px;left:-9999px;width:100px;height:100px;overflow:scroll;scrollbar-width:thin'
  document.body.appendChild(probe)
  const gutter = probe.offsetWidth - probe.clientWidth
  probe.remove()
  return gutter === 0
}

/** box-shadow 的一层（已解析）。 */
interface ShadowLayer {
  inset: boolean
  x: number
  y: number
  blur: number
  spread: number
  color: string
}

/** 按括号深度切逗号：`rgba(0, 0, 0, .5) 0 0 0 3px, ...` 里的颜色自带逗号。 */
function splitShadowLayers(value: string): string[] {
  const layers: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]
    if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    else if (ch === ',' && depth === 0) {
      layers.push(value.slice(start, i).trim())
      start = i + 1
    }
  }
  const tail = value.slice(start).trim()
  if (tail !== '') layers.push(tail)
  return layers
}

function parseShadowLayer(layer: string): ShadowLayer | null {
  const inset = /\binset\b/.test(layer)
  const body = layer.replace(/\binset\b/g, ' ').trim()
  const match = body.match(/(-?[\d.]+px)\s+(-?[\d.]+px)\s+(-?[\d.]+px)\s+(-?[\d.]+px)\s*$/)
  if (match === null) return null
  const color = body.slice(0, match.index).trim()
  return {
    inset,
    x: Number.parseFloat(match[1] ?? '0'),
    y: Number.parseFloat(match[2] ?? '0'),
    blur: Number.parseFloat(match[3] ?? '0'),
    spread: Number.parseFloat(match[4] ?? '0'),
    color,
  }
}

/**
 * WebKit 的 `<foreignObject>` 栅格化会把**外层 box-shadow 只画右半边**（实测
 * WebKitGTK：`box-shadow: 0 0 0 3px 主色` 的聚焦环从元素中线才出现，左半整块缺；
 * 带 blur 的外阴影也一样被裁）。Chromium 没这毛病。`outline` 两边（Chromium /
 * WebKit）都按 border-radius 完整画出，所以快照里把「外阴影硬环」换成 outline：
 *   box-shadow: inset ..., inset ..., 0 0 0 3px 主色   →   box-shadow: inset ..., inset ... + outline: 3px solid 主色
 * 环的判据：非 inset、x/y 偏移 0、blur 0、spread > 0。
 * 只在快照的 clone 上做（不改真实页面）。
 */
function convertRingShadowsToOutline(liveRoot: ParentNode, cloneRoot: ParentNode): void {
  const liveEls = liveRoot.querySelectorAll('*')
  const cloneEls = cloneRoot.querySelectorAll('*')
  const count = Math.min(liveEls.length, cloneEls.length)
  for (let index = 0; index < count; index += 1) {
    const live = liveEls[index]
    const target = cloneEls[index]
    if (live === undefined || target === undefined || !(target instanceof HTMLElement)) continue
    const style = getComputedStyle(live)
    const shadow = style.boxShadow
    if (shadow === '' || shadow === 'none') continue
    const layers = splitShadowLayers(shadow)
    let ringIndex = -1
    let ring: ShadowLayer | null = null
    for (let k = layers.length - 1; k >= 0; k -= 1) {
      const parsed = parseShadowLayer(layers[k] ?? '')
      if (
        parsed !== null &&
        !parsed.inset &&
        parsed.blur === 0 &&
        parsed.x === 0 &&
        parsed.y === 0 &&
        parsed.spread > 0
      ) {
        ringIndex = k
        ring = parsed
        break
      }
    }
    if (ring === null) continue
    // outline 一次只能画一圈：已经有 outline 的（:focus-visible 的 2px 描边）就别叠了
    if (style.outlineStyle !== 'none' && style.outlineStyle !== '') continue
    target.style.outline = `${ring.spread}px solid ${ring.color}`
    target.style.outlineOffset = '0px'
    const rest = layers.filter((_, idx) => idx !== ringIndex)
    target.style.boxShadow = rest.length === 0 ? 'none' : rest.join(', ')
  }
}

/**
 * 截一张：返回 PNG blob 与像素尺寸。
 * 失败时抛出带中文 message 的 Error（调用方直接 toast 即可）。
 */
export async function capturePage(): Promise<PageShot> {
  const docEl = document.documentElement
  const width = docEl.clientWidth
  const height = docEl.clientHeight
  if (width === 0 || height === 0) throw new Error('页面尺寸为 0，无法截图')

  const clone = document.body.cloneNode(true) as HTMLElement
  // 外阴影硬环 → outline（WebKit 的 foreignObject 只会把外阴影画右半边）。
  // 必须赶在两棵树的结构还没动的时候做（元素按下标一一对应）。
  convertRingShadowsToOutline(document.body, clone)
  // 先处理滚动（这时两棵树的节点还是一一对应的），再做其它会改结构的处理
  syncScroll(document.body.querySelectorAll('*'), clone.querySelectorAll('*'))
  // 悬浮球 / toast（ui-frame 的 toast 容器是 Teleport 到 body 的）
  clone.querySelectorAll(`[${SHOT_IGNORE_ATTR}], .nm-toast-container`).forEach(node => node.remove())
  syncFormValues(clone)
  replaceCanvases(clone)
  const imageJobs = await prepareImages(clone, { w: width, h: height })

  const root = await buildSnapshotRoot(width, height)
  while (clone.firstChild !== null) root.appendChild(clone.firstChild)

  const markup = new XMLSerializer().serializeToString(root)
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" ` +
    `viewBox="0 0 ${width} ${height}">` +
    `<foreignObject x="0" y="0" width="${width}" height="${height}">${markup}</foreignObject>` +
    `</svg>`

  /*
   * 必须用 data: URL 而不是 `URL.createObjectURL(blob)`：
   * 实测 Chromium 里 blob: 的 SVG 图会把 canvas 标成 tainted，`toBlob` 直接
   * 抛 SecurityError（同内容的 data: URL 不 taint）。html-to-image 也是这么做的。
   */
  const svgUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
  const image = new Image()
  await new Promise<void>((resolve, reject) => {
    image.onload = () => resolve()
    image.onerror = () => reject(new Error('快照渲染失败：SVG 图片没有加载成功'))
    image.src = svgUrl
  })

  const scale = Math.min(window.devicePixelRatio || 1, 2)
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(width * scale)
  canvas.height = Math.round(height * scale)
  const ctx = canvas.getContext('2d')
  if (ctx === null) throw new Error('当前环境无法创建 2D 画布')
  ctx.scale(scale, scale)
  ctx.drawImage(image, 0, 0, width, height)
  // 图片在快照里是占位，真正的内容画在这一步（见 prepareImages 的注释）
  await drawImageJobs(ctx, imageJobs)

  const blob = await new Promise<Blob>((resolve, reject) => {
    try {
      canvas.toBlob(value => {
        if (value === null) reject(new Error('截图编码失败'))
        else resolve(value)
      }, 'image/png')
    } catch (cause) {
      // 画布被跨域图片污染时 toBlob 会抛 SecurityError
      reject(cause instanceof Error ? cause : new Error('截图编码失败'))
    }
  })
  return { blob, width: canvas.width, height: canvas.height }
}
