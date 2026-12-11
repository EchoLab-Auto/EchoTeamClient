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

/// 移动端入口：Android 用 `#[tauri::mobile_entry_point]` 生成 JNI 侧调用点。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // 没有 plugin、没有 command、没有菜单定制：
        // 需要任何系统能力时再加，并同步更新 capabilities/default.json。
        .run(tauri::generate_context!())
        .expect("EchoTeam 外壳启动失败");
}
