import { OUTSIDE_CLICK_IGNORE_ATTR } from '@echolab-auto/ui-frame/utils'

/**
 * 这次点击是否落在「外点豁免区」里——带 `data-nm-outside-click-ignore` 的元素
 * （截图悬浮球 `DevFloatBall` 的根）及其子树。
 *
 * 这些区域**不是外面**：点它们不该把已经展开的菜单/操作条收起来（用户往往正是
 * 为了带着展开的下拉截图才去点悬浮球的）。
 *
 * 用 `composedPath()` 而不是只看 `event.target`：document **冒泡**阶段的监听器
 * 跑到时，目标元素的 click 处理函数可能已经把这块 DOM 摘掉了（悬浮球菜单
 * `closeMenu()` → Vue 刷掉 v-if），脱离文档的节点 `closest()` 爬不到祖先。派发
 * 时定格的路径不受后来的 DOM 变动影响。
 */
export function isFromOutsideClickIgnoredZone(event: Event): boolean {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : []
  for (const node of path) {
    if (node instanceof Element && node.hasAttribute(OUTSIDE_CLICK_IGNORE_ATTR)) return true
  }
  const target = event.target
  return target instanceof Element && target.closest(`[${OUTSIDE_CLICK_IGNORE_ATTR}]`) !== null
}
