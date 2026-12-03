# EchoTeam Client

EchoTeam 的 Web 客户端：一个类飞书的即时通讯界面，**把 Agent 当作一等成员**。

- Agent 与人类共用同一张成员表：出现在频道成员里、有在线状态、可以被 `@username` 提及；
- 一条消息的内容是 `Block[]`，可同时包含正文、**推理过程**与**工具调用**；前端把推理/工具折叠成可展开块，而不是压成一段文本；
- 实时链路走 WebSocket：流式增量逐字到达、工具状态实时流转、Agent 忙碌度实时更新。

技术栈：**Vue 3.5 + Vite 5 + 严格 TypeScript + [`@echolab-auto/ui-frame`](file:/root/src/ui-frame)（新拟态组件库）**。
没有 vue-router / pinia / axios / dayjs：状态用 Vue 的 `reactive`/`ref` 自建，网络用原生 `fetch` + `WebSocket`。

---

## 快速开始

### 1. 启动后端（Rust）

```bash
cd /root/src/EchoTeamServer

# 终端 A：HTTP API + 人类客户端 WS（默认 127.0.0.1:8787）
cargo run -p echoteam-server

# 终端 B：示例 Agent echo（会读 data/agent-token.txt，演示流式/推理/工具调用）
cargo run -p echoteam-agent-demo
```

首次启动会创建 `data/` 与种子数据，开发账号 **`admin` / `admin123`**，并创建 Agent `echo`。
后端默认参数可用环境变量覆盖（`ECHOTEAM_BIND` / `ECHOTEAM_DATA_DIR` / `ECHOTEAM_ADMIN_*` 等，见服务端 README）。

### 2. 启动前端

```bash
cd /root/src/EchoTeamClient
npm install          # ui-frame 是 file: 依赖，装的是本地 /root/src/ui-frame
npm run dev          # http://localhost:5173
```

开发期 vite 把 `/api` 与 `/ws` 代理到 `http://127.0.0.1:8787`（见 `vite.config.ts`，可用 `ECHOTEAM_BACKEND` 改目标），
前端代码里只写同源路径，生产构建后由服务端托管 `dist/`，同源假设在两种模式下都成立。

### 3. 质量门禁

```bash
npm run typecheck    # vue-tsc --noEmit（strict + noUnusedLocals/Parameters）
npm run build        # typecheck + vite build
node scripts/smoke.mjs   # 协议契约回归（需要后端与 echo 在线）
```

`scripts/smoke.mjs` 用 Node 原生 `fetch` + 全局 `WebSocket` 走完整链路：
**登录 → bootstrap → 连接 WS → 订阅 → 发 @echo 消息 → 收到 ack / 流式 block_delta / final**，
并逐帧校验 JSON 形状是否与 `src/api/types.ts` 的协议镜像一致。**Node 需要 22+**（内置 WebSocket）。

---

## 目录结构

