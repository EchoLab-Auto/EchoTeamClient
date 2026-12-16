/**
 * 写系统剪贴板。
 *
 * 不可用（非安全上下文 / 没有 navigator）时抛出可展示的错误，由调用方决定
 * 是弹 toast 还是静默降级——四处复制按钮的前置判断都收在这里。
 */
export async function writeClipboardText(text: string): Promise<void> {
  if (typeof navigator === 'undefined' || navigator.clipboard === undefined) {
    throw new Error('浏览器不允许访问剪贴板（可能不是安全上下文）')
  }
  await navigator.clipboard.writeText(text)
}
