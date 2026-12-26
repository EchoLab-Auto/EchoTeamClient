import { nextTick, ref } from 'vue'

/**
 * 手机端组织管理页的「页面栈」。
 *
 * ## 为什么是栈
 *
 * 组织管理是三层页面（看板列表点进去 → 子组织详情 → 选负责人 / 选上级 / 加成员），
 * 不用弹窗（手机上弹窗把 390px 再切一刀，之前那个 820px 的两栏弹窗在手机上
 * 详情栏只剩 66px 宽）。
 *
 * 页面栈放在模块级，是因为「返回手势」的登记（useBackLayer）挂在 AppShell 上：
 * AppShell 从不卸载，而 OrgBoard 在切换底栏时会卸载。栈如果放在 OrgBoard 里，
 * 切走再切回来就丢了；而且切换底栏时也没人能把历史栈里那几条退掉。
 *
 * ## 屏幕种类
 *
 * - `team` / `group`：子组织 / 用户组详情
 * - `new-team` / `new-group`：新建（new-team 带 parentId：从详情页「新建子组织」
 *   进去时上级已定；从列表「＋」进去时 parentId 为 null，上级可以再选）
 * - `pick-lead` / `pick-parent` / `pick-team-member` / `pick-group-member`：选择器。
 *   `pick-parent` 的 teamId 为 null 表示「给新建的子组织选上级」（选完写回 newParent）
 */
export type OrgScreen =
  | { name: 'team'; id: string }
  | { name: 'group'; id: string }
  | { name: 'new-team'; parentId: string | null }
  | { name: 'new-group' }
  | { name: 'pick-lead'; teamId: string }
  | { name: 'pick-parent'; teamId: string | null }
  | { name: 'pick-team-member'; teamId: string }
  | { name: 'pick-group-member'; groupId: string }

/** 空数组 = 不在管理页（看板列表）。最后一项是当前屏幕。 */
export const orgStack = ref<OrgScreen[]>([])

export function pushOrg(screen: OrgScreen): void {
  orgStack.value = [...orgStack.value, screen]
}

/** 退一层（栈空则不动）。 */
export function popOrg(): void {
  if (orgStack.value.length === 0) return
  orgStack.value = orgStack.value.slice(0, -1)
}

/** 把栈顶换成另一个屏幕（深度不变）——例如「新建子组织」成功后换成新子组织的详情。 */
export function replaceOrg(screen: OrgScreen): void {
  if (orgStack.value.length === 0) {
    orgStack.value = [screen]
    return
  }
  orgStack.value = [...orgStack.value.slice(0, -1), screen]
}

/**
 * 逐层退回到第 `level` 层（0 = 回到看板列表）。
 *
 * 一层一弹 + `await nextTick()`：每弹一层，AppShell 里那组 useBackLayer 才
 * 看得到一次「开 → 关」并把自己的历史条目退掉。一次清空会让多层同时翻 false，
 * 后弹的那层会撞上「关的不是最上层」那条分支（也能收尾，但会打警告、历史对不齐）。
 */
export async function unwindOrgTo(level: number): Promise<void> {
  while (orgStack.value.length > level) {
    orgStack.value = orgStack.value.slice(0, -1)
    await nextTick()
  }
}
