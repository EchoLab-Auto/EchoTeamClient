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

## 桌面与移动外壳（Tauri v2）

同一份前端产物可以装进三种壳：**Ubuntu 桌面**、**macOS 的 `.app`**、**Android 的 APK**。
壳刻意做得极薄——`src-tauri/src/lib.rs` 里没有任何业务逻辑，只做一件事：把已构建的
页面装进系统 WebView。业务全在前端，否则三端一定会各自漂移出一份实现。

### 为什么必须先解决"页面地址变了"

浏览器形态下服务端同源托管前端，代码里的 `/api/...` 与 `/ws` 直接打到页面所在的
origin。装进壳之后页面来自自定义协议（Linux/macOS 是 `tauri://localhost`，Android 是
`http://tauri.localhost`），同样的相对路径会**指向壳自己**，请求全部落空。

所以服务端地址在构建期注入，解析顺序在 `src/api/base.ts`：

| 优先级 | 来源 | 用途 |
| --- | --- | --- |
| 1 | 编译期 `VITE_ECHOTEAM_API` | 打包产物内置的地址 |
| 2 | 运行期 `localStorage['echoteam.api']` | 调试用，改完刷新即生效 |
| 3 | 空字符串 | **同源**——浏览器形态的默认，与改造前行为完全一致 |

拼接点只有三处：`http.ts` 的 `request()`、`ws.ts` 的 `buildWsUrl()`、
`http.ts` 的 `attachmentUrl()`。附件链接走 `<a href>` 而不经过 `fetch`，所以那处
必须单独拼（漏了的话文件下载会 404）。

### 构建

| 目标 | 命令 | 前置 | 产物 |
| --- | --- | --- | --- |
| Ubuntu 桌面 | `npm run build:desktop -- http://HOST:8788` | Docker | `src-tauri/target/release/bundle/{deb,appimage}/` |
| Android | `npm run build:android -- http://HOST:8788` | Docker | `src-tauri/gen/android/app/build/outputs/apk/` |
| macOS | `npm run build:macos -- http://HOST:8788` | **只能在 macOS 上跑** | `src-tauri/target/release/bundle/{macos,dmg}/` |
| macOS（交叉） | `npm run build:macos:cross -- http://HOST:8788` | Docker | `dist-release/EchoTeam-macos-arm64.zip` |
| macOS（DMG） | `npm run build:macos:dmg -- http://HOST:8788` | Docker | `dist-release/EchoTeam-0.1.0-universal.dmg` |
| Windows（交叉） | `npm run build:windows:cross -- http://HOST:8788` | Docker | `dist-release/EchoTeam-0.1.0-windows-x64-{setup.exe,..zip}` |

**为什么 Linux / Android 走容器**：Tauri 在 Linux 上编译要 `webkit2gtk-4.1-dev` 等
六个系统开发包，Android 要 JDK + SDK + NDK + 四个 Rust 交叉 target（合计 6-8 GB），
装这些都要 root。把工具链关在镜像里，删掉镜像即复原，不污染宿主机。
`scripts/docker/*.Dockerfile` 是那两个环境。

**Windows 也能在 Linux 上交叉编译**（`npm run build:windows:cross`）：Rust 的
`x86_64-pc-windows-gnu` + MinGW-w64 就能产出真正的 PE32+；NSIS 安装包由
Tauri 的 bundler 调 `makensis` 生成，而 `makensis` 有 Linux 版。

两个必须处理的前提（都写在 `scripts/build-windows-cross.sh` 的注释里）：
`target_env = "msvc"` 才静态链接 WebView2 载入器，gnu 工具链下必须有
`WebView2Loader.dll` 在 exe 旁边（安装包会自动带，免安装 zip 得自己带）；
前端产物是编译期嵌进二进制的，改完前端要 `touch` 源码才会重编。

签名同 macOS 一样做不到：Authenticode 要买证书，没签名的 exe 首次运行会被
SmartScreen 拦（"更多信息 → 仍要运行"）。

**macOS 其实可以交叉编译**（`npm run build:macos:cross`，在 Linux 上跑）。

成立的原因是三件事凑齐了：Rust 提供 `aarch64-apple-darwin` 的 std；clang + lld
能做 Mach-O 链接；而 macOS SDK 里的 `libSystem.B.tbd` 是**文本符号存根**，
链接只需要符号名、不需要真正的 dylib。`.app` 本身只是目录结构，Apple Silicon
要求的 ad-hoc 签名又能用纯 Rust 的 `rcodesign` 完成。

做不到的是**公证与真证书分发签名**——那要 Apple 开发者账号与苹果的 timestamp
服务，只能在真 Mac（或 CI 的 Mac）上做。所以交叉编译产出的是 ad-hoc 签名的包，
拷到别的 Mac 首次打开要"右键 → 打开"。

