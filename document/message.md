---
prodoc: true
id: message
title: "消息交互：输入区与消息动作"
link: ["approval | 工具审批"]
---

# 消息交互：输入区与消息动作

> **定位**：最常点的两块——输入区（`ComposerBar.vue`）与消息行（`MessageRow.vue`）——的状态。加上线程、搜索、未读三个附属状态。
> 状态源：`ComposerBar` 的 `input` / `pending` / `mentionQuery`；`stores/messages.ts` 的 `messageUi`（`replyTo` / `editingId` / `threadRootId` / `actionsOpenId`）与 `messageState.delivery`。

## 一条消息的发出去程

```prodoc-flow
graph LR
  DRAFT[输入草稿] -->|打 @| MENTION[@ 补全列表展开]
  MENTION -->|Esc| DRAFT
  MENTION -->|Enter / Tab 选中| DRAFT
  DRAFT -->|Enter 发送| SENDING[乐观消息 · delivery = sending]
  SENDING -->|服务端回声 / ack| DONE[定稿 final]
  SENDING -->|realtime.send 返回 false| FAILED[发送失败 · delivery = failed]
```
## 输入区（ComposerBar）

| 状态 | 状态量 | 进入 | 退出 |
|---|---|---|---|
| 空草稿 | `input === ''` | 默认 / 发送后清空 | 输入 |
| 正在输入 | `input` 非空 | 打字 | 清空 |
| @ 补全展开 | `mentionVisible = !dismissed && candidates.length > 0` | 最后一个 `@` 之后无空白且 ≤24 字符 | 选定（`dismissed = true`）/ Esc / 出现空白 |
| 回复目标 | `messageUi.replyTo !== null` | 消息行「回复」→ `setReplyTo()` | `clearReplyTo()` / 发送 / 切频道 |
| 附件上传中 | `pending[*].uploading` | 选文件 / 粘贴图片 → `uploadFile(file)` | 上传完成 → 变成 chip；失败 → toast + 移除该项 |
| 待发图片预览 | `previewItem !== null` | 点待发图片的缩略图（`.attachment-tile__open`） | Esc / 点背景 / 「关闭」；移除该附件时也自动关 |
| 有流式消息 | `hasStreaming`（当前频道最后一条仍是 `streaming`） | Agent 开始流式输出 | 流式结束 / 点「停止」→ `cancel` |
| 已连接 / 未连接 | `props.connected` | 见 [connection.md](./connection.md) | — |
| 语音输入中 | `voiceActive` | 点麦克风按钮 → `toggleVoice()`（`SpeechRecognition.start()`） | 再点一次 → `stopVoice()`；识别自己 `onend`；发送时也会先停 |

关键规则：

