/**
 * 把「覆盖层打开/关闭」映射到浏览器历史栈，从而支持返回手势 / 返回键。
 *
 * # 为什么需要这层
 *
 * Android 的返回手势（以及桌面浏览器的 Alt+←、鼠标侧键）走的都是 **WebView
 * 的历史栈**，不认识 Vue 里的 `ref(false)`。不接这层的话：设置抽屉打开时按
 * 返回，WebView 看一眼 `canGoBack()` 是 false，直接 `onBackPressed()` ——
 * 整个应用退出。用户想关一个抽屉，结果把程序关了。
 *
 * # 做法：哨兵条目
 *
 * 每打开一层覆盖层就往历史里 push 一个条目；返回时 popstate 把它弹掉，同时
 * 执行那一层的 `close()`。关闭按钮则反过来：先从栈里摘掉，再 `history.back()`
 * 把历史对齐。
 *
 * **幂等靠"是否还在栈里"判断，不靠标志位**：
 * - 程序化关闭 → 摘栈 + back() → 随后的 popstate 找不到条目，什么都不做
 * - 返回手势关闭 → popstate 摘栈 → watch 的 else 分支发现条目已不在栈里，
 *   于是不重复 back()
 *
 * 为什么不用布尔标志：Vue 的 watch 回调在微任务里跑，而 popstate 是同步的，
 * 标志会在两者之间被重置，判断必然落空（这个坑试过，表现是"关一次跳两下"）。
 *
 * # 边界
 *
 * - 只支持「关闭栈顶」。要关中间层必须先关它上面的——那需要多次异步 back()，
 *   浏览器会节流、状态会短暂错位，收益远小于复杂度。实际使用里模态之间不会
 *   互相嵌套（设置抽屉开着时用户点不到下面的按钮），所以这个限制不会暴露。
 * - 栈是**模块级单例**，跨组件共用。每个 `useBackLayer` 调用拿一个独立的
 *   Symbol，所以同一个组件反复开合能正确配对。
 * - 桌面浏览器里同样生效（Alt+← 关抽屉是加分项，没有副作用）。
 */
import { watch, type Ref } from 'vue'

interface Layer {
  /** 每层一个不重复的 id，用来在栈里定位（不能用序号：关闭顺序 ≠ 入栈顺序） */
  id: symbol
  /** 这一层怎么关（执行它会把 isOpen 置 false） */
  close: () => void
}

/** 模块级单例：所有覆盖层共用一份栈，顺序即"谁盖在谁上面" */
const stack: Layer[] = []

/** 每次 pushState 带一个递增序号，只用于 devtools 里辨认层级 */
let sequence = 0

/** 只注册一次（HMR 下模块可能被重复求值，重复注册会让一次返回被处理多次） */
let listening = false

/**
 * 我们自己 `history.back()` 的次数（程序化关闭时）。
 *
 * 为什么需要它：程序化关闭的路径是「先摘栈，再 history.back() 把历史对齐」，
 * 而那次 back() 同样会回来一个 popstate —— 如果 onPopState 照单全收，它会
 * 再弹掉下面那一层。
 *
 * 实测（修复前）：手机上在聊天页里打开成员抽屉，点遮罩关闭抽屉 → 抽屉关了，
 * **聊天页也一起被弹回会话列表** —— 一次点击关了两层。
 *
 * 计数而不是布尔：连续关两层会排两个 back()、来两个 popstate，计数能一一对上。
 */
let selfBacks = 0

/**
 * 用户按了返回（手势 / 返回键 / 浏览器后退）。
 *
 * 只处理栈顶：历史是后进先出的，退回一层就该关掉最上面那一层。
 */
function onPopState(): void {
  if (selfBacks > 0) {
    // 这一发是我们自己程序化关闭时 back() 出来的回声，不是用户的返回手势
    selfBacks -= 1
    return
  }
  const top = stack.pop()
  if (top === undefined) return
  /*
   * 这里**不能**再调 history.back()：popstate 已经是"历史刚退回一层"的结果，
   * 再退就多退一步。栈已在上一行摘掉，随后的 watch 会走"不在栈里"分支。
   */
  top.close()
}

/** 程序化对齐历史：记一笔"这发 back 是我们自己打的"再退。 */
function backSelf(): void {
  selfBacks += 1
  window.history.back()
}
function ensureListener(): void {
  if (listening || typeof window === 'undefined') return
  listening = true
  window.addEventListener('popstate', onPopState)
}

/**
 * 让一个布尔开关支持返回手势。
 *
 * @param isOpen 覆盖层是否打开（通常是 `ref`）
 * @param close  如何关闭它——必须能真正把 isOpen 置 false，否则返回手势会
 *               弹掉条目但界面还在，下一次返回就白按
 *
 * @example
 * ```ts
 * useBackLayer(showSettings, () => { showSettings.value = false })
 * ```
 */
export function useBackLayer(isOpen: Ref<boolean>, close: () => void): void {
  ensureListener()
  const id = Symbol('back-layer')

  watch(isOpen, open => {
    if (open) {
      stack.push({ id, close })
      sequence += 1
      // state 只用来在 devtools 里辨认层级，业务逻辑不读它
      window.history.pushState({ etBackLayer: sequence }, '')
      return
    }

    /*
     * 关闭。两种来源要分开：
     * - 还在栈里 → 程序化关闭（点了 × / 点了遮罩）→ 摘栈，然后回退历史
     * - 不在栈里 → popstate 已经处理过 → 什么都不做（否则会多退一步）
     *
     * `detach` 同时返回该层，用不上，这里只关心它在不在。
     */
    const index = stack.findIndex(layer => layer.id === id)
    if (index < 0) return

    if (index !== stack.length - 1) {
      /*
       * 关的不是栈顶。按上面的边界说明，这里不做"多次 back()"的补偿：直接
       * 从中间摘掉，历史条目会留一个悬挂项（用户下次返回会白按一次）。
       * 记录到控制台，方便真遇到时能看出来是这种少见路径。
       */
      console.warn('[useBackLayer] 关闭的不是最上层，历史栈会出现一个空档', { index, depth: stack.length })
      stack.splice(index, 1)
      backSelf()
      return
    }

    stack.pop()
    backSelf()
  })
}
