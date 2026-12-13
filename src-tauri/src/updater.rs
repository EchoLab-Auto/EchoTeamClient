//! 客户端自更新：下载、校验、替换自己、重启。
//!
//! ## 为什么不接 Tauri 官方的 updater 插件
//!
//! 官方插件强制要求签名（文档原话是 "Tauri's updater needs a signature to
//! verify that the update is from a trusted source. This cannot be disabled."）。
//! 本项目的部署形态是自己的一台服务器 + 内网，没有代码签名证书，也不想为
//! 了一个内部工具引入一套必须长期保管的私钥。于是自己实现——代价是三份平台
//! 安装逻辑要自己维护，收益是更新源完全在自己手里。
//!
//! ## 安全模型（必须说清，因为这里没有签名）
//!
//! - **传输**：TLS（若服务器是 https）。防中间人替换。
//! - **完整性**：服务端给的 `sha256`，下载后本地重算一遍比对。防「传了一半」
//!   和「服务器上的文件被换了但清单没更新」。
//! - **不防**：服务器被完全接管（能同时改文件和清单）。这是自签密钥方案才
//!   能堵的洞，本实现的立场是「服务器和打包机可信」。
//!
//! ## 三个平台各自怎么做
//!
//! | 平台 | 安装包 | 替换方式 |
//! | --- | --- | --- |
//! | Windows | NSIS `.exe` | 静默跑安装器（`/S`），自己先退出；安装器会接管并重启新版 |
//! | macOS | `.app.tar.gz` | 解压出新 bundle，把正在跑的旧 bundle 改名让位，新的放进去，`open` 启动 |
//! | Linux | `.AppImage` | 覆盖 `$APPIMAGE` 指向的文件（rename 是原子的），再启动它 |
//!
//! `deb` 装法需要 root 且依赖系统包管理器，本实现不支持——返回明确的错误让
//! 用户去手动装，而不是尝试 `pkexec` 然后卡在一个没人看的授权弹窗上。

use std::io::Write;
use std::path::{Path, PathBuf};

use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};

/// 发给前端的身份信息：`tauri.conf.json` 里的版本才是**安装包**的版本。
#[derive(Debug, Clone, Serialize)]
pub struct UpdateIdentity {
    pub version: String,
    pub platform: String,
    pub arch: String,
}

/// 当前进程的身份。
///
/// 为什么版本号不从 `__APP_VERSION__`（前端构建期常量）取：前端产物是打进
/// 安装包里的，两者的版本号正常情况下相同，但**判断"该不该更新"必须比安装包
/// 版本**——比错了会出现「刚更新完，启动还是提示有新版」的死循环。
#[tauri::command]
pub fn update_identity(app: AppHandle) -> UpdateIdentity {
    UpdateIdentity {
        version: app.package_info().version.to_string(),
        platform: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
    }
}

/// 下载 → 校验 → 安装 → 退出。
///
/// 正常情况下**不会返回**：进程会在安装器接管后退出。返回值只用于「还没开始
/// 就失败」的情形（下载失败、校验不符、当前平台不支持），让界面能把原因显示
/// 出来。已返回 `Ok` 却没能替换自己是最坏的结果，所以每一步失败都必须向前
/// 传播成 `Err`。
#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    url: String,
    sha256: String,
    kind: String,
    version: String,
    token: String,
) -> Result<(), String> {
    if sha256.trim().is_empty() {
        return Err("服务端没有提供校验值，拒绝安装".to_string());
    }
    if url.trim().is_empty() {
        return Err("服务端没有提供下载地址".to_string());
    }

    let work = staging_dir(&version)?;
    let package = work.join(package_name(&url, &kind));

    download(&url, &token, &package).await?;

    let actual = sha256_of(&package).map_err(|e| format!("校验安装包失败: {e}"))?;
    if !actual.eq_ignore_ascii_case(sha256.trim()) {
        // 校验不过就删掉，避免下次有人误以为"文件已经在本地了"
        let _ = std::fs::remove_file(&package);
        return Err(format!(
            "安装包校验失败（服务端 {}，实际 {}），已丢弃",
            sha256.trim(),
            actual
        ));
    }

    install(&app, &work, &package, &kind)
}