- **@ 补全**的键盘协议用 `window` 捕获阶段拦（早于 `ChatComposer` 的冒泡处理）：`ArrowUp/Down` 换项、`Enter`/`Tab` 选中、`Esc` 只关本次补全（不删已输入的 `@`）；`event.isComposing` 时一律放行（中文输入法上屏的 Enter 不能当发送）。
- 选中后插入的是 `@username `（服务端按 username 解析唤醒，显示名里可能有空格）。
- 输入中提示：`watch(input)` 节流 3s 发一帧 `typing`。
- 发送前置条件：`pending` 里不能有还在上传的（否则横幅「还有附件正在上传，请稍候再发送」）；`body === '' && attachments.length === 0` 直接不发。
- **待发附件的样子**：图片是 56×56 的缩略图方块（`.attachment-tile`，**不显示文件名**，文件名只在 title / alt / 预览条里），点它开应用内大图预览（`ImagePreview`：深色遮罩 + 居中画布 + 标注工具 + 文件名 / 下载 / 关闭 / 完成）；右上角 × 角标移除（手机命中区 24×24 再 `::after` 外扩 10px）。非图片附件仍是 `file` 图标 + 名称的 chip（`.attachment-chip`）——没有缩略图可看，名字得留着。
- **预览里的标注（`ImagePreview.vue`）**：工具条有画笔 / 矩形 / 箭头 / 橡皮擦 / 移动 + 3 色（红黄蓝）+ 撤销（Ctrl+Z）/ 前进（Ctrl+Shift+Z 或 Ctrl+Y）/ 清空。橡皮擦：画笔按点切开（被碰到的点删掉，剩下的连续段各自成一条新笔画），矩形 / 箭头碰到就整条删；一次拖动 = 一步历史（没擦到东西不占历史），擦时按半个橡皮直径插值（半径 = 图片宽度的 2%）。历史是 past / future 两个栈（最多 100 步），`commit()` 记一步，清空也走它。标注存在「相对图片的 0..1」坐标里，canvas 像素尺寸 = 图片原始尺寸（导出是全分辨率）。`完成`（只在 ComposerBar 传 `apply-label`）→ `emit('apply', blob)` → 换成一张新的待发附件（先等新图上传成功再删旧的；没画东西时只关闭）。`下载` 有标注时导出 PNG、没标注时下载原图。Esc / 点背景 / 关闭 都收起。
- **预览的遮罩**：半透明深色 + `backdrop-filter: blur(14px) saturate(1.08)`（毛玻璃，背景透出来是糊的）。
- **预览的缩放**：`scale` = 显示像素 / 图片像素，初始 `scale = 0` 表示还没量（canvas 走 CSS 的 `max-width/max-height: 100%` 自适应）；图加载完 `recomputeFit()` 量一次 `min(1, stage.clientWidth/naturalW, stage.clientHeight/naturalH)` 得到 `fitScale`（**封顶 1**，小图不放大），随后 canvas 用显式 px 宽高。`ResizeObserver` 盯 stage：atFit 时跟着重新适应，缩放过就只更新 fitScale。
- **滚轮 / 触摸板（@wheel 在 `.image-preview` 根上，整层都能滚）**：`deltaMode` 先归一到像素（1→16，2→300），倍率 `exp(-delta * k)`，`k = ctrlKey ? 0.01 : 0.0025`（触摸板双指滑动 delta 很小、捏合是 ctrl+wheel）；Safari / WKWebView 的捏合走 `gesturestart/gesturechange/gestureend`（按 gesturestart 的 scale 做基准乘 `gesturechange.scale`）。以指针为锚点。
- **还原按钮**：`atFit`（`|scale - fitScale| < 1e-4`；fitScale 还是 0 时也算 atFit）为真时不显示；不在适应窗口才出现「还原」（`resetZoom()`，Ctrl/Cmd+0 也行）。底栏 − / + 各 1.25 倍；上限 16×、下限 0.05×。放大后 stage 出滚动条，也可切「移动」工具直接拖。底栏显示百分比（相对原始像素）。帧 `.image-preview__frame` 恒为 `height: 100%`，缩放时工具条 / 底栏不跳。
- **乐观发送**：先 `addLocalMessage(...)`（`delivery` 记 `'sending'`），再 `realtime.send(...)`；返回 `false` → `markSendFailed(clientMsgId)` → 该条消息显示「发送失败」并弹横幅。
- 加密频道：`encryptBlocks()` 后**不带明文 `text` 字段**（服务端会拒）；本地乐观消息也用加密后的块。
- 占位文案五态：未连接「正在连接实时通道…」/ 语音输入中「正在听…（再点一次麦克风停止）」/ 回复中「回复 {name}…」/ 移动端「输入消息…」/ 桌面长提示。

### 语音输入（麦克风按钮）

用浏览器的 **Web Speech API**（`SpeechRecognition` / `webkitSpeechRecognition`）：点一下开始听（`continuous = true`、`interimResults = true`，`lang` 跟 `navigator.language`，中文环境固定 `zh-CN`），再说的话就实时填进输入框；再点一下停止。

