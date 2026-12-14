<script setup lang="ts">
/**
 * 更新诊断：把"为什么更新不成功"这件事变成可读的文字。
 *
 * # 为什么需要它
 *
 * 客户端的更新链路跨了五层，任何一层出问题，用户看到的都是同一句话
 * （"更新失败"或者"什么都没发生"）：
 *
 * ```text
 *  WebView 里有没有 Tauri 桥   → 没有就自动退化成"浏览器形态"，只能刷新
 *  身份上报（版本/平台/架构）    → 报错平台就查不到目标，服务端直接 204
 *  HTTP 查更新                  → 网络不通、鉴权过期、CSP 拦截
 *  下载 + 校验                   → 落盘位置、网络、哈希
 *  安装（平台相关）              → Android 的安装器权限、FileProvider 授权
 * ```
 *
 * 在手机上做这些排查需要 adb + logcat，而使用者手里通常只有手机。所以把
 * 每一层的结果**直接在界面上摊开**：看一眼就知道断在哪一层，不用猜。
 *
 * # 为什么这里直接 fetch 而不复用 api/http 的 checkUpdate
 *
 * 诊断的价值在于"看到原始结果"——封装会把 204、错误码、响应体压成一个
 * `null`，恰好丢掉了排查最需要的那个信息。这里刻意绕过封装，把状态码与
 * 响应原文都显示出来。
 */
import { computed, ref } from 'vue'
import { NeumorphismAlert, NeumorphismButton, NeumorphismIcon } from '@echolab-auto/ui-frame'
import { apiBase } from '../api/base'
import { getToken } from '../api/http'
import { appBuild, appVersion, apply, flavor, isAndroid, isDesktop, identity, update } from '../stores/update'

interface Probe {
  name: string
  ok: boolean | null
  detail: string
}

const running = ref(false)
const probes = ref<Probe[]>([])
const copied = ref(false)
const retrying = ref(false)

/** 上一次「点更新」的结果摘要（没有就返回 null）。诊断里单独一行显示。 */
const lastAttemptText = computed(() => {
  const a = update.lastAttempt
  if (a === null) return null
  const time = new Date(a.at).toLocaleTimeString()
  return `${a.ok ? '成功' : '失败'} @ ${time}　${a.message}`
})

/**
 * 在诊断面板里再点一次更新。
 *
 * 与横幅上的「立即更新」是同一个 `apply()`——这里多一个入口是因为：失败后
 * 用户多半正开着设置看诊断，不必退出去找横幅（横幅在移动端主页可能被
 * 页面挡住，在桌面也可能被 dismiss 掉）。
 */
async function retry(): Promise<void> {
  if (retrying.value) return
  retrying.value = true
  try {
    await apply()
  } finally {
    retrying.value = false
    // 重新跑一遍探测，让「更新状态机」那行反映刚才这次尝试
    await run()
  }
}

/** 拼出与被诊断对象一致的地址（与服务端登记项对得上才叫"看得懂"） */
const base = computed(() => {
  const b = apiBase()
  return b === '' ? `${window.location.origin}（同源）` : b
})

