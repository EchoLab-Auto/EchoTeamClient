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
//! | Android | `.apk` | **只把文件递给系统安装器**，不替换自己（详见下） |
//!
//! `deb` 装法需要 root 且依赖系统包管理器，本实现不支持——返回明确的错误让
//! 用户去手动装，而不是尝试 `pkexec` 然后卡在一个没人看的授权弹窗上。
//!
//! ## Android 为什么只能"递文件"
//!
//! 三个桌面平台的最后一步都是**进程替换自己的磁盘映像**：Windows 交给 NSIS、
//! macOS 换 bundle 目录、Linux 覆盖 AppImage。Android 上这条路被系统堵死——
//! 应用对自己的 APK 是只读的，安装/覆盖只能由**系统安装器**完成，而安装器
//! 需要用户点一次「安装」。
//!
//! 能做到静默安装的只有两种情况：APK 用平台签名签（只有系统应用能拿到），
//! 或者应用是 Device Owner（企业 MDM 场景）。都不是这个内网工具的形态。
//!
//! 所以 Android 的"自动更新"到「拉起系统安装器」为止，最后一击交给用户：
//! 下载、校验、解包、把 content:// URI 和 MIME 递过去，全自动。

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde::Serialize;
use sha2::{Digest, Sha256};
// `Manager` 提供 `app.path()`：解析应用私有目录（cache/data）必须走它，
// 不能用 std::env::temp_dir()——后者在 Android 上指向一个不可写的系统目录。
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

// ─────────────────────────── 下载进度 ───────────────────────────

/// 进度只有一个读者（前端轮询）和一个写者（下载循环），两个原子量足够。
///
/// 为什么是「全局原子量 + 轮询命令」而不是 Tauri 事件：`install_update` 是
/// 「一次调用、结束时才返回」的命令，下载过程中前端拿不到任何中间状态。事件
/// 系统要走 `plugin:event|listen`，而前端刻意不引 `@tauri-apps/api`
/// （见 src/stores/update.ts 顶部）——一个只读轮询命令的 API 面比事件订阅
/// 小得多，也不依赖任何 capability 权限项。
///
/// 为什么不用 Mutex<Progress>：这只是两个单调递增的计数，`Relaxed` 足够；
/// 加锁反而会在每个 64KB 分块上引入竞争。
static PROGRESS_DOWNLOADED: AtomicU64 = AtomicU64::new(0);
static PROGRESS_TOTAL: AtomicU64 = AtomicU64::new(0);

/// 前端一次轮询拿到的进度快照。
#[derive(Debug, Clone, Serialize)]
pub struct UpdateProgress {
    /// 已落盘的字节数。
    pub downloaded: u64,
    /// 服务端 `Content-Length` 给的字节数；`0` 表示未知（chunked 响应）。
    pub total: u64,
}

