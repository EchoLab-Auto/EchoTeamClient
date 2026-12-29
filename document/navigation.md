---
prodoc: true
id: navigation
title: "骨架与导航：桌面三栏 vs 移动页面式"
link: ["overlay-stack | 覆盖层与返回栈"]
---

# 骨架与导航：桌面三栏 vs 移动页面式

> **定位**：决定「我现在在哪一页」的那组状态。桌面端三栏常驻、没有「页」的概念；手机端是**页面式导航**：底栏四个同级页面 + 聊天页作为第二层。
> 状态源：`AppShell.vue` 的 `isMobile` / `mobileTab` / `mobileChatOpen`，`stores/channels.ts` 的 `currentChannelId`。

## 判据：窗口宽度，不是设备

`matchMedia('(max-width: 768px)')` → `isMobile`。走 JS 而不是纯 CSS，是因为这里要切的是**结构**（渲染哪些组件），CSS 只能切外观。
`syncMobile()` 在「窄 → 宽」时把 `mobileChatOpen` 归 `false`，避免回到宽屏时停在一个半开状态。

| 宽度 | 布局 |
|---|---|
| `≥ 1101px` | 三栏 `264 / 1fr / 296` |
| `769–1100px` | 三栏 `208 / 1fr / 240` |
| `≤ 768px` | 页面式导航（`MobileShell` 接管） |

### 文档级不滚动（`html.et-shell`）

`AppShell` 挂载时给 `<html>` 加 `et-shell`（`onMounted`），卸载时摘掉（`onBeforeUnmount`）。`app.scss` 里：

```scss
html.et-shell,
html.et-shell body { overflow: hidden; overscroll-behavior: none; }
```

为什么需要：`body { overflow-x: hidden }` 按规范会把 `overflow-y` 从 `visible` 算成 **auto**（一轴 hidden → 另一轴 visible 变 auto），body 就成了纵向滚动容器。主界面里只要有任何一点溢出（不同引擎 / 缩放 / 字体回退下的几像素），整页就能上下滑——顶栏跟着滑出去，macOS 的 WKWebView 上还会整页回弹（「UI 整体上下滑动」）。主界面是一块 100% 高的外壳 `.shell`，滚动都在内部容器里（消息流 `.message-list__scroll`、侧栏、`.search-panel__body`、成员列表 `.member-panel__scroll`、审批区、手机 `page__scroll`……）。登录页没有 `.et-shell`，手机上键盘弹起时表单仍可纵向滚。

## 桌面：三栏常驻（成员栏可折叠）

`ChannelSidebar`（频道列表）｜`main`（`MessageList` + `ComposerBar`）｜`MemberPanel`（成员）。

