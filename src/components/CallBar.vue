<script setup lang="ts">
/**
 * 通话浮层容器（M4）。
 *
 * 职责边界（三份代码各管一段，互不渗透）：
 * - **stores/call.ts**：状态机 + WebRTC 协商（offer/answer/candidate、挂断释放、计时）；
 * - **CallOverlay.vue**（他人提供）：纯展示 + 按钮，自己不管媒体也不管信令；
 * - **本组件**：把两者接起来——订阅下行帧、把 store 状态喂给浮层、把 emit 转成动作。
 *
 * 为什么订阅放在这里而不是等 AppShell 统一接线：来电必须能被"还没打开任何频道"
 * 的用户收到，CallBar 在 AppShell 里常驻挂载，自己订阅 `call_state`/`call_signal`
 * 是最不容易漏的一条路。`attachCallFrames()` 内部做了引用计数，重复挂载不会重复
 * 处理同一个帧。
 *
 * 挂载方式：`<CallBar />` 放在 AppShell 的任何位置都行——浮层自身是 `position: fixed`
 * 的全屏遮罩，不依赖父元素的布局。
 */
import { computed, onBeforeUnmount, onMounted } from 'vue'
import { NeumorphismAlert } from '@echolab-auto/ui-frame'
import type { CallView } from '../api/types'
import { acceptCall, attachCallFrames, callState, hangup, toggleCamera, toggleMic } from '../stores/call'
import { channelState } from '../stores/channels'
import { session } from '../stores/session'
import CallOverlay from './CallOverlay.vue'

/**
 * 传给浮层的通话对象。渲染条件由外层的 `v-if="call !== null"` 保证，
 * 这里的空对象只是为了让 prop 类型保持非空（比在模板里做类型断言更直观）。
 */
const EMPTY_CALL: CallView = {
  id: '',
  channel_id: '',
  initiator_id: '',
  kind: 'audio',
  state: 'ended',
  started_at: 0,
  ended_at: null,
  participants: [],
}

const call = computed<CallView | null>(() => callState.current)
const overlayCall = computed<CallView>(() => callState.current ?? EMPTY_CALL)
const meId = computed(() => session.me?.id ?? '')

/** 对端显示名：先按 store 记录的 peerId 查成员表，查不到就让浮层显示"对方"。 */
const peerName = computed<string | undefined>(() => {
  const peerId = callState.peerId
  if (peerId === null) return undefined
  const member = channelState.members.find(item => item.id === peerId)
  return member?.display_name
})

let detachFrames: (() => void) | null = null

onMounted(() => {
  detachFrames = attachCallFrames()
})

onBeforeUnmount(() => {
  detachFrames?.()
  detachFrames = null
})

function onAccept(): void {
  void acceptCall()
}

function onReject(): void {
  void hangup()
}

function onHangup(): void {
  void hangup()
}
</script>

<template>
  <div class="call-bar">
    <CallOverlay
      v-if="call !== null"
      :call="overlayCall"
      :me-id="meId"
      :peer-name="peerName"
      :local-stream="callState.localStream"
      :remote-stream="callState.remoteStream"
      :elapsed-seconds="callState.elapsedSeconds"
      :mic-muted="callState.micMuted"
      :camera-off="callState.cameraOff"
      @accept="onAccept"
      @reject="onReject"
      @hangup="onHangup"
      @toggle-mic="toggleMic"
      @toggle-camera="toggleCamera"
    />

    <!--
      错误提示浮在通话浮层之上（z-index 取 toast 层）：媒体连接失败、信令发送失败
      这类信息必须让用户看见，而不是被全屏遮罩盖住。
    -->
    <NeumorphismAlert
      v-if="call !== null && callState.error"
      class="call-bar__error"
      type="error"
      title="通话提示"
      :message="callState.error"
      closable
      @close="callState.error = null"
    />
  </div>
</template>

<style scoped lang="scss">
.call-bar {
  // 容器不参与布局：浮层与提示各自 fixed
  display: contents;
}

.call-bar__error {
  position: fixed;
  left: 50%;
  bottom: var(--nm-spacing-xl);
  transform: translateX(-50%);
  z-index: var(--nm-z-toast);
  width: min(440px, calc(100vw - var(--nm-spacing-xl)));
}
</style>