```text
src/
├── crypto/
│   └── e2ee.ts         # WebCrypto：ECDH 封装/解包、AES-GCM 正文加解密
├── api/
│   ├── types.ts      # protocol.md 的 TS 镜像：Member/Channel/Message/Block/所有帧 + 运行时守卫
│   ├── http.ts       # fetch 封装：自动 Bearer、统一 {code,message} 错误、401 清 token
│   └── ws.ts         # WS 客户端：连接 / 指数退避重连（上限 10s）/ 心跳 / 帧分发（与框架无关）
├── stores/
│   ├── session.ts    # token 之外的一切会话状态：me/workspace/server/登录态；登录时顺带 bootstrap
│   ├── channels.ts   # 频道、当前频道、成员表、presence、agent_activity、typing
│   └── messages.ts   # 按频道缓存消息；应用 delta / updated / state / ack + 乐观发送
├── views/
│   └── LoginView.vue # 用户名密码登录（预填开发默认账号）
├── components/
│   ├── AppShell.vue        # 三栏外壳 + WS 接线（全部下行帧的 switch）
│   ├── ChannelSidebar.vue  # 工作区 + 频道列表（公开/私有/单聊图标、最近时间、高亮）+ 我 + 主题切换
│   ├── MessageList.vue     # 消息流 + useChatScroll 吸底 + 输入中提示
│   ├── MessageRow.vue      # 宿主自组气泡壳（对照 ui-frame ChatPage 示例）
│   ├── BlockView.vue       # text / reasoning / tool / notice / attachment 五种块
│   ├── ComposerBar.vue     # ChatComposer + @ 补全 + 乐观发送 + 停止任务
│   ├── MemberPanel.vue     # 成员 / Agent 两组；Agent 状态点、能力标签、活跃任务数
│   ├── NewChannelModal.vue # 新建频道（名称/主题/类型/邀请成员）
│   ├── ConnectionBadge.vue # 顶部连接状态（含重连次数与倒计时）
│   └── MentionSuggest.vue  # @ 成员补全列表
├── styles/app.scss   # 全局地基（重置、字体、滚动条）——组件样式一律 scoped
├── utils/format.ts   # 时间/头像缩写/字节数格式化
├── App.vue           # provideTheme + Toast Provider + 登录态切换
└── main.ts           # app.use(NeumorphismUI)
scripts/smoke.mjs     # 协议契约回归脚本
```

### 数据流（谁改什么）

```text
HTTP bootstrap ──► stores/channels.applySnapshot
WS hello       ──► stores/session.applyHello（并校验 protocol_version）
WS snapshot    ──► session.applySnapshot + channels.applySnapshot → 自动 subscribe 全部频道
WS history     ──► messages.setHistory（按 seq 合并，重连补发不会重复）
WS message_*   ──► messages.upsertMessage / applyDelta / applyState
WS ack         ──► 本地 `local:<client_msg_id>` 换成服务端 id
WS presence/agent_activity/channel_changed/typing ──► channels store
WS error       ──► 顶部横幅（原样展示服务端 message）
```

**乐观发送**：`ComposerBar` 先插入 `local:<client_msg_id>`（`seq=0`，排在服务端消息之后），
随后优先由 `message_created`（其 `meta.client_msg_id` 相同）原位替换成服务端消息，`ack` 作为兜底把 id 换成权威值。
两条路径都做，因为广播与 ack 的先后顺序没有协议保证。

---

## 与 ui-frame 的集成

### 依赖方式：`file:` 本地包

```json
"@echolab-auto/ui-frame": "file:/root/src/ui-frame"
```

ui-frame 是一个已构建好的外部库（`dist/` + `d.ts`），本项目**不修改它**，只消费：

- 组件在 `main.ts` 里通过 `app.use(NeumorphismUI)` 全局注册，模板可直接写 `<NeumorphismCard>`；
  需要类型检查/提示时再显式 `import { NeumorphismModal } from '@echolab-auto/ui-frame'`；
- 聊天原子从子路径引入：`import { ChatComposer, ChatFold, ChatCopyButton } from '@echolab-auto/ui-frame/chat'`，
  吸底滚动从 `@echolab-auto/ui-frame/composables/useChatScroll` 引入；
- 主题：`provideTheme()`（`composables/useTheme`）在 `App.vue` 调用一次，根元素绑定
  `:data-theme="isDark ? 'dark' : undefined"`；`useTheme` 同时把 `data-theme` 同步到 `<html>`，
  所以 Teleport 到 `body` 的 Modal / Toast 也能继承暗色变量。

### 两个必须保留的工程配置

1. **`vite.config.ts` 的 `dedupe: ['vue']`**：`file:` 依赖可能解析出第二份 Vue 实例，
   一旦出现，`provide/inject`（主题、Toast、全局配置）会静默失效。dedupe 保证运行时只有一份 Vue。