**成员面板 = 当前频道的成员**：`membersOfChannel(channel)` 读 `channel.member_ids`（按「成员 / Agent」分组），换频道列表跟着换——不是工作区全员。公开频道的成员也是**显式名单**（创建者 / 被邀请 / 发过言的人，见服务端 0.3.63）：公开频道仍然全员可读可发，但「能看」≠「是成员」；在工作区里没在频道说过话的人不在成员面板里（自己不在其中时「修改密码」入口退到面板头部，`selfInChannel`）。栏头的「管理成员」（`MemberManageModal`，owner/admin）和「组织管理」（`TeamManageModal`）仍是**工作区 / 组织级**的，不随频道变。Agent 卡片之间 **12px**（`.agent-list`：`.member-group` 的 2px 是给文字行用的，卡片带 10px 模糊阴影，2px 时上下两张会糊在一起）。两组标题右侧各有「**+ 添加**」（`member-group__action`）→ 打开**「添加成员 / 添加 Agent」挑选弹窗**（`MemberPanel` 内的 `addOpen`）：候选 = 工作区里还没进这个频道的同类成员（`channelState.members` 过滤 `kind`、未停用、不在 `channel.member_ids`）→ 多选 → `addChannelMembers(channelId, ids)`（`POST /api/channels/{id}/members`）→ `upsertChannel(返回的新频道)`；私聊没有这个按钮；加 Agent 到加密频道会被拒（弹窗里提前给 warning）。弹窗底部有「要新建…？打开『管理成员』」的链接（仅 owner/admin），新建账号 / 建 Agent 仍在 `MemberManageModal`。手机组织看板 Agent 页底部主按钮 / 弹窗标题也叫「添加 Agent」。
顶栏从左到右：频道名 / topic ｜ 语音 / 视频按钮（仅 `callState.current === null` 时出现）｜（移动端：搜索、成员抽屉按钮）｜ Agent 在线数 ｜ `ConnectionBadge`。
桌面端的「搜索」与「成员栏开关」**不在顶栏**：它们是主栏最右端的竖排工具条 `.shell__rail`（`.shell__main` 是 flex row，左列 `.shell__main-col` 放 banner / 审批 / 消息流 / 输入区，右列就是这条 44px 窄列：按钮 32 + 右侧 12 呼吸）。两颗按钮**纵向**排列（`flex-direction: column`，间距 `--et-gap-block` 12px，顶部 `--et-pad-panel` 12px），占的是自己的列 → 不压消息、不盖滚动条。成员按钮 `shell__members-toggle`（`aria-pressed` = 成员栏是否展开）就在这条里；`role="toolbar" aria-orientation="vertical"`。
手机（≤768px）不渲染 `.shell__rail`：搜索按钮（32px）与成员抽屉按钮（40px）仍在顶栏里，DOM 顺序即「返回 / 频道名 / 搜索 / 连接点 / 成员」。

桌面端**右栏（第三列）搜索 ↔ 成员 二选一，共用同一列、同一宽度**：`--et-members-col` 是基准宽度（296px，中间档 240px），`--et-side-col` 是右栏实际宽度（折叠 0 / 平时与搜索打开都是 `--et-members-col`）——搜索栏和成员栏**一样宽**：

- 平时是 `MemberPanel`（或折叠成 0，见下「成员栏折叠」）；
- 点 🔍（`shell__search-toggle`，`aria-pressed` / `pressed` = 搜索是否打开，`toggleSearch()`）→ `showSearch = true` → 右栏换成 `aside.search-col`（头部 56px：标题「搜索」+ 折叠按钮 `.search-col__collapse`；body 里是 `SearchPanel`），列宽伸缩到 296（中间档 240）——哪怕成员栏是折叠的也展开成这个宽度；
- 搜索栏头部那颗折叠按钮**和成员栏的 `.member-panel__collapse` 是同一颗**（ghost square 26、`chevrons-right` 图标、header 最右）：点了 `collapseSearch()` = `closeSearch()` + `setMemberPanelCollapsed(true)` → 右栏整列 296 → 0（和折叠成员栏的过渡一样）。再点 🔍 / Esc 是 `closeSearch()` → 回到成员栏（不折叠）；
- 两者伸缩走**同一条** `grid-template-columns 0.2s ease`（`.shell__body`）→ 点 🔍 和点 👥 的展开效果完全一样（内容让位、没有遮罩），不是抽屉/弹窗；
- 搜索占着右栏时点 👥（`toggleMemberPanel`）：先 `closeSearch()` 再 `setMemberPanelCollapsed(false)`，把右栏还给成员；
- 移动端不用这一列：搜索仍是 `NeumorphismDrawer`（右侧滑入，460），见 `document/message.md`。

> 用词统一为：**组织 → 子组织 → 频道**。数据层仍用 `Team` / `team_id` 这两个名字（服务端字段，不改），界面上不再出现「团队」「根组织」这些叫法。