另外 SDK 的版权归苹果、许可协议不覆盖"在非苹果硬件上使用"，内部试验与对外
分发是两个不同的法律处境，用之前请自行判断。

**GitHub Actions 路径**（`.github/workflows/macos-app.yml`）仍然保留：它在真正的
macOS 机器上构建，产出 universal（Intel + Apple Silicon）包，不需要本地任何工具链。

### 打包成 .dmg

`npm run build:macos:dmg -- http://HOST:8788` 一条命令产出通用 DMG，全程在 Linux 上：

| 步骤 | 做什么 | 用什么镜像 |
| --- | --- | --- |
| 1 | 交叉编译 arm64 的 `.app` | `echoteam-android-builder` |
| 2 | 再编 x86_64 并 `llvm-lipo` 合并成通用二进制 | 同上 |
| 3 | 装进 HFS+ 卷、压成 UDZO | `echoteam-dmg-builder` |

第 3 步用 `libdmg-hfsplus`——比特币那套确定性构建当年就是用它在 Linux 上产出
macOS 安装包的，这是它最可信的依据。

DMG 的正确性在 Linux 上可以自证：用 `dmg2img` 反向解码回 HFS+ 镜像、loop 挂载、
检查卷里确有 `.app` 与 `_CodeSignature`。这套往返验证已写进流程，不是靠肉眼。

### 壳里连不上服务端时

按这三层依次查，别一上来就改代码：

1. **地址对不对**：登录页默认折叠着一条"服务器"栏，点开能改地址并"测试连接"。
   地址错是最常见的原因——壳里的地址是打包时写死的，换机器/换端口就失效。
2. **系统放不放行明文 http**：macOS 的 App Transport Security 默认禁止 http，
   表现为 `无法连接服务端：Load failed`。`.app` 的 `Info.plist` 必须带
   `NSAppTransportSecurity`（见 `scripts/docker/build-macos-cross.sh`）。
   macOS 15 起还有"本地网络"权限，首次连接会弹窗，拒绝之后要自己去
   `系统设置 → 隐私与安全性 → 本地网络` 打开。
3. **服务端 CORS 放不放行壳的 Origin**：`tauri://localhost`、`http://tauri.localhost`，
   某些 WebKit 版本会把自定义协议的 Origin 序列化成字面量 `null`，三种都必须在
   `allowed_origins` 里。

### 三个容易踩的坑

1. **服务端 CORS 要放行壳的 origin**。壳里的页面不是 http origin，浏览器照样会带
   `Origin: tauri://localhost`（或 `http://tauri.localhost`）。服务端的
   `allowed_origins` 默认值已经包含这三个，自己改配置时别删掉。
2. **Android 必须开明文 HTTP**。Android 9+ 默认禁止 cleartext，对 `http://` 后端的
   请求会被系统直接掐断，症状是"无法连接服务端"且没有任何提示。
   `scripts/build-android.sh` 会在生成 Android 工程后往 `AndroidManifest.xml`
   写 `android:usesCleartextTraffic="true"`。
3. **HTTPS 只影响"浏览器直开"，不影响壳**。加密与麦克风要求安全上下文，判据是
   **页面的 origin**。壳的 origin 本身就是安全上下文，所以即使后端是 `http://`，
   装成桌面应用或 APK 后 E2EE 与通话**仍然可用**——只有"用浏览器打开 http 页面"
   这种形态会被限制。

### 自动更新（服务端推送 + 客户端自替换）

服务端记着"最新版是哪个"。客户端连上 WS 后自报版本，落后就收到
`update_available` 帧，界面顶部出现一条提示；用户点「立即更新」后：

| 形态 | 点下去发生什么 |
| --- | --- |
| 浏览器标签页 | 页面重新加载，拿到服务端托管的新前端产物 |
| 桌面程序 | 后台下载安装包 → 校验 SHA-256 → 替换自己 → 自动重启 |

浏览器形态**做不到**替换自己（没有文件系统权限，也动不了正在运行的可执行
文件），那里的"更新"就是刷新——界面文案如实这么写，不做"自动安装"的虚假承诺。

#### 链路

```text
连上 WS ──→ 发 client_hello{version, platform, arch, flavor}
              │
服务端比对 ────┤ 没有更新 → 什么都不发
              └ 有更新   → 推 update_available{release}
                              │
                     AppShell 交给 stores/update
                              │
                        UpdateBanner 显示
                              │
                     用户点「立即更新」
                              │
        ┌─────────────────────┴─────────────────────┐
   浏览器形态                                  桌面形态
   location.replace(?_v=版本)              invoke('install_update')
   （换缓存键，绕过任何代理）                    │
                                          Rust: 下载 → sha256 比对
                                                → 平台各自的替换逻辑
                                                → 退出/重启
```

#### 三个平台的替换方式

