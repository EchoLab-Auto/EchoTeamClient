//! EchoTeam 桌面 / 移动客户端外壳。
//!
//! 这个 crate 刻意做得很薄：**没有任何业务逻辑**，只是一个把已构建的前端产物
//! 装进系统 WebView 的容器。原因：
//!
//! - 业务逻辑全在前端（Vue）里，壳里重复一份就会两边漂移；
//! - 三端（Ubuntu / macOS / Android）共用同一份前端产物，行为才一致；
//! - 壳越薄，系统库的兼容面越小，越不容易在某个平台上"差一个 API 就起不来"。
//!
//! 网络请求由网页自己用 `fetch` / `WebSocket` 发到远端服务端（地址在构建期
//! 通过 `VITE_ECHOTEAM_API` 注入，见 `src/api/base.ts`），壳不代理流量、
//! 不注入自定义协议——因此不需要 Tauri 的 http / websocket 插件，
//! 也就不需要在 capabilities 里放行它们。

mod notify;
mod updater;

/// 移动端入口：Android 用 `#[tauri::mobile_entry_point]` 生成 JNI 侧调用点。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // 两个自定义命令，都只服务于"客户端自更新"这一件事：
        // - `update_identity`：告诉网页"我是哪个版本、跑在什么平台"
        // - `install_update`：下载 → 校验 → 替换自己 → 退出
        //
        // 没有接 Tauri 官方的 updater 插件：它强制要求签名密钥（文档明确写了
        // 不可关闭），而本项目的更新源是自己的一台服务器。详见 updater.rs 顶部。
        // 系统通知：桌面壳里唯一能让消息"弹出来"的路径。
        // Web Push 在 WebView 里不可用（没有 PushManager），见 notify.rs 顶部。
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![
            updater::update_identity,
            updater::update_progress,
            updater::install_update,
            notify::notify
        ])
        .run(tauri::generate_context!())
        .expect("EchoTeam 外壳启动失败");
}