- 数据源 `stores/teams.ts`：`teamState.teams` + `channelTreeRows`。子组织表 `GET /api/teams`，WS `snapshot`（连接建立 / 切工作区）时拉一次；组织管理 `useOrgAdmin` 与频道设置 `ChannelSettingsModal` 拿到新表后调 `setTeams` 写回同一份 store。
- **组织**：`parent_id === null` 的顶层 `Team` —— **可以有多个**（`orgTeams`，同级按 position / created_at 排）；一个都没有时为 `null`（退回显示工作区）。
  - 侧栏顶部那块（`sidebar__workspace`）显示**当前组织**（`orgTeam` = `orgTeams` 里 `currentOrgId` 选中的那个，没选过 / 已删 → 第一个）：头像（`avatar`，没设退回首字母）+ 名称；名字下面**只在有描述时**才显示描述（不再写死「组织」占位）。
  - **切换组织**：整个组织块是按钮（`.sidebar__org-switch`，带 `chevron-down` 小箭头）→ 点开 `.sidebar__org-menu` 下拉：`orgTeams` 列表（头像 + 名称，当前那个打勾，`role=menuitemradio`）+（owner / admin 才有）「＋ 新建组织」（`NeumorphismModal` 填名字 → `createTeam({name, parent_id:null})` → `loadTeams()` → `setCurrentOrg(新 id)`）。点外面 / Esc 收起。选的 id 存 localStorage `echoteam.currentOrgId`。
  - `channelTreeRows` **只画当前组织的子树**（`channelTree` 里 id === orgTeam.id 的节点：其子组织从最外层起步、其直属频道直接列在最外层）；别的组织要切过去才看得到。
  - 直属频道 = `team_id === 当前组织.id`；没挂子组织（`team_id` 空 / 指向已删子组织）的频道算**第一个组织**（默认组织）直属——多组织之后不会在每个组织下都出现。
  - 组织管理里顶层团队都带「组织」标签、不能改上级（上级组织显示「无上级」）；新建 / 移动子组织都没有「顶层」选项（新建默认挂到**当前组织**）。删除：子组织都能删；组织只有**不止一个组织**时才能删（`canDeleteTeam`，最后一个组织不能删）。