async function run(): Promise<void> {
  if (running.value) return
  running.value = true
  probes.value = []
  const list: Probe[] = []

  // ── 1. Tauri 桥 ──
  /*
   * 这是**最关键的一条**。`__TAURI_INTERNALS__` 不在的话，`flavor()` 会
   * 返回 'web'，点「立即更新」只会刷新页面——表现就是"点了没反应"。
   */
  const bridged = isDesktop()
  list.push({
    name: 'Tauri 桥（__TAURI_INTERNALS__）',
    ok: bridged,
    detail: bridged
      ? '存在。可以调用安装命令。'
      : '不存在。客户端会把自己当成浏览器标签页，点更新只会刷新页面——这就是"点了没反应"的直接原因。',
  })

  // ── 2. 形态与平台 ──
  list.push({
    name: '运行形态',
    ok: true,
    detail: `flavor=${flavor()}　isAndroid=${isAndroid}　入口=${base.value}`,
  })

  // ── 3. 身份（要问 Rust） ──
  let id: { version: string; platform: string; arch: string } | null = null
  try {
    id = await identity()
    list.push({
      name: '上报的身份',
      ok: true,
      detail: `version=${id.version}　platform=${id.platform}　arch=${id.arch}`,
    })
  } catch (cause) {
    list.push({
      name: '上报的身份',
      ok: false,
      detail: `获取失败：${cause instanceof Error ? cause.message : String(cause)}`,
    })
  }

  // ── 4. 构建期版本（与安装包版本可能不同，比错了会出现"更新完还提示有新版"） ──
  list.push({
    name: '前端构建版本',
    ok: id === null ? null : id.version === appVersion,
    detail:
      id === null
        ? `构建期 ${appVersion}（构建 ${appBuild}）`
        : `构建期 ${appVersion}　安装包 ${id.version}　${
            id.version === appVersion ? '一致' : '不一致——这会导致更新循环'
          }`,
  })

  // ── 5. 查更新（原始 HTTP） ──
  if (id !== null) {
    const url = `${apiBase()}/api/updates/check?platform=${encodeURIComponent(id.platform)}&arch=${encodeURIComponent(id.arch)}&version=${encodeURIComponent(id.version)}`
    try {
      const token = getToken()
      const response = await fetch(url, {
        headers: {
          accept: 'application/json',
          ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        },
      })
      if (response.status === 204) {
        /*
         * 204 用**中性**标记而不是失败：在"确实已经最新"时它是正确结果。
         * 是否算问题取决于上下文——真正要看的是它上一条「上报的身份」，
         * 平台/架构报错了才会在这里表现为"永远最新"。
         */
        list.push({
          name: '查更新',
          ok: null,
          detail: `204（服务端说"没有比你更新的版本"）。两种可能：确实已经最新；或者上面 platform/arch 与服务端登记项对不上。`,
        })
      } else if (response.ok) {
        const body = (await response.json()) as {
          version?: string
          kind?: string
          size?: number
          url?: string
        }
        list.push({
          name: '查更新',
          ok: true,
          detail: `200　新版本 ${body.version}　kind=${body.kind}　${body.size ?? 0} B　url=${body.url || '（空 → 该平台没有安装包）'}`,
        })
      } else {
        const text = await response.text().catch(() => '')
        list.push({
          name: '查更新',
          ok: false,
          detail: `HTTP ${response.status}　${text.slice(0, 160)}`,
        })
      }
    } catch (cause) {
      list.push({
        name: '查更新',
        ok: false,
        detail: `请求没发出去：${cause instanceof Error ? cause.message : String(cause)}${
          apiBase() === '' ? '（基点为同源，壳里应当失败——构建时没注入 VITE_ECHOTEAM_API）' : ''
        }`,
      })
    }
  }

  // ── 6. 当前横幅状态（用户上次点了更新之后停在哪） ──
  list.push({
    name: '更新状态机',
    ok: update.phase === 'idle' || update.phase === 'available' ? null : update.phase === 'error' ? false : true,
    detail: `phase=${update.phase}${
      update.error === null ? '' : `　错误：${update.error}`
    }${update.notice === null ? '' : `　提示：${update.notice}`}`,
  })

  // ── 7. 上一次「点更新」的结果 ──
  /*
   * 单独一行、不受状态机影响：`phase` 会被服务端的 update_available 帧重置
   * （WS 每次重连都会推一次），但这一条不会——它记的是"用户实际点了之后
   * 发生了什么"。用户报"更新失败"时，这一行才是关键证据。
   */
  list.push({
    name: '上一次更新尝试',
    ok: update.lastAttempt === null ? null : update.lastAttempt.ok,
    detail:
      lastAttemptText.value ??
      '还没有点过「立即更新」。点一次之后这里会记下成功还是失败、以及失败原因。',
  })

  probes.value = list
  running.value = false
}

/** 纯文本形式，方便贴在聊天里。 */
const plain = computed(() =>
  probes.value
    .map(p => `[${p.ok === true ? 'OK' : p.ok === false ? 'FAIL' : '--'}] ${p.name}: ${p.detail}`)
    .join('\n')
)

