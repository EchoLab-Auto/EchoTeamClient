/**
 * 头像类图片：把用户选的文件处理成小尺寸 PNG data URL。
 *
 * 为什么在客户端缩：头像会随 `GET /api/teams` 发给每个客户端、也存在库里。
 * 原图动辄几 MB，base64 之后再翻 1/3——不缩的话一次「换个头像」会让所有客户端
 * 的团队列表都背上几百 KB，而且服务端有 256KB 的上限（`MAX_TEAM_AVATAR_BYTES`）。
 *
 * 裁切规则：居中裁成正方形再缩到 `size×size`（cover 语义）。头像框是圆的 / 圆角
 * 方形，非正方形图不裁的话会被压扁或留白边。
 *
 * 不依赖任何库：`createImageBitmap` 在现代浏览器 / WebView 都有，失败就退回
 * `HTMLImageElement + object URL`（老 WebKit）。
 */

/** 头像统一尺寸：侧栏 34px、详情 48px，三倍 dpr 也够清晰，PNG 一般只有几 KB。 */
export const AVATAR_SIZE = 128

/** 头像字符串上限（与服务端 `MAX_TEAM_AVATAR_BYTES` 对齐），超了提前报错。 */
export const AVATAR_MAX_DATA_URL = 256 * 1024

function drawSquare(source: CanvasImageSource & { width: number; height: number }, size: number): string {
  const side = Math.min(source.width, source.height)
  const sx = (source.width - side) / 2
  const sy = (source.height - side) / 2
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')
  if (ctx === null) throw new Error('画布不可用')
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(source, sx, sy, side, side, 0, 0, size, size)
  return canvas.toDataURL('image/png')
}

function loadViaImageElement(file: File): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(file)
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => {
      URL.revokeObjectURL(url)
      resolve(img)
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('图片读不出来（格式不支持？）'))
    }
    img.src = url
  })
}

/**
 * 把图片文件裁成正方形缩到 `size`，返回 PNG data URL。
 *
 * @throws Error 文件不是图片 / 读不出来 / 结果过大（> 256KB）
 */
export async function squareImageDataUrl(file: File, size = AVATAR_SIZE): Promise<string> {
  if (!file.type.startsWith('image/')) {
    throw new Error('请选择一张图片')
  }
  let dataUrl: string
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file)
      try {
        dataUrl = drawSquare(bitmap, size)
      } finally {
        bitmap.close?.()
      }
    } catch {
      // 某些格式 / 老 WebKit 的 createImageBitmap 会抛：退回 <img> 这条路
      const img = await loadViaImageElement(file)
      dataUrl = drawSquare(img, size)
    }
  } else {
    const img = await loadViaImageElement(file)
    dataUrl = drawSquare(img, size)
  }
  if (dataUrl.length > AVATAR_MAX_DATA_URL) {
    throw new Error('图片处理后仍然太大，换一张小一点的试试')
  }
  return dataUrl
}