- **子组织**：`Team` 的其它节点，`parent_id` 可任意层嵌套（堆叠），逐级缩进 12px，整行点击折叠，折叠 = 整棵子树收起来。
- **频道**：`channel.team_id` 指向的那个子组织下面（只出现一次、不向上汇总）。一个频道只挂一个子组织（单值 `team_id`），不做多归属。
- 没有组织时，`team_id` 为空或指向已删子组织的频道 → 「未归属」伪分组（id `__unassigned__`，同样可折叠）。
- 整棵子树都没有频道的子组织不出现（空分组只是噪音）；没有组织 / 子组织挂上频道时退回平铺的 `roomChannels`（改版前的老样子）。
- 单聊（dm）不进这棵树，仍是下方单独一组。
- 分组**只改展示**：可见性仍由 `visible_channels` / `isChannelVisible` 决定，组织结构不是权限边界。
- 手机 `MobileShell` 的「频道」筛选页签复用同一份 `channelTreeRows`（子组织头 `.team-head`）；「全部 / 未读 / 单聊」仍是平铺。
- 侧栏底部（「我」那一行上面）有常驻的「组织管理」入口（`sidebar__org-settings`，`network` 图标）→ 打开 `TeamManageModal`（标题「组织管理」）：组织名称 / 描述、头像、子组织树、负责人、成员、用户组、**频道**。手机端走「组织」tab → 「组织管理」→ 详情页（`OrgManagePage`）；成员栏头部的小图标也开同一扇门。
- **组织头像**：`Team.avatar`（服务端 `PATCH /api/teams/{id} { avatar }`，空串 = 清空；`TeamView.avatar` 随 `GET /api/teams` 下发）。设置入口在组织管理详情的「头像」一行（`换头像` / `移除`，手机 `OrgManagePage` 同一套）→ `utils/avatar.ts` 的 `squareImageDataUrl()` 把选中的图居中裁成正方形缩到 128×128 PNG data URL（`AVATAR_SIZE`，上限 256KB）再 PATCH。显示：侧栏顶部那块（`sidebar__workspace-avatar` 的 `:src`，没设就退回名字首字母）、组织管理详情、组织看板里带 `avatar` 的行（24px 小头像）。
- **新建入口统一为「＋ 新建」菜单**（`ChannelSidebar` 页头的 `sidebar__new-btn`；`NewChannelModal` 等四个动作）：新建频道 / 新建子组织 / 新建用户组 / 发起私聊——没权限的项置灰并标注原因（`canManageOrgs = isAdminRole`、`canCreateChannel = role !== 'guest'`）。「新建子组织 / 新建用户组」直接打开组织管理并进入对应表单（`TeamManageModal` 的 `initialAction`，消费一次即止）。
- **频道归属在创建时一次带上**（0.3.62 起）：`POST /api/channels` 的 `CreateChannelRequest` 新增可选 `team_id`（服务端 `http_channels.rs::create_channel` 在建频道**之前**校验「团队存在且同组织」，然后随频道一并落库）；不再「建完再 `PATCH team_id`」——也就不存在「已创建但挂失败」的孤儿频道。`NewChannelModal` 新增「归属子组织」下拉（`initialTeamId` 预选：从某个子组织的「＋」进来就是它；缺省「不归属」；单聊忽略）。
- **组织管理里能看到 / 就地新建**：左树每个节点 hover 出「＋」（`org__node-add`，`openNewTeamUnder` → 在该节点下新建子组织，上级预填）；右栏详情多一块「频道 · N」：列出该子组织名下的频道（点一行关弹窗并切过去 → `channel-open`），标题旁「新建频道」；建完**不关弹窗**（可以连续建），右栏立刻多出这一条。切树节点 / 切 tab 不再清掉正在填的「添加子组织」草稿（只有取消或建成才清）。
- 创建是「先点再填」：树下方一行虚线按钮「添加子组织」（用户组 tab 是「添加用户组」）→ 右栏切成创建表单（名称 / 描述 / 上级组织，默认挂在当前选中的节点下）→ 创建 / 取消。不再在树里常驻输入框（`newTeamOpen` / `newGroupOpen` / `newChannelOpen` 三个开关）。非管理员也能看到这些按钮，只是置灰（`title` 说明「需要管理员权限」），不再直接消失。
- **文档空间**（0.3.66 起）：每个团队（顶层组织 + 任意子组织，一视同仁）都有自己的文档。**主入口在侧栏底部「组织管理」正上方的一行「文档」**（`sidebar__docs`，`file-text` 图标，同一套 `sidebar__org-settings` 样式）→ 打开**当前组织**（`orgTeam`）的 `DocSpaceModal`；子组织的文档从 `TeamManageModal` 右栏详情 / `OrgManagePage` 子组织详情里的「文档空间 / 文档」入口打开（同一个组件）（`v-model` + `teamId` + `teamName`）：列表视图（标题 / 最后编辑者 / 时间，`listTeamDocs`）↔ 编辑视图（标题 + Markdown 正文 + 预览切换 + 保存 + 删除二次确认；Ctrl/Cmd+S 保存）。新建 / 编辑走 `POST /api/teams/{id}/docs`、`PATCH /api/docs/{id}`，删除 `DELETE /api/docs/{id}`（创建者或管理员）；访客只读（编辑控件禁用）。Markdown 渲染在 `utils/markdown.ts`（自写、先转义再替换，只输出白名单标签，链接只认 http(s)）。弹窗每次打开 / 换 `teamId` 重拉列表；打开期间换团队回列表视图。
- **手机端**：`OrgBoard` 的「组织管理」tab 每个子组织行右侧有「＋」（在这个子组织下新建频道，`new-channel` 事件带 `teamId` 一路传到 `AppShell.startConversation(kind, teamId)`）；`OrgManagePage` 子组织详情新增「频道 · N」分组（列表 + 「新建频道」行，预选当前子组织）与独立的「子组织」分组（「新建子组织」从「成员」分组里挪出来）；新建子组织页补「描述」字段。手机从组织页新建频道后**留在组织页**（`handleChannelCreated` 只在「会话」页新建 / 私聊时自动进聊天页）。
- **手机频道设置**：聊天页顶栏新增齿轮（`shell__channel-settings`）→ 打开同一个 `ChannelSettingsModal`（挂载在 `AppShell`，`useBackLayer` 已登记）。桌面端频道行的齿轮**常显**（不再 hover 才出现）；`ChannelSettingsModal` 的 `canManage` 现在 = 管理员 ∨ `manage` 授权（用授权名单接口的 200/403 探测，见 `reloadGrants`）。

