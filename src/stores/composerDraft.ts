/**
 * 待发附件信箱：把"别处拿到的文件"送进 ComposerBar 的待发区。
 *
 * 为什么要有它：截图（悬浮球 / 内置图库）和「选文件」应该走**同一条**发送路径 ——
 * 都先进输入框上方的待发 chip，用户看一眼、写点文字，再按回车。之前图库里的
 * 「发送」是绕过输入框直接发一条消息：没有正文、没有确认、也不知道发去了哪个
 * 频道，体验比选文件还差。
 *
 * 用法：`stageComposerAttachment(file)` 往队列里放一个 File；`ComposerBar` 的
 * `watch` 取走队列、调它的 `uploadFile(file)`（与 file input 的 change 同一段
 * 代码）。组件没挂载时（手机在设置页）文件留在队列里，等回到聊天页再被取走。
 */
import { reactive } from 'vue'

export const composerDraftState = reactive<{ files: File[] }>({ files: [] })

/** 往待发区放一个文件（上传由 ComposerBar 的 uploadFile 做）。 */
export function stageComposerAttachment(file: File): void {
  composerDraftState.files.push(file)
}

/** ComposerBar 取走队列（取完即清空）。 */
export function takeStagedAttachments(): File[] {
  if (composerDraftState.files.length === 0) return []
  return composerDraftState.files.splice(0, composerDraftState.files.length)
}