- `voiceBase` 记"开口之前输入框里已有的文字"，每次 `onresult` 都拿 `voiceBase + 全部识别结果` 重新拼 `input` —— interim 不会越叠越长，也不会冲掉先打的字。
- 识别中：按钮加 `composer-bar__mic--listening`（主色描边 + 呼吸）、`aria-pressed = true`、占位换「正在听…」。
- 出错按 `error` 码翻人话：`not-allowed`/`service-not-allowed`（权限被拒）、`audio-capture`（没麦克风）、`network`（连不上识别服务）、`language-not-supported`、`no-speech`；`aborted` 是我们自己停的，不算错。
- **可用性边界**：`SpeechRecognition` 只有浏览器（Chrome / Edge / Safari）有；桌面壳的 WebView（macOS WKWebView、Windows WebView2、Linux WebKitGTK）不提供这个 API → 点麦克风会 toast 说明，并提示改用 web 版或 macOS 系统听写。按钮始终在（不做 `v-if` 隐藏），否则用户只会觉得"功能没做"。
- 发送时若还在听：先 `stopVoice()` 再清空 `input`，免得识别结果写回空输入框。

### 外部送进来的待发附件（`stores/composerDraft.ts`）

截图悬浮球 / 设置 → 开发辅助工具的「发到输入框」不走自己的发送逻辑：`stageComposerAttachment(file)` 往 `composerDraftState.files` 里放一个 `File`，`ComposerBar` 的 `watch` 取走队列并调 `uploadFile(file)`——与 file input 的 `change` 同一段代码，于是输入框上方出现的待发 chip、上传中 Spinner、移除、随正文一起发送全都复用现成那套。`immediate: true` 兜住"文件在 ComposerBar 挂载前就放进来"（手机在设置页截的图）。

### 输入区的视觉层次（桌面 ≥ 769px）

整个输入区只有**一张**圆角卡片：ChatComposer 的 `__row` 里装着文字槽、附件、发送三样，外面直接是对话区的凹陷井底。

| 层 | 是什么 | 做法 |
|---|---|---|
| 井底 | 主栏 `.shell__main` | `--nm-chat-tray-bg` + inset 内阴影，从顶栏一路铺到窗口底边 |
| 输入区外壳 `.composer-card` | 只是布局盒子 | 无底色 / 圆角 / 阴影（背景直接透出井底，与消息区相连） |
| 卡片（唯一的"框"） | `.nm-chat-composer__row` | `--nm-surface-raised` + 双向柔影，radius 22px，padding 10/12/10/16；聚焦（`nm-chat-composer--focused`，光标在卡内任何控件上都算）再加一圈淡主色 |
| 文字槽 | `.nm-textarea` | 透明、无阴影、无圆角；`rows=1`，上下各 11px 内边距 → 与按钮同高 44px，多行 autoResize 长高，按钮底对齐 |
| 附件 / 停止 | `NeumorphismButton raised` | 与卡片同表面色，双向柔影凸起 |
| 发送 | 主色胶囊 | 可发时主色；禁用时同色内凹槽 + 灰字 |

窄窗（≤ 1150px）卡片内换行：文字占第一行，第二行附件在左、发送在右（`.composer-bar__attach { margin-right: auto }`）。
手机（≤ 768px）仍是贴底输入条：`.composer-card` 自带底色 + 上边框 + 安全区 padding，文字槽保留 1px 框与 `relief.$well`。

## 消息行（MessageRow）

一条消息的骨架是**头像（气泡外侧）+ 内容列（名字行 / 气泡 / 元信息行）**：