### 成员栏折叠

`memberPanelCollapsed`（`AppShell.vue`，存 localStorage 的 `echoteam.membersCollapsed`，默认展开）。

- 折叠：`.shell__body--members-collapsed` → `--et-side-col: 0px`（基准宽度 `--et-members-col` 留着，搜索打开时还要用），`.member-panel` 不显示；
  消息区吃掉这 296px（中间档 240px）。
- 入口：主栏右列竖排工具条 `.shell__rail` 里的成员按钮 `shell__members-toggle`（`aria-pressed` = 成员栏是否展开），
  或成员栏头部的折叠按钮（`MemberPanel` 的 `collapse` 事件 → 同一份状态）。

### 成员行与 Agent 卡片的私聊入口

- 人类成员行：`[头像] [名字/@username] …… [私聊] [在线点]`（`dm-action`，一行内）
- Agent 卡片：`agent__head` 一行里是 `[头像] [名字 + 在线点 / @username] …… [私聊]`（`margin-left: auto` 顶到行尾）
- `dm-action` 是小胶囊：高 22、`--nm-font-xs`、主色 12% 底 + `--nm-accent-text` 字；触屏用 `::after` 把命中区放大到 44 而不改视觉尺寸
- 能力标签 `cap-chip`（流式 / 推理 / 工具 / 主动）：扁平字签 32×18、5px 圆角、10px 字、正文色 8% 底。**不用 `NeumorphismTag`**：它的触屏 `nm-touch-min` 会把 36×22 的胶囊撑成 36×44（竖长、像按钮），而且它带 `role=button`，这些标签并不可点
- 以前它是 Agent 卡片的直接子节点（flex 列 → 默认 stretch），被拉成整行宽 247px，把卡片撑高

### macOS：Overlay 标题栏与红绿灯让位

`src-tauri/tauri.conf.json` 的窗口设了 `titleBarStyle: Overlay` + `hiddenTitle`：macOS 不再给独立标题栏，网页从窗口最上沿铺下来，三颗窗口按钮（红绿灯）浮在左上角（`trafficLightPosition: {x:16, y:28}`，对齐 56px 顶栏的中线）。

只有 macOS 桌面壳是这个形态（`utils/tauri.ts` 的 `isMacOverlayTitlebar()`），两件事都按它开关：

| 件 | 做法 | 为什么 |
|---|---|---|
| 顶栏左侧让位 | `.shell--titlebar-inset .shell__top { padding-left: var(--et-titlebar-inset) }`（80px） | 红绿灯组占 ~68px，再加 12px 呼吸 |
| 拖窗口 | 顶栏 `data-tauri-drag-region="deep"`；登录页根节点不带值（只有点背景才拖） | 没有原生标题栏，不标就整窗拖不动。要权限 `core:window:allow-start-dragging` |

全屏时 macOS 把标题栏整个藏起来 → `is_fullscreen` 为真时摘掉 `shell--titlebar-inset`（监听 resize 去抖 150ms 重问一次）。

## 手机：底栏四页 + 聊天页

```prodoc-flow
graph LR
  TABS(底栏四个同级页面) --> CHATS[会话 chats]
  TABS --> ORG[组织 org]
  TABS --> ACC[账号 account]
  TABS --> SET[设置 settings]
  CHATS -->|点会话行 → mobileChatOpen = true| CHAT[聊天页 · 全屏消息区]
  CHAT -->|返回按钮 / 返回手势| CHATS
  ORG -->|看板里点进去| ORG2[组织管理页面栈 orgStack]
```