async function copy(): Promise<void> {
  if (plain.value === '') return
  try {
    if (typeof navigator === 'undefined' || navigator.clipboard === undefined) {
      throw new Error('剪贴板不可用')
    }
    await navigator.clipboard.writeText(plain.value)
    copied.value = true
    window.setTimeout(() => (copied.value = false), 2000)
  } catch {
    // 复制不了就让用户手动选中——不弹错误，避免打断
    copied.value = false
  }
}
</script>

<template>
  <div class="diag">
    <div class="diag__head">
      <span class="diag__title">更新诊断</span>
      <NeumorphismButton variant="ghost" :size="32" :loading="running" @click="run">
        {{ probes.length === 0 ? '开始诊断' : '重新诊断' }}
      </NeumorphismButton>
    </div>

    <p class="diag__hint">
      逐层检查更新链路上的每一环。报告里带 FAIL 的那一行就是断点。
    </p>

    <div v-if="probes.length > 0" class="diag__list">
      <div
        v-for="probe in probes"
        :key="probe.name"
        class="diag__row"
        :class="{
          'diag__row--ok': probe.ok === true,
          'diag__row--fail': probe.ok === false,
        }"
      >
        <span class="diag__mark" aria-hidden="true">
          <NeumorphismIcon
            :name="probe.ok === false ? 'warning' : probe.ok === true ? 'check' : 'info'"
            size="xs"
            :tone="probe.ok === false ? 'error' : probe.ok === true ? 'accent' : 'muted'"
          />
        </span>
        <div class="diag__text">
          <span class="diag__name">{{ probe.name }}</span>
          <span class="diag__detail">{{ probe.detail }}</span>
        </div>
      </div>

      <NeumorphismButton variant="raised" :size="40" class="diag__copy" @click="copy">
        {{ copied ? '已复制' : '复制诊断报告' }}
      </NeumorphismButton>

      <!-- 有可用更新时才给这个按钮：没有 release 时 apply() 直接返回 false -->
      <NeumorphismButton
        v-if="update.release !== null"
        variant="ghost"
        :size="40"
        class="diag__copy"
        :loading="retrying"
        @click="retry"
      >
        再试一次更新（{{ update.release.version }}）
      </NeumorphismButton>
    </div>

    <NeumorphismAlert
      v-if="probes.some(p => p.ok === false)"
      type="warning"
      title="按 FAIL 那一行排查"
      message="如果报告里 Tauri 桥 显示不存在，说明这个包不是从 Tauri 壳启动的（或者是浏览器里打开的页面），自更新不可能生效。"
      :closable="false"
    />
  </div>
</template>

<style scoped lang="scss">
.diag {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-block);
  padding-top: var(--et-gap-block);
  border-top: 1px solid var(--nm-shadow-dark);
}

.diag__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--et-gap-inline);
}

.diag__title {
  font-size: var(--nm-font-sm);
  font-weight: 600;
  color: var(--nm-text-secondary);
}

.diag__hint {
  margin: 0;
  font-size: var(--nm-font-xs);
  line-height: 1.6;
  color: var(--nm-text-placeholder);
}

.diag__list {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-stack);
}

.diag__row {
  display: flex;
  align-items: flex-start;
  gap: var(--et-gap-inline);
  padding: var(--et-pad-row);
  border-radius: var(--nm-border-radius-sm);
  background-color: var(--nm-surface-color);

  /* 通过：左侧一道主色细边；失败：错误色细边。颜色是最快的扫读线索 */
  &--ok {
    box-shadow: inset 3px 0 0 var(--nm-accent-text);
  }

  &--fail {
    box-shadow: inset 3px 0 0 var(--nm-color-error);
  }
}

.diag__mark {
  flex: none;
  padding-top: 2px;
}

.diag__text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
}

.diag__name {
  font-size: var(--nm-font-xs);
  font-weight: 600;
  color: var(--nm-text-primary);
}

.diag__detail {
  font-size: var(--nm-font-xs);
  line-height: 1.6;
  color: var(--nm-text-secondary);
  /* 地址、错误原文可能很长：允许在任意位置断行，不撑破容器 */
  overflow-wrap: anywhere;
}

.diag__copy {
  width: 100%;
  justify-content: center;
}
</style>