2. **`tsconfig.json` 的 `paths` 把 `vue` / `@vue/*` 指向本仓库**：ui-frame 的 `d.ts` 若解析到它自己
   `node_modules` 里的 Vue，`Ref` 等类型的唯一 symbol 与本仓库不同，会出现
   "`Ref<HTMLElement>` 不可赋值给 `Ref<HTMLElement>`"这类结构性报错。运行时已经 dedupe，这里只是让
   TypeScript 看到同一份类型。

### 消息行的组装方式

**ui-frame 不提供成品气泡**：`ChatBubble` / `ChatTray` 已解散，气泡壳由宿主 CSS 承担
（参考 `ui-frame/examples/pages/ChatPage.vue`）。本项目的 `MessageRow.vue` 照搬了那套配方：
`role → 对齐/底色/非对称圆角`，内部用 `BlockView` 渲染块；`ChatFold` 负责推理/工具的折叠行为，
折叠标题的文案由宿主决定（「思考过程」/「工具名 + 运行中/成功/失败」）。

---

## 协议要点与实现约定

- **帧是 tagged JSON**（`{"type": "...", ...}`），所有下行帧在 `api/ws.ts` 用 `isServerFrame` 守卫，
  形状不对的帧直接丢弃而不是让渲染层崩；
- `block_delta` 只往 `blocks[block_index].text` 追加（reasoning 同样处理），
  `message_state_changed` 只改状态不重建消息（保住节点身份与滚动位置）；
- 断线自动重连：500ms 起指数退避、封顶 10s；重连成功后重新订阅全部频道（服务端会补发 history）；
- 心跳：每 25s 发 `{type:'ping'}`，超过 70s 收不到任何帧视为半开连接，主动断开触发重连；
- 协议版本：`hello.server.protocol_version` 与编译期常量 `PROTOCOL_VERSION` 不一致时，
  顶部横幅明确提示"服务端协议版本不匹配"，而不是继续跑。

### 与文档的一处实测差异

`protocol.md` 声明"所有时间戳是 Unix 毫秒"，但登录响应的 `expires_at` 实际按 **Unix 秒** 签发
（服务端 `auth.rs` 用 `now_secs()`）。客户端只做"是否过期"判断，不影响界面；已在
`src/api/types.ts` 与 `scripts/smoke.mjs` 中记录该差异，未修改服务端。

---

## 已知限制（M0）

- **没有路由/状态库**：只有"登录 / 主界面"两个状态，用 `session.status` 切换；stores 是模块级单例，
  一个标签页对应一条 WS 连接（服务端按连接广播，多连接会重复收帧）。
- **消息流未做分页与虚拟滚动**：首次订阅只取每个频道最近 60 条（服务端 `history` 的上限），
  更早的消息暂未提供"加载更多"入口；消息量很大时应换虚拟列表。
- **未接编辑/撤回/已读 UI**：协议支持 `edit` / `read`，客户端的 `ClientFrame` 已建模，
  但界面上还没有入口（M1 范围）。
- **单工作区**：服务端 M0 只有一份 workspace；客户端 UI 也未做切换器。
- **附件只读展示**：`attachment` 块能渲染，但上传入口未接（M2）。
- **私有频道/单聊的成员管理**：创建弹窗可以选成员，但创建后不能增删成员（M1）。
- **断线期间的消息**：重连后靠 `history` 补最近 60 条；如果断开期间消息很多，中间段可能缺失，
  需要后续用 `before_seq` 补拉。

---

## 目录结构（完整）

