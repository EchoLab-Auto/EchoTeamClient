package com.echolab.echoteam

import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge

/**
 * 应用入口 Activity。
 *
 * # 这里为什么自己接管返回键
 *
 * `TauriActivity` 把 `handleBackNavigation` 固定成 `false`（见
 * `generated/TauriActivity.kt`），那个值一改，`WryActivity.setWebView` 就
 * 不会注册返回回调——返回手势落到系统默认，直接 `finish()` 掉 Activity。
 * 后果是：用户打开设置抽屉后划一下返回，**整个应用退出**，而不是关掉抽屉。
 *
 * 那个文件改不了：`generated/` 是 tauri CLI 的产物、且被 `.gitignore` 排除，
 * 每次 `tauri android build` 都会重新生成（实测：改完构建一次就变回 false）。
 * 而 `TauriActivity.handleBackNavigation` 的 `override val` 没有 `open`,
 * 子类也无法再覆写。
 *
 * 所以在**这个非生成文件**里自己注册一个 `OnBackPressedCallback`，复刻
 * `WryActivity` 原本的逻辑：WebView 能后退就后退，退不动才退出应用。
 *
 * # 向前端要"后退"这件事为什么走得通
 *
 * 前端用 `history.pushState` 给每一层覆盖层（设置抽屉、搜索、聊天页…）压了
 * 一个哨兵条目，`goBack()` 会触发 `popstate`，前端据此关掉最上面那一层。
 * 详见 `src/composables/useBackLayer.ts`。
 *
 * # WebView 怎么拿到的
 *
 * `WryActivity.mWebView` 是 private，子类看不到。WebView 由 Rust 侧在
 * `onCreate` 之后动态挂进来，所以只能在**按返回的那一刻**从视图树里找。
 * 树里只有一个 WebView（`activity_main.xml` 那个 TextView 会被 Tauri 替换
 * 掉），因此按类型匹配是安全的。
 */
class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)

    /*
     * `enabled = true` 表示"这一下返回我处理了"，不会再传给系统默认行为
     * （即不会 finish）。要退出时必须显式调 finish()——见下面的 else 分支。
     */
    onBackPressedDispatcher.addCallback(
      this,
      object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() {
          val webView = findWebView()
          if (webView != null && webView.canGoBack()) {
            /*
             * 还有历史可退：交给 WebView。前端的哨兵条目在这里被弹掉，
             * popstate 处理器负责关掉对应的那一层界面。
             */
            webView.goBack()
          } else {
            /*
             * 退无可退（已经在会话列表、没有打开的抽屉）：退出应用。
             *
             * 为什么不是 `isEnabled = false; onBackPressed()`：那个写法是
             * WryActivity 里的模式，用来让同一个 dispatcher 继续往下分发。
             * 这里没有别的 callback，直接 finish() 更直白；而且能避免
             * "某个第三方库又注册了 callback" 时行为变得依赖注册顺序。
             */
            finish()
          }
        }
      }
    )
  }

  /** 在视图树里找那个唯一的 WebView。找不到返回 null（此时按返回直接退出）。 */
  private fun findWebView(): WebView? {
    val root = findViewById<ViewGroup>(android.R.id.content) ?: return null

    // 手写深度优先而不是用现成工具：这棵树很浅（Tauri 只挂一层容器），
    // 引一个额外的库（如 androidx.core 的 ViewTree 扩展）不值得。
    fun search(view: View): WebView? {
      if (view is WebView) return view
      if (view is ViewGroup) {
        for (index in 0 until view.childCount) {
          search(view.getChildAt(index))?.let { return it }
        }
      }
      return null
    }

    return search(root)
  }
}