fn staging_dir(version: &str) -> Result<PathBuf, String> {
    // 版本号来自服务端，虽然已经校验过形状，这里仍只允许安全字符——
    // 它会被拼进路径，带 `/` 或 `..` 就能写到任意位置。
    let safe: String = version
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '-' || *c == '_')
        .collect();
    let dir = std::env::temp_dir().join(format!("echoteam-update-{safe}"));
    // 上一次失败留下的半截文件会干扰这次下载：直接清空重建
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建临时目录失败: {e}"))?;
    Ok(dir)
}

fn package_name(url: &str, kind: &str) -> String {
    let last = url.rsplit('/').next().unwrap_or("");
    let cleaned: String = last
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '-' || *c == '_')
        .collect();
    if cleaned.is_empty() {
        format!("package.{kind}")
    } else {
        cleaned
    }
}

async fn download(url: &str, token: &str, target: &Path) -> Result<(), String> {
    use futures_util::StreamExt;

    let client = reqwest::Client::builder()
        .user_agent(concat!("EchoTeam-Updater/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("初始化下载器失败: {e}"))?;

    let mut request = client.get(url);
    if !token.is_empty() {
        request = request.bearer_auth(token);
    }
    let response = request.send().await.map_err(|e| format!("下载失败: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("下载失败：服务端返回 {}", response.status()));
    }

    // 流式写盘而不是 `bytes()`：安装包几十到上百 MB，一次性读进内存会在
    // 低配机器上直接触发交换。边收边写，内存只在缓冲区这一级。
    let mut file = std::fs::File::create(target).map_err(|e| format!("创建文件失败: {e}"))?;
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("下载中断: {e}"))?;
        file.write_all(&chunk)
            .map_err(|e| format!("写入安装包失败: {e}"))?;
    }
    file.flush().map_err(|e| format!("写入安装包失败: {e}"))?;
    Ok(())
}

fn sha256_of(path: &Path) -> std::io::Result<String> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    std::io::copy(&mut file, &mut hasher)?;
    Ok(hex::encode(hasher.finalize()))
}

fn install(app: &AppHandle, work: &Path, package: &Path, kind: &str) -> Result<(), String> {
    match (std::env::consts::OS, kind) {
        ("windows", "nsis") => install_windows(app, package),
        ("macos", "app") => install_macos(app, work, package),
        ("linux", "appimage") => install_appimage(app, package),
        ("linux", "deb") => Err("这个客户端是用 deb 装的，自动更新需要 root，这里不代劳。\
             请到服务端的下载页手动安装新版本。"
            .to_string()),
        (platform, kind) => Err(format!("不支持的安装方式：{platform} / {kind}")),
    }
}

// ─────────────────────────── Windows ───────────────────────────

/// NSIS 静默安装：`/S` 让它不弹向导，`/D` 不传（用安装器记住的目录）。
///
/// 顺序很关键：**先让安装器跑起来，再退出自己**。反过来的话，安装器启动时
/// 旧进程已经消失，主窗口一闪而过没有任何反馈；而且 Tauri 打的 NSIS 里有
/// 「检测并结束正在运行的实例」的逻辑，先退出能让它一路畅通。
fn install_windows(app: &AppHandle, package: &Path) -> Result<(), String> {
    use std::process::Command;

    Command::new(package)
        .arg("/S")
        // NSIS 的参数不涉及 shell，直接 spawn 不会经过 cmd.exe——路径里有空格
        // 也不需要引号，这正是用 Command 而不是 `cmd /c` 的理由。
        .spawn()
        .map_err(|e| format!("启动安装程序失败: {e}"))?;

    // 给安装器一点时间拿到文件锁再退出；立刻 exit 会让它看到"程序还在运行"。
    std::thread::sleep(std::time::Duration::from_millis(400));
    app.exit(0);
    Ok(())
}

// ─────────────────────────── macOS ───────────────────────────