```text
src/
├── api/
│   ├── types.ts      # 协议 TS 镜像（含所有帧与 DTO 的运行时守卫）
│   ├── http.ts       # fetch 封装 + 全部 HTTP 端点
│   └── ws.ts         # WS 客户端（重连/心跳/帧分发，不依赖框架）
├── crypto/
│   └── e2ee.ts       # WebCrypto：P-256 ECDH + HKDF + AES-GCM
├── stores/
│   ├── session.ts    # token / me / 登录登出
│   ├── channels.ts   # 频道、成员、presence、agent 活跃度
│   ├── messages.ts   # 按频道缓存消息、增量合并、乐观发送
│   ├── unread.ts     # 未读汇总（WS 推送 + 本地清零）
│   ├── approvals.ts  # 待审批请求
│   ├── workspace.ts  # 多工作区与切换
│   ├── audit.ts      # 审计分页（游标 before_id）
│   ├── webhooks.ts   # Webhook CRUD
│   ├── push.ts       # Web Push 订阅（SW + VAPID）
│   ├── call.ts       # 通话状态 + WebRTC 协商
│   └── e2ee.ts       # 频道密钥分发/解包/明文缓存
├── views/LoginView.vue
├── components/
│   ├── AppShell.vue          # 三栏 + 帧分发 + 全局弹层
│   ├── ChannelSidebar.vue    # 频道列表 + 未读 + 搜索/设置入口
│   ├── MessageList.vue / MessageRow.vue / BlockView.vue
│   ├── ComposerBar.vue       # 输入 + @补全 + 附件 + 加密发送
│   ├── MemberPanel.vue / MemberManageModal.vue
│   ├── ApprovalCard.vue      # 审批卡片（M2）
│   ├── SearchPanel.vue       # 搜索面板（M1）
│   ├── AuditPanel.vue        # 审计（M3）
│   ├── SettingsDrawer.vue    # 五页设置抽屉（M3/M4）
│   ├── CallOverlay.vue / CallBar.vue  # 通话（M4）
│   ├── ThreadPanel.vue / EditMessageModal.vue / NewChannelModal.vue
│   └── NewWorkspaceModal.vue / MentionSuggest.vue / ConnectionBadge.vue
└── styles/app.scss
public/sw.js                  # Service Worker（接收推送）
scripts/
├── smoke.mjs                 # 协议契约回归（对真实服务端）
└── e2ee-test.mjs             # E2EE 双实现往返验证（WebCrypto ↔ node:crypto）
```

## 端到端加密的工作方式

```text
① 每个成员生成 ECDH P-256 密钥对；私钥存 IndexedDB，公钥上传服务端
② 建私有频道时勾「端到端加密」
③ 创建者生成 32 字节频道密钥，对每个成员用 ECDH+HKDF+AES-GCM 封成信封
   （信封自带发送者公钥，所以接收方只凭信封 + 自己私钥就能解）
④ 发消息：正文 AES-GCM 加密成 EncryptedBlock；服务端只存密文
⑤ 收消息：拉信封 → 解出频道密钥 → 解密渲染
```

**服务端读不到正文**，代价是：

- Agent 不能进加密频道（它需要明文上下文）；
- 新成员加入需要一名在线成员补发信封；
- 换设备历史不可读（私钥在本地）。

`scripts/e2ee-test.mjs` 用 node:crypto 独立实现同一套算法做交叉验证——
任何一边改了曲线、HKDF info、AAD 或信封布局，这个脚本会红。

## 验收

```bash
npm run typecheck   # 零错误
npm run build       # 零错误
node scripts/smoke.mjs      # 协议契约（50 项）
node scripts/e2ee-test.mjs  # E2EE 双实现（8 项）
```

浏览器实测（本地脚本，不入库）：主界面 16 项、E2EE 8 项、双端通话 8 项。

## 已知限制

- 视觉细节未经设计评审：配色与间距走 ui-frame 的令牌，但没有做过专门的视觉打磨。
- 消息只拉最近 60 条 + 向上翻页；没有虚拟滚动（几千条以上会卡）。
- 搜索是服务端 LIKE，无高亮定位到具体消息位置（只切到频道）。
- 通话只配 STUN：跨 NAT 需要自建 TURN；>4 人需要 SFU（未做）。
- 推送需要 HTTPS：本地 http 下浏览器不允许注册 Service Worker，界面会明确提示"不支持"。
- 单工作区内的消息量没有分页优化；`audit` 页一次最多 50 条，靠游标翻页。