| 状态 | 取值 | 说明 |
|---|---|---|
| `mobileTab` | `'chats' \| 'org' \| 'account' \| 'settings'` | 底栏当前页，`chats` 是默认 |
| `mobileChatOpen` | `boolean` | 是否停在聊天页（第二层） |
| `currentChannelId` | `string` | 当前频道；**返回列表时不清空**，再进来消息 / 滚动位置 / 未读游标都还在 |

- 进聊天：`openMobileChannel()` → `mobileChatOpen = true`；若 `atBottom` 则 `nextTick(markCurrentRead)`。
- 返回：`backToChats()` → `mobileChatOpen = false`。
- 聊天页用 `v-show` 保持挂载（不用 `v-if`），草稿和滚动位置才不会丢。
- 底栏四个页面是**同级**：设置曾经是全屏抽屉，现在也走页面（`SettingsDrawer inline`）。
- 底栏的「非会话」标签整体算**一个**返回层（详见 [overlay-stack.md](./overlay-stack.md)）；返回手势从任一非会话页回到会话页。
- 从组织页切走：`watch(mobileTab)` 里 `unwindOrgTo(0)` 逐层弹完页面栈（否则返回时退掉的是组织的历史条目、界面什么都不变）。

### 突起底栏（dock）与磨砂玻璃

- **法向突起（浮雕），不是悬浮、也不是从屏幕底长出来的一条**：底栏是搁在页面上的超椭圆胶囊——`.tabbar-dock` 是 `position: absolute; left/right: 16px; bottom: calc(12px + env(safe-area-inset-bottom))`（四周留白：`z-index: 5`，`pointer-events: none`，按钮 `pointer-events: auto`），表面与页面同色（`--nm-surface-color`），靠 wrapper 上的新拟态双阴影 `box-shadow: relief.$raised`（右下暗、左上亮）从平面上「鼓」出来；内容从它下面滚过去。`.mobile` 是 `position: relative`。用单向下坠的 `drop-shadow` 会读成「浮」；贴屏幕底 / 左右边（`left:0;right:0;bottom:0`）会让三面阴影被屏幕边裁掉、只剩顶边亮线，读成「台阶」——都不对。
- **形状 = 连续曲率（超椭圆）胶囊**：`squircleClipPath({ width, height, radius: height/2, exponent: 2.5 })`（ui-frame 的 squircle 内核；`x^n + y^n = R^n`）按实测盒尺寸生成 `clip-path: path(...)`，`ResizeObserver` 跟着重算（转屏 / 高度 ≤480 那档盒高 64 → 56）。`border-radius` 只是**首帧兜底**（32px）：clip-path 与 border-radius 取交集，轮廓生效时 JS 把 `border-radius` 置 0。
- **表面 + 选中项的磨砂玻璃**，三层从下到上：`.tabbar-dock__surface`（实心 `--nm-surface-color` + 上面的超椭圆 clip-path）→ `.tabbar-dock__lens`（**选中项**的磨砂玻璃片：`--nm-shadow-light` 半透明底 + `backdrop-filter: blur(14px) saturate(1.3)` + 1px 高光内描边，盖住图标和文字，靠 `--slot` 平移，305ms 同 `.filters` 的缓动）→ `nav.tabbar`（按钮）。**玻璃片四边等距**：`--lens-inset`（JS 的 `DOCK_LENS_INSET` = 4px）上下 / 左右同一个值，宽 = 底栏宽 / 4 − 2×内缩，平移步长 100% + 2×内缩 = 一列；轮廓也是超椭圆（`tabbarLensShapeStyle` 的 squircle clip-path：半径 = 底栏半径 − 内缩，28 = 32 − 4、指数 2.5，与真偏移曲线最大偏差 ≈0.3px；普通 `border-radius: 28px` 的圆弧在 45° 处会松到 2.3px），四个角也跟底栏轮廓平行。clip-path 会把元素自己的 box-shadow 一起裁掉，所以那点轻阴影改由同形、同步平移的 `.tabbar-dock::after` 来画。原来选中项的「内凹」（`.nav-icon` 的 `$well` 内阴影）已删掉。玻璃片必须和 `nav` 平级：`clip-path` 会建 backdrop root，套在里面 `backdrop-filter` 就糊不到东西了（Chromium 实测）。**网格与玻璃片同中心**：`nav.tabbar` 横向 padding = 0（`padding: 6px 0`），四列 = 底栏宽度的四等分（列中心 = 46 + k·92，与玻璃片中心重合）；不给左右 padding，否则列宽变窄、整体内缩，玻璃片和图标会差 6px（越靠边差得越多）。
- **阴影轮廓**：wrapper `.tabbar-dock` 的 `border-radius` 由 JS 写成超椭圆的等效圆（`DOCK_SHADOW_RADIUS_RATIO = 0.95` × 盒高/2 → 64 高时 30.4px；与超椭圆最大偏差 ≈1.6px，阴影本身 7~8px 模糊看不出来）——box-shadow 只跟 border-radius（圆弧）走；wrapper 不能加 `clip-path`（会裁掉自己的 box-shadow），也不能用 `filter: drop-shadow`（会建 backdrop root，选中项的 `backdrop-filter` 失效）。
- **内容让位**：`.mobile` 上 `--et-dock-space: calc(76px + env(safe-area-inset-bottom, 0px))`（dock 高 64 + 底距 12 + 安全区）。`_mobile-page.scss` 的 `.page__scroll` / `.page__foot`、`SettingsDrawer` 页面模式的 `.nm-tabs__panel`、`MobileShell` 的 `.inbox` 都在 `padding-bottom` 里加上它——否则最后一行 / 底部主按钮会被压在底下的 dock 盖住。