| 部位 | 说明 |
|---|---|
| 头像 `.chat-row__avatar` | 32px 圆形轻浮雕，**在气泡外侧**：对方在左、自己在右（`.chat-row--user` 是 `row-reverse`）。连续消息组（`compact`）里只留同宽占位（`--ghost`），气泡仍然对齐。首字用 `--nm-accent-text`（浅色主题下主色太亮，在浅灰底上看不清） |
| 名字行 `.chat-row__head` | 只给「别人」、且在气泡上方：名字 + 在线点 + Agent 角标 + 时间（自己的消息不重复名字，时间在下方元信息行） |
| 气泡 `.chat-row__bubble` | 只装正文与操作条。对方气泡左上一角收小、自己气泡右上一角收小（朝头像方向）；自己的底色是 12% 主色偏 + 14% 主色细边，对方的同色系轻浮雕 |
| 正文 `.block--text` | **不再限高滚动**：长消息整段展开，滚动只发生在消息流（`role="log"`）这一层 |
| 附件块 `.block--image` / `.block--attachment` | `image/*` 直接显示缩略图（最大 320×360，点击在应用内打开大图浮层 `ImagePreview`：毛玻璃遮罩 + 滚轮/按钮缩放 + 画笔 / 矩形 / 箭头标注，Esc / 点背景 / 「关闭」收起，底部有「下载」——有标注时导出编辑后的 PNG）；其他文件是文件卡片（名字 + MIME + 体积）。用户与 Agent 发的一样渲染 |
| 待发送图片 `.attachment-chip__thumb` | 选好 / 粘贴图片后 chip 左侧显示 28px 本地缩略图（object URL，发送或移除时释放），上传中也能先看到 |
| 元信息 `.chat-row__meta` | 在气泡下方：线程入口在左、状态/已编辑/时间在右，左右缩进与气泡内文字对齐 |

| 状态 | 状态量 | 说明 |
|---|---|---|
| 操作条展开 | `messageUi.actionsOpenId === message.id` | 触屏：点一下消息展开；桌面：hover 出现（点击不「钉住」）。操作条是**气泡自己的最后一行**（`grid-template-rows/columns: 0fr` 折叠，平时 0 高），展开时气泡长出一行放按钮，不是浮在气泡上的浮层。点消息以外的地方由 `MessageList` 的捕获监听统一收起 |
| 可编辑 | `canEdit = isMine && state === 'final'` | 只有自己的、定稿的消息 |
| 可撤回 | `canRecall = !deleted && (isMine \|\| owner/admin)` | 管理员可撤回他人消息 |
| 撤回确认 | `confirmingRecall` | 点「撤回」先弹确认（popconfirm） |
| 撤回中 | `recalling` | `submitRecall()` 在飞，防重复点 |
| 已撤回 | `message.state === 'deleted'` | 整行变居中灰字「此消息已撤回」 |
| 纯系统提示 | `systemOnly` | `BlockView` 的弱化行，不给操作条 |
| 发送中 / 失败 | `delivery === 'sending' / 'failed'` | 行尾小字「发送中…」/「发送失败」 |

操作条按钮：**回复**（`setReplyTo`）、**查看线程**（`openThread(threadRootId)`）、**编辑**（`openEditor`）、**撤回**（确认后 `recallMessage`）。
线程入口的根：自己是回复 → 用 `reply_to`；自己是根且有回复 → 用自己。

## 线程（ThreadPanel）

`messageUi.threadRootId` 非空 → 抽屉打开（也是一个返回层）：

- `loading` → `listReplies(id)` → `replies`；根消息不在当前窗口时退化为只显示回复。
- 底部输入：`draft` + `sending`，Enter 发送（`send` 帧带 `reply_to`），不回用 `ComposerBar`（那里一整套 @ / 附件 / 回复目标的状态不该塞进抽屉）。

## 搜索（SearchPanel）

桌面端的弹出方式是**右栏那一列的展开**：`showSearch` 打开时 `.shell__body` 第三列（`--et-side-col`）伸缩到 `--et-members-col`（296；中间档 240）——**和成员栏一样宽**，列里是 `aside.search-col`（头部 56px：标题「搜索」+ 折叠按钮 `.search-col__collapse`；body 里是 `SearchPanel`）——和成员栏共用同一列、同一条 `grid-template-columns 0.2s ease`，内容让位、没有遮罩（点 🔍 和点 👥 的展开效果一样）。头部那颗折叠按钮和成员栏的 `.member-panel__collapse` 是同一颗（ghost square 26、`chevrons-right`、header 最右）：`collapseSearch()` = `closeSearch()` + `setMemberPanelCollapsed(true)`，把整列收到 0。移动端仍是 `NeumorphismDrawer`（`position="right"`、`:width="460"`、`destroy-on-close`）。`SearchPanel` 只管输入 + 结果：撑满容器高度（`height: 100%`），结果列表自己滚、输入框留在顶上。

