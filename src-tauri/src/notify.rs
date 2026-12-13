//! 系统通知。
//!
//! # 为什么不用 Web Push
//!
//! 浏览器形态下客户端订阅的是 W3C Web Push（Service Worker + PushManager），
//! 那套东西依赖**浏览器自己的推送服务**（Chrome 走 FCM、Safari 走 APNs）。
//! 嵌入式 WebView 没有这个身份：WKWebView 不实现 `PushManager`，WebView2 也是。
//!
//! 用户在设置面板里看到的就是这一条：
//!
//! ```text
//! 当前环境无法订阅推送
//! 当前浏览器不支持 Web Push（缺少 PushManager）
//! ```
//!
//! 这不是缺陷，是平台的边界——WebView 里没有"浏览器"这个身份，自然没有它的
//! 推送通道。桌面壳里要让消息弹出来，只有一条路：由壳直接调系统通知中心。
//!
//! # 为什么通知在 Rust 侧发，而不是网页里的 `window.Notification`
//!
//! `tauri-plugin-notification` 的 JS 侧 `sendNotification()` 实际就是
//! `new window.Notification(...)`。而 `window.Notification` 在 WKWebView 里能否
//! 真正弹出系统通知，取决于宿主 App 是否实现了 WebKit 的通知桥——赌的是什么
//! 版本的具体实现，而不是契约。
//!
//! 插件暴露的 Rust API（`NotificationExt`）走的是确定路径：macOS 用
//! `NSUserNotificationCenter`（notify-rust）、Windows 用 WinRT toast、
//! Linux 用 D-Bus 的 `org.freedesktop.Notifications`。所以通知在这里发。
//!
//! # 一个已知边界：桌面端"权限"没有可查询的状态
//!
//! 插件在 desktop 上的 `permission_state()` 恒返回 `Granted`（它认为桌面应用
//! 不需要请求权限）。但 macOS 仍可能在系统层面拦下——尤其是**未签名**的应用：
//! 用户可能在「系统设置 → 通知」里关掉了 EchoTeam。那种情况下 `show()` 未必
//! 报错（notify-rust 在 macOS 上是异步投递的），表现为"点了没反应"。
//! 所以前端的提示要写成"如果没弹出，去系统设置里检查通知权限"，而不是
//! 声称"已开启"。

use tauri_plugin_notification::NotificationExt;

/// 发一条系统通知。
///
/// 返回错误字符串供前端显示——静默失败最难查，尤其是通知这种"用户不主动看就
/// 不知道有没有成功"的能力。
#[tauri::command]
pub fn notify(app: tauri::AppHandle, title: String, body: String) -> Result<(), String> {
    let title = title.trim();
    let body = body.trim();
    if title.is_empty() && body.is_empty() {
        return Err("通知内容为空".into());
    }

    // 系统通知要求标题非空：只有正文时用应用名兜底
    let title = if title.is_empty() { "EchoTeam" } else { title };
    let mut builder = app.notification().builder().title(title);
    if !body.is_empty() {
        builder = builder.body(body);
    }

    builder.show().map_err(|e| format!("系统通知发送失败：{e}"))
}