| 平台 | 安装包 | 做法 |
| --- | --- | --- |
| Windows | NSIS `.exe` | spawn `setup.exe /S`（静默），随即退出自己，让安装器接管 |
| macOS | `.app.tar.gz` | 解压出新 bundle，把旧的改名让位，新的放进去，`open` 启动，后台删旧的 |
| Linux | `.AppImage` | 覆盖 `$APPIMAGE` 指向的文件（先写 `.new` 再 rename，原子），再启动它 |

`deb` 装的客户端不支持自动更新——需要 root，`updater.rs` 会直接返回错误让用户
手动装，而不是弹一个没人看的授权框。

#### 为什么不用 Tauri 官方的 updater 插件

官方文档明确写着签名**不可关闭**（"needs a signature … This cannot be
disabled."）。本项目的更新源是自己的一台服务器，不想引入一套必须长期保管的
私钥。代价是三份平台安装逻辑自己维护；收益是更新源完全自己掌控。

**安全边界必须说清**：现在的校验只到 SHA-256 + TLS。防得住「传了一半」和
「文件被换但清单没换」，**防不住「服务器被完全接管」**（能同时改文件和清单）。
要堵这个洞，就得回到自签密钥那条路。

#### 发布新版本的完整流程

一条命令（`scripts/release.sh`）：版本号五处同步 → 四端构建（Android 签名、
Windows NSIS、macOS universal 的 .dmg 与自更新 .app.tar.gz、Web 同源 dist）→
拷进 `<data_dir>/releases/files/` → 逐平台登记（含 macOS aarch64/x86_64 两条
与 web 一条）→ 提交并推送。

```bash
scripts/release.sh 0.3.19 --notes "登录成功退场动画"
# 中途失败：修好后加 --skip-build 复用 dist-release/ 里已有产物
scripts/release.sh 0.3.19 --notes "…" --skip-build
```

令牌默认读 `ECHOTEAM_TOKEN` 或 `/tmp/token.txt`；Android 签名密码文件默认
`$ECHOTEAM_PASSWORD_FILE` / `~/.config/echoteam/keystore-password` / `/tmp/ks-pass`。
`--help` 有全部选项（`--only`、`--skip-publish`、`--no-push` 等）。
单独登记某一条时仍可直接用 `scripts/publish-release.mjs`（见服务端
`docs/operations.md`「客户端发行」一节）。

Android ARM64 由 `build-android.sh` 生成未签名包。用原密钥库签名，不能用调试证书代替。
`ECHOTEAM_KEYSTORE_FILE` 指定密钥库，`ECHOTEAM_PASSWORD_FILE` 指定仅当前用户可读的密码文件（默认 `~/.config/echoteam/keystore-password`）。签名脚本使用本机构建镜像，且不联网。

```bash
bash scripts/sign-android.sh /path/to/app-universal-release-unsigned.apk
# 将验签通过的正式包放入服务端 releases/files/ 后，使用环境变量 ECHOTEAM_TOKEN 登记
node scripts/publish-release.mjs --server http://127.0.0.1:8788 \
  --platform android --arch aarch64 --version 0.3.10 \
  --file dist-release/EchoTeam-0.3.10-android-arm64.apk
```
发浏览器形态（不需要安装包，只是通知"该刷新了"）：

```bash
node scripts/publish-release.mjs --server … --version 0.2.0 \
  --platform web --arch any --kind web
```

#### 版本号

`package.json` 的 `version` 是唯一来源，构建期注入成 `__APP_VERSION__`。
桌面壳另有一份 `src-tauri/tauri.conf.json` 的 `version`——**这两个必须一起改**：

- 判断「该不该更新」时比的是**安装包版本**（壳的版本），
- 判断「页面是不是新的」时比的是**前端产物版本**。

两者不一致会出现「刚更新完，启动还是提示有新版」的死循环。

#### 验收状态

- 服务端链路（检查 / 登记 / 下载 / WS 推送 / 热发布推送）：已在真机端到端
  验证，含 10 个端点测试与 9 个清单逻辑测试。
- 网页形态刷新：已验证服务端对 `index.html` 发 `no-cache`、对 `/assets/*` 发
  `immutable`。
- **Windows / macOS 的自替换尚未在真机上验证**：构建这些产物需要 Windows 与
  Apple 的机器（CI 里会编译，能挡住编译错误），但"点一下自动装完重启"这个
  行为必须在真机上看一遍。

### 图标

`scripts/make-icon.py` 生成 1024×1024 的母版（Python + Pillow），
`npm run icon` 再交给 `tauri icon` 派生四个平台的全部尺寸与格式
（含 macOS 的 `.icns`、Android 各密度、Windows 的 `.ico`）。改配色只需改脚本里的三个
常量，不要手改任何 PNG。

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
- 断线期间的消息：重连后靠 `history` 补最近 60 条；断开期间消息很多时，中间段可能缺失。