/// 当前下载进度。
///
/// 没有进行中的更新时返回 (0, 0)——前端据此只显示"正在下载…"而不显示百分比。
#[tauri::command]
pub fn update_progress() -> UpdateProgress {
    UpdateProgress {
        downloaded: PROGRESS_DOWNLOADED.load(Ordering::Relaxed),
        total: PROGRESS_TOTAL.load(Ordering::Relaxed),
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

    // 上一次失败的进度不能残留：前端轮询到的第一帧必须是这一次的
    PROGRESS_DOWNLOADED.store(0, Ordering::Relaxed);
    PROGRESS_TOTAL.store(0, Ordering::Relaxed);

    let work = staging_dir(&app, &version)?;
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

fn staging_dir(app: &AppHandle, version: &str) -> Result<PathBuf, String> {
    // 版本号来自服务端，虽然已经校验过形状，这里仍只允许安全字符——
    // 它会被拼进路径，带 `/` 或 `..` 就能写到任意位置。
    let safe: String = version
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '-' || *c == '_')
        .collect();
    /*
     * 落盘位置必须问 AppHandle，不能用 `std::env::temp_dir()`。
     *
     * 后者在 Android 上返回 `/data/local/tmp`——那是 shell 用户的目录，
     * 应用**没有写权限**，创建目录就会失败（表现为"下载失败"，但实际连临时
     * 目录都没建起来）。`app_cache_dir()` 在 Android 上是
     * `/data/user/0/<pkg>/cache`（应用私有，可写），在桌面上是各自系统的
     * cache 目录，四条平台统一。
     *
     * 选 cache 而不是 data 目录：更新包是一次性的，用完即弃；放 cache 里
     * 空间不足时系统可以回收，不会让"忘了删的旧安装包"长期占用用户空间。
     */
    let base = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("取应用缓存目录失败: {e}"))?;
    let dir = base.join(format!("echoteam-update-{safe}"));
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
        .connect_timeout(Duration::from_secs(15))
        // 整个请求（含读完 body）的上限。原来一点超时都没有：手机切网、服务端
        // 中途不响应时，「正在下载」会永远停在那里——用户分不清是慢还是死。
        // 600 秒对 8~100 MB 的包在很差的网络上也够。
        .timeout(Duration::from_secs(600))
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

    PROGRESS_TOTAL.store(response.content_length().unwrap_or(0), Ordering::Relaxed);
    PROGRESS_DOWNLOADED.store(0, Ordering::Relaxed);

    // 流式写盘而不是 `bytes()`：安装包几十到上百 MB，一次性读进内存会在
    // 低配机器上直接触发交换。边收边写，内存只在缓冲区这一级。
    let mut file = std::fs::File::create(target).map_err(|e| format!("创建文件失败: {e}"))?;
    let mut stream = response.bytes_stream();
    loop {
        /*
         * 每个分块单独套 30 秒的计时：整体 600 秒超时只兜"总共太慢"，兜不住
         * "连接还在但永远不来了"这种卡死——那正是手机切网/软路由掉线时最常见
         * 的形态。超时报错后用户可以立刻重试，而不是等到十分钟后。
         */
        let next = tokio::time::timeout(Duration::from_secs(30), stream.next()).await;
        let chunk = match next {
            Err(_) => return Err("下载超时：30 秒没有收到新数据".to_string()),
            Ok(None) => break,
            Ok(Some(chunk)) => chunk.map_err(|e| format!("下载中断: {e}"))?,
        };
        file.write_all(&chunk)
            .map_err(|e| format!("写入安装包失败: {e}"))?;
        PROGRESS_DOWNLOADED.fetch_add(chunk.len() as u64, Ordering::Relaxed);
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
        ("android", "apk") => install_android(app, package),
        (platform, kind) => Err(format!("不支持的安装方式：{platform} / {kind}")),
    }
}

// ─────────────────────────── Android ───────────────────────────

/// 把已校验的 APK 递给系统安装器。
///
/// 与三个桌面分支的根本差别：**这里不替换自己**，因此函数返回 `Ok` 之后进程
/// 继续活着（安装器盖在上面）。用户装完、系统把旧进程杀掉，才真正结束。
///
/// 真正的 Android 代码在 `ApkInstaller.kt`（gen/android 下），这里只做一次
/// JNI 静态方法调用。为什么不在 Rust 里直接拼 Intent：
/// `FileProvider.getUriForFile` 需要构造 `java.io.File`、查 authority、算
/// 签名比对——全用 JNI 反射写要上百行且**编译期无法校验方法签名**，写错只
/// 会在运行时抛 `NoSuchMethodException`。把它放在 Kotlin 里，编译器帮忙查。
/// 找到 `com.echolab.echoteam.ApkInstaller` 这个类（缓存成 GlobalRef）。
///
/// ## 为什么不能只写 `call_static_method("com/echolab/echoteam/ApkInstaller", …)`
///
/// 字符串重载走的是 JNI 的 `FindClass`。而 `install_update` 是个 async 命令，
/// 跑在 tokio 的 worker 线程上——那是 Rust 创建的原生线程，靠
/// `AttachCurrentThread` 挂到 JVM。JNI 规范写明：这种线程上的 `FindClass`
/// 用的是**系统类加载器**，在部分 Android 版本/ROM 上找不到应用自己的类
/// （抛 `ClassNotFoundException`，用户看到的是「调用系统安装器失败」）。
/// Tauri/Wry 自己也绕开了 `FindClass`：`wry::android::find_class` 是调
/// `activity.getAppClass(name)`，原因一样。
///
/// ## 两步走
///
/// 1. 先试 `find_class`（多数设备能成，最省事）；
/// 2. 失败就清掉挂起的异常，改用 Application context 的
///    `getClassLoader().loadClass(name)` —— 那是应用自己的 PathClassLoader，
///    打包进 APK 的类它一定加载得到。
///
/// 返回 `GlobalRef` 而不是 `JClass`：`JClass<'_>` 带生命周期，跨不了后续调用；
/// 全局引用没有生命周期，也正好让 `call_static_method` 的 `Desc` 实现可用
/// （jni 只为 `&GlobalRef` 实现了 `Desc<JClass>`）。
#[cfg(target_os = "android")]
fn android_installer_class(
    env: &mut jni::JNIEnv<'_>,
    context: &jni::objects::JObject<'_>,
) -> Result<jni::objects::GlobalRef, String> {
    use jni::objects::JValue;

    const CLASS: &str = "com.echolab.echoteam.ApkInstaller";

    if let Ok(class) = env.find_class(CLASS) {
        return env
            .new_global_ref(&class)
            .map_err(|e| format!("缓存安装器类失败: {e}"));
    }
    // 必须把挂起的异常清掉，否则后面每一个 JNI 调用都会直接失败
    let _ = env.exception_clear();

    let loader = env
        .call_method(context, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])
        .and_then(|value| value.l())
        .map_err(|e| {
            let _ = env.exception_clear();
            format!("取应用 ClassLoader 失败: {e}")
        })?;

    let class_name = env
        .new_string(CLASS)
        .map_err(|e| format!("构造类名字符串失败: {e}"))?;

    let class = env
        .call_method(
            &loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::Object(&class_name)],
        )
        .and_then(|value| value.l())
        .map_err(|e| {
            let _ = env.exception_clear();
            format!("加载安装器类失败: {e}")
        })?;

    env.new_global_ref(&class)
        .map_err(|e| format!("缓存安装器类失败: {e}"))
}