### 会话列表页的筛选
`filters = ['全部', '未读', '频道', '单聊']`，`filter` 是页内状态；空态文案随之变化，并给「查看全部会话」的回头路。

### 组织页：`OrgBoard` 三个 tab + 页面栈
### 会话列表页的筛选

`filters = ['全部', '未读', '频道', '单聊']`，
| `team` | 子组织详情（`id`） |
| `group` | 用户组详情（`id`） |
| `new-team` | 新建子组织（`parentId` 可空：从详情页进来上级已定） |
| `new-group` | 新建用户组 |
| `pick-lead` | 选负责人（`teamId`） |
| `pick-parent` | 选上级组织（`teamId === null` 表示给新建子组织选） |
| `pick-team-member` | 选子组织成员（`teamId`） |
| `pick-group-member` | 选用户组成员（`groupId`） |

`pushOrg` / `popOrg` / `replaceOrg`（如新建成功后换成新子组织详情）/ `unwindOrgTo(level)`（逐层弹，每弹一层 `await nextTick()` 让返回层看到一次开→关）。

`OrgBoard` 的三个 tab 是 `概览 / Agent / 组织管理`。`OrgManagePage` 通过 `emit('new-channel', 'public', teamId)` / `emit('open-channel', id)` 把「新建频道」「点频道」上抛（`OrgBoard` → `MobileShell` → `AppShell`），频道列表读同一份 `channelState.channels`（`team_id === selected.id`）。

### 设置页（手机与桌面共用同一份 `SettingsDrawer` 内容）

`tab: 'workspace' | 'audit' | 'webhook' | 'push' | 'identity' | 'about' | 'devtools'`（工作区 / 审计 / Webhook / 通知 / 加密身份 / 关于 / 开发辅助工具）。
桌面是右侧抽屉（`showSettings`），手机是底栏的一页（`inline`）。

### 开发辅助工具（devtools）