| 状态 | 触发 |
|---|---|
| 空 | `query.trim().length < 2` → 清空 `searchHits`、不打请求 |
| 去抖中 | 输入后 300ms 的 `setTimeout` |
| 加载 | `searchLoading = true` |
| 命中 | `searchHits = hits`（最多 30 条）；用 `searchToken` 丢弃过期响应 |
| 失败 | 横幅「搜索失败」 |

`SearchPanel` 的几条内容规则（0.3.54 整理）：

- **搜索框要看得见**：`.search-panel__field :deep(.nm-input)` 加 `border: 1px solid var(--nm-border-medium)` + `background-color: var(--nm-surface-raised)`。`NeumorphismInput` 平时只有 inset 阴影、无边框，暗色下和表面色同色，在 WKWebView 里阴影还会被 `overflow`+圆角裁掉（macOS 截图里搜索框是一行平的占位文字）。
- **聚焦环不能被裁**：`NeumorphismInput` 的聚焦环是 `box-shadow: … 0 0 0 3px var(--nm-primary-color)`（画在盒子外 3px）。`.search-panel` 与 `.search-col__body` 以前是 `overflow: hidden`，而输入框和它们同宽同顶 → 环的上 / 左 / 右三边被裁掉，只剩底边一条绿线。两处都改 `overflow: visible`（滚动仍由 `.search-panel__body { overflow-y: auto }` 管；左右 4px 的 `--et-pad-gutter` 正好放得下这 3px，顶上是 `.search-col` 12px 的 gap）。
- **搜索范围 = 当前频道**（0.3.63 起）：`runSearch` 调 `searchMessages(query, 30, currentChannel.id)`（带 `channel_id`，服务端 `http_channels.rs::search` 只搜该频道；以前不传 = 搜我可见的全部频道）。`SearchPanel` 新增 `channelName` prop：有当前频道时 input 下多一行 `.search-panel__scope`「只搜当前频道 · {名}」、placeholder 变成「在「{名}」里搜索」、空态文案也写出频道名；**搜索面板开着时换频道**会按新频道重搜一次（`watch(currentChannel.id)`，`searchLoading` 先置 true）。只有没选频道（空工作区）才退回全工作区。
- placeholder 默认仍是「搜索消息」（没有当前频道时）——「至少 2 个字符」是规则，写在空态的说明里。
- 空态（初始 / 加载中 / 无结果）**贴着输入框下面**（`.search-panel__state` 不再 `flex:1` 居中，`padding-top: 24`），不飘在整列正中。
- 有命中时列表头顶多一行 `.search-panel__count`「找到 N 条消息」（`--nm-font-xs`、占位色、`tabular-nums`）。

选中一条命中：`setCurrentChannel(channel_id)` → `closeSearch()` → `flashMessage(id)` → 滚动到 `[data-message-id]` 并闪 2.4s。

## 未读（atBottom）

- `atBottom`：`scrollHeight - scrollTop - clientHeight <= 48`。
- 在底部才 `markCurrentRead()`：取「已渲染消息里最大的 seq」（不是 `channel.last_seq`，后者可能比本地真正看到的更靠前）→ `markRead`。
- 消息内容变化（`messageState.revision`）时在底部也补一次（流式输出会一直触发，`markRead` 幂等）。
- 手机上还在会话列表页（`!mobileChatOpen`）时**不**标已读。

## 切频道时的联动

`watch(currentChannelId)` 一次做四件：`atBottom = true`、`clearReplyTo()`、`closeEditor()`、`closeThread()`，然后 `nextTick(markCurrentRead)`。
