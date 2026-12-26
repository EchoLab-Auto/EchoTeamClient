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
 *      `:root` 改写成 `#shot-root`（快照的根节点），CSS 变量才能生效；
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

/** 同源样式表的规则文本（跨域表读 cssRules 会抛，跳过它）。 */
function collectCss(): string {
  const chunks: string[] = []
  for (const sheet of Array.from(document.styleSheets)) {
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
 * 排列样式（display / flex / gap），再 `translateY(-scrollTop)` —— 出来的
 * 就是"当前看到的那一段"。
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
        `transform:translateY(${-offset}px)`,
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
      canvas.replaceWith(img)
    } catch {
      /* 画布被污染时 toDataURL 会抛：保留空 canvas，不影响其它部分 */
    }
  })
}

async function inlineImages(clone: HTMLElement): Promise<void> {
  const images = Array.from(clone.querySelectorAll('img'))
  await Promise.all(
    images.map(async img => {
      const src = img.getAttribute('src') ?? ''
      if (src === '' || src.startsWith('data:')) return
      const dataUrl = await toDataUrlIfPossible(src)
      if (dataUrl !== null) img.setAttribute('src', dataUrl)
    })
  )
}

/** 快照的根节点（`#shot-root`）：CSS 里的 `:root` 都改成指向它。 */
function buildSnapshotRoot(width: number, height: number): HTMLElement {
  const root = document.createElement('div')
  root.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml')
  root.id = 'shot-root'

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
    ].join(';')
  )

  const style = document.createElement('style')
  style.textContent = collectCss().replace(/:root/g, '#shot-root')
  root.appendChild(style)

  return root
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
  // 先处理滚动（这时两棵树的节点还是一一对应的），再做其它会改结构的处理
  syncScroll(document.body.querySelectorAll('*'), clone.querySelectorAll('*'))
  // 悬浮球 / toast（ui-frame 的 toast 容器是 Teleport 到 body 的）
  clone.querySelectorAll(`[${SHOT_IGNORE_ATTR}], .nm-toast-container`).forEach(node => node.remove())
  syncFormValues(clone)
  replaceCanvases(clone)
  await inlineImages(clone)

  const root = buildSnapshotRoot(width, height)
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