| 件 | 状态 / 位置 | 说明 |
|---|---|---|
| 截图悬浮球 | `devToolsState.ballEnabled`（localStorage `echoteam.devFloatBall`，默认关） | `DevFloatBall.vue` 挂在 `AppShell`，`Teleport to="body"`，`z-index` 压过抽屉遮罩（`--nm-z-overlay + 20`）。**点一下展开菜单**：`截屏`（`captureToGallery()` → `stageComposerAttachment()`）或 `选择图片`（隐藏 `<input type=file accept=image/* multiple>` → `stageComposerAttachment()`）。点菜单外 / Esc 收起；`menuOpen` 在组件内。根元素带 `data-nm-outside-click-ignore`（ui-frame 外点豁免标记）：点球 / 它的菜单不算「点了外面」——展开着的组织下拉、Select 下拉、消息操作条都**不会**收起（截图里也就拍得到它们）；client 自己在 document 上的外点监听（`ChannelSidebar` 组织下拉、`MessageList` 消息操作条）走 `utils/outsideClick.ts` 的 `isFromOutsideClickIgnoredZone(event)`（用 `composedPath()`，菜单已被 v-if 摘掉也认得出） |
| 页面截图 | `utils/screenshot.ts` 的 `capturePage()` | DOM 快照 → SVG `foreignObject` → canvas → PNG（data: URL，blob: 会把 canvas 弄脏）。`[data-shot-ignore]` / `.nm-toast-container` 不进快照；滚动容器用 wrapper 负 `margin-top`（`translateY` 会让 foreignObject 里的图片画不出来）；**图片不放进快照**——快照里只留同尺寸透明占位，画完快照后用 `drawImageJobs` 按 object-fit 自己 drawImage，并裁到 视口∩祖先 overflow；`textarea` / `input` 的值写回、`<canvas>` 转 `<img>`。**快照要和真实渲染一致，靠这四条**：① CSS 取样式表的**原始文本**（`<style>` 的 textContent / `<link>` 同源 fetch），不用 `rule.cssText`——Chromium 的 CSSOM 在「`padding: var(...)` 简写 + 长写覆盖」时会把简写序列化成 `padding-top: ;`（空值）让 padding 失效（消息列表整块上移 12px 等，全站 13 条规则中招）；② 把 `<html data-theme>` 抄到快照根（暗色 token 是 `[data-theme=dark]` 属性选择器；不抄的话 Teleport 到 body 的弹窗 / 抽屉 / 菜单在快照里是亮色），③ 抄 `<html lang>`（没有 lang 时中日韩字体回退不同 → 行高差 1~2px、列表越往下越偏），并 `:root` 改写成 **类** `.shot-root`（id 选择器特异性 (1,0,0) 会压过 `[data-theme=dark]` 的 (0,1,0)；类选择器同档、靠书写顺序暗色胜出）；④ 快照里隐藏滚动条（`scrollbar-width: none` / `::-webkit-scrollbar`）——macOS 滚动条是 overlay，foreignObject 栅格化会画成常驻的粗灰条；⑤ **外阴影硬环 → `outline`**（`convertRingShadowsToOutline`）：WebKit 的 foreignObject 栅格化只把外层 `box-shadow` 画右半边（`0 0 0 3px 主色` 的聚焦环从元素中线才出现；Chromium 正常），`outline` 两边都完整且跟 border-radius；快照前对每个元素解析 `getComputedStyle().boxShadow`，把「非 inset、x/y=0、blur=0、spread>0」那层摘掉并写成 `outline: <spread>px solid <color>`（元素本身已有 outline 的跳过）|
| 内置图库 | IndexedDB `echoteam-shot-gallery` / `shots`（`stores/devTools.ts`） | 一张一条 `{id, blob, width, height, createdAt}`；不写系统相册。`shotGallery.shots` 按时间倒序 |
| 发到输入框 | `StageComposerAttachment`（`stores/composerDraft.ts`）→ `ComposerBar` 的 `watch` → `uploadFile` | 不再直接发消息：截图（及图库里的任意一张）先放进输入框的待发区（同选文件那条 chip），可写正文 / 移除 / 回车发送 |

## 没有频道的空态

`currentChannel === null` → `main` 显示 `NeumorphismEmpty`：「还没有可用的频道。点左下角「组织管理」或左上角「＋」新建一个频道，然后 @ 一下 Agent。」