/// 解压 `.app.tar.gz`，替换正在运行的那个 bundle，再启动新的。
///
/// 为什么用「改名让位」而不是直接覆盖：正在运行的 bundle 里可执行文件被内核
/// 持有，`rm -rf` 可能删不掉；而目录改名不涉及里面的文件，一定成功。旧的
/// bundle 由一个后台 shell 延迟清掉——那时旧进程已经退出，文件没人持有。
fn install_macos(app: &AppHandle, work: &Path, package: &Path) -> Result<(), String> {
    let current = current_bundle()?;

    let unpacked = work.join("unpacked");
    std::fs::create_dir_all(&unpacked).map_err(|e| format!("创建解压目录失败: {e}"))?;
    let file = std::fs::File::open(package).map_err(|e| format!("打开安装包失败: {e}"))?;
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(file));
    archive
        .unpack(&unpacked)
        .map_err(|e| format!("解压失败: {e}"))?;

    let new_bundle = find_app(&unpacked).ok_or_else(|| "安装包里没有 .app 目录".to_string())?;

    let backup = current.with_extension("app.old");
    let _ = std::fs::remove_dir_all(&backup);
    std::fs::rename(&current, &backup).map_err(|e| {
        format!(
            "无法把旧版本移到 {}（可能没有写权限，程序装在哪就需要哪的权限）: {e}",
            backup.display()
        )
    })?;

    if let Err(e) = std::fs::rename(&new_bundle, &current) {
        // 换不进去就把旧的放回去——宁可这次更新失败，也不能留下一个空壳
        let _ = std::fs::rename(&backup, &current);
        return Err(format!("放置新版本失败，已回滚: {e}"));
    }

    // 后台清掉旧 bundle：等 3 秒让本进程先退出，否则删的是自己正在用的目录
    let cleanup = format!(
        "sleep 3; rm -rf '{}'",
        backup.to_string_lossy().replace('\'', "'\\''")
    );
    let _ = std::process::Command::new("sh")
        .arg("-c")
        .arg(cleanup)
        .spawn();

    let _ = std::process::Command::new("open").arg(&current).spawn();
    app.exit(0);
    Ok(())
}

/// 当前运行的是哪个 `.app`（`…/EchoTeam.app/Contents/MacOS/echoteam-client` 往上三层）。
fn current_bundle() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| format!("取当前可执行文件路径失败: {e}"))?;
    let mut cursor = exe.as_path();
    for _ in 0..3 {
        cursor = cursor
            .parent()
            .ok_or_else(|| "找不到 .app 目录".to_string())?;
    }
    if cursor.extension().and_then(|e| e.to_str()) != Some("app") {
        return Err(format!("当前不像是一个 .app bundle：{}", cursor.display()));
    }
    Ok(cursor.to_path_buf())
}

/// 在解压结果里找第一个 `.app`（tar 包可能套一层目录）。
fn find_app(root: &Path) -> Option<PathBuf> {
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let entries = std::fs::read_dir(&dir).ok()?;
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) == Some("app") && path.is_dir() {
                return Some(path);
            }
            if path.is_dir() {
                stack.push(path);
            }
        }
    }
    None
}

// ─────────────────────────── Linux ───────────────────────────

/// AppImage 自替换。
///
/// `current_exe()` 在 AppImage 里指向**挂载点**（`/tmp/.mount_xxx/usr/bin/...`），
/// 不是那个 `.AppImage` 文件本身——运行时环境变量 `$APPIMAGE` 才是。先看它，
/// 没有（例如从 deb 装的、或者直接把二进制拷出来跑）才退回 `current_exe()`。
fn install_appimage(app: &AppHandle, package: &Path) -> Result<(), String> {
    let target = std::env::var_os("APPIMAGE")
        .map(PathBuf::from)
        .or_else(|| std::env::current_exe().ok())
        .ok_or_else(|| "找不到当前程序的位置，无法自我替换".to_string())?;

    // 先写成旁边的临时文件再 rename：rename 在同一文件系统内是原子的，
    // 直接往正在执行的文件里写会在中途留下一个损坏的可执行文件。
    let staged = target.with_extension("AppImage.new");
    std::fs::copy(package, &staged).map_err(|e| format!("写入新版本失败: {e}"))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&staged)
            .map_err(|e| format!("读取权限失败: {e}"))?
            .permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&staged, perms).map_err(|e| format!("设置可执行权限失败: {e}"))?;
    }

    std::fs::rename(&staged, &target).map_err(|e| {
        let _ = std::fs::remove_file(&staged);
        format!("替换 {} 失败（可能没有写权限）: {e}", target.display())
    })?;

    // 启动新版本后自己退出；新进程会重开窗口，用户感知就是"闪了一下"
    let _ = std::process::Command::new(&target).spawn();
    app.exit(0);
    Ok(())
}