#[cfg(target_os = "android")]
fn install_android(_app: &AppHandle, package: &Path) -> Result<(), String> {
    use jni::objects::{JObject, JString, JValue};

    // 路径必须转成字符串交给 Kotlin：它要用 java.io.File 打开同一个文件。
    let path = package
        .to_str()
        .ok_or_else(|| "安装包路径不是合法 UTF-8".to_string())?
        .to_string();

    /*
     * `ndk_context` 里存的是 **Application context**（tao 在启动时用
     * `getApplicationContext()` 初始化的，见 tao 的 ndk_glue.rs）。
     * 用 Application 而不是 Activity 发起 Intent 有一个约束：必须带
     * `FLAG_ACTIVITY_NEW_TASK`，否则抛 AndroidRuntimeException。
     * 这个 flag 在 Kotlin 侧加（install 方法内部），这里不用关心。
     */
    let ctx = ndk_context::android_context();
    let vm = unsafe { jni::JavaVM::from_raw(ctx.vm().cast()) }
        .map_err(|e| format!("获取 JavaVM 失败: {e}"))?;
    let mut env = vm
        .attach_current_thread()
        .map_err(|e| format!("附着到 JVM 失败: {e}"))?;

    let context = unsafe { JObject::from_raw(ctx.context().cast()) };
    let path_jstring = env
        .new_string(&path)
        .map_err(|e| format!("构造路径字符串失败: {e}"))?;

    let installer_class = android_installer_class(&mut env, &context)?;

    /*
     * 调 `ApkInstaller.install(Context, String): String`——返回空串表示已成功
     * 拉起安装器，非空是给人看的错误原因（比如"用户未允许安装未知应用"）。
     *
     * 为什么错误用 String 回传而不是抛异常：跨 JNI 的异常需要 `ExceptionCheck`
     * + `ExceptionDescribe` 两步才能拿到消息，而且一旦漏检就会污染后续调用。
     * 用返回值把错误变成数据，Rust 侧一次 match 就处理完。
     */
    let result = env
        .call_static_method(
            &installer_class,
            "install",
            "(Landroid/content/Context;Ljava/lang/String;)Ljava/lang/String;",
            &[JValue::Object(&context), JValue::Object(&path_jstring)],
        )
        .map_err(|e| format!("调用系统安装器失败: {e}"))?;

    let message: JString = result
        .l()
        .map_err(|e| format!("读取安装结果失败: {e}"))?
        .into();
    let message = env
        .get_string(&message)
        .map_err(|e| format!("读取安装结果失败: {e}"))?
        .to_string_lossy()
        .to_string();

    if message.is_empty() {
        // 安装器已经盖在最上层。不 exit：让用户能点「取消」退回应用继续用旧版。
        Ok(())
    } else {
        Err(message)
    }
}

/// 非 Android 平台不该有这个函数被调用；给一个显式实现让 `install()` 的
/// match 分支在桌面端也能编译（否则要写 `#[cfg]` 把分支整段去掉，可读性更差）。
#[cfg(not(target_os = "android"))]
fn install_android(_app: &AppHandle, _package: &Path) -> Result<(), String> {
    Err("当前平台不支持 APK 安装".to_string())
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
