package com.echolab.echoteam

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.annotation.Keep
import androidx.core.content.FileProvider
import java.io.File

/**
 * 把已下载并校验过的 APK 交给系统安装器。
 *
 * # 为什么需要这个文件
 *
 * `updater.rs` 在 Android 上只做到"下载 + 校验"，最后一步得调 Android API：
 * 构造 `content://` URI（Android 7+ 禁止 `file://` 直接外发给别的应用）、
 * 选 `ACTION_VIEW`、指定 APK 的 MIME、加 `FLAG_GRANT_READ_URI_PERMISSION`。
 * 这些用 JNI 反射在 Rust 里写要上百行且编译期查不出签名错误，放在 Kotlin 里
 * 编译器能帮忙。
 *
 * # 为什么是独立文件，而不是写进 MainActivity
 *
 * `MainActivity.kt` 在 `src-tauri/gen/android/` 下——那整个目录是 tauri CLI 的
 * 生成物。重新执行 `tauri android init` 会覆盖它（build-android.sh 只在目录
 * 不存在时才 init，但这条保护只对"目录被删"有效，对"重新初始化"无效）。
 * 单独一个文件不参与生成，删库重建时把这份拷回去即可。
 *
 * # 用户会看到什么
 *
 * 系统安装器界面盖在应用上，显示"是否安装此应用"。这是 Android 的强制交互，
 * 无法跳过——只有平台签名或 Device Owner 才能静默安装。首次安装时系统还会
 * 额外要求"允许来自此来源的应用"，那一步只能用户自己去系统设置点。
 */
/*
 * `@Keep` + `proguard-rules.pro` 里的对应规则是两道保险，缺一不可：
 *
 * 这个方法的唯一调用方是 Rust（JNI 按名字反射查找），R8 在 release 构建里
 * 看不到任何 Java/Kotlin 调用点，会把它当死代码删掉。实测过：第一次 release
 * 打出来的 dex 里这个类存在但 `Direct methods` 是空的——编译不报错，真机上
 * 点「立即更新」才抛 NoSuchMethodException，而且只在 release 包复现
 * （debug 的 isMinifyEnabled = false）。
 *
 * 为什么两处都写：@Keep 依赖 androidx.annotation 能被 R8 识别（当前依赖树
 * 里有，但 AppCompat 换版本时可能变化）；proguard 规则是纯文本，不依赖任何
 * 库的注解语义。任一条失效时另一条兜住。
 */
@Keep
object ApkInstaller {
    /**
     * @param context 任何 Context（Rust 传的是 Application context）
     * @param path    已下载并校验的 APK 绝对路径
     * @return 空串 = 安装器已拉起；非空 = 给人看的失败原因
     */
    @Keep
    @JvmStatic
    fun install(context: Context, path: String): String {
        val file = File(path)
        if (!file.isFile) {
            return "安装包不存在：$path"
        }

        /*
         * 先查「安装未知应用」开关（Android 8+）。
         *
         * 不查的后果：startActivity 不会抛异常，系统安装器要么一闪而过、要么
         * 弹一个"为了安全，你的手机不允许安装此来源的应用"。用户看到的就是
         * "点了更新但什么都没发生"——最糟的那种失败（没有错误信息）。
         *
         * 查到了就直接把用户送到本应用的授权页面，而不是让他自己去设置里翻
         * 三层菜单。返回文案告诉他回来再点一次。
         */
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            !context.packageManager.canRequestPackageInstalls()
        ) {
            return try {
                context.startActivity(
                    Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}"))
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                )
                "需要先允许「安装未知应用」：已为你打开设置页，打开开关后返回本页再点一次更新"
            } catch (e: Exception) {
                "需要先允许「安装未知应用」：请到 系统设置 → 应用 → EchoTeam → 安装未知应用 打开开关（${e.message}）"
            }
        }

        return try {
            /*
             * authority 必须与 AndroidManifest 里 FileProvider 的声明一致：
             * `${applicationId}.fileprovider`。构建期 applicationId 就是包名，
             * 所以这里用 packageName + 后缀拼——写死字符串会在改包名时静默失效
             * （表现为 SecurityException: Failed to find configured root）。
             */
            val authority = "${context.packageName}.fileprovider"
            val uri: Uri = FileProvider.getUriForFile(context, authority, file)

            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                /*
                 * `FLAG_ACTIVITY_NEW_TASK`：从 Application context 起 Activity
                 * 必须带它，否则 AndroidRuntimeException。
                 *
                 * `FLAG_GRANT_READ_URI_PERMISSION`：安装器是**另一个进程**，
                 * 没有这个 flag 它打不开我们的 content:// URI（表现为安装器
                 * 一闪而过，或解析失败）。这两个 flag 缺一不可。
                 */
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)

                /*
                 * `clipData` 不是多余的：`FLAG_GRANT_READ_URI_PERMISSION` 的授权
                 * 是跟着 Intent 里的 URI 走的，而部分 ROM 的安装器（以及 Android 14+
                 * 的传递授权逻辑）是从 `ClipData` 里再取一次 URI。只设 `data` 时
                 * 它们拿不到授权，表现是安装器打开后报「解析包时出现问题」——
                 * 但我们的 APK 是校验过 sha256 的，不可能真坏。
                 *
                 * 两个都带上没有任何副作用：同一 URI 在 data 与 clipData 里各一份。
                 */
                clipData = ClipData.newRawUri("apk", uri)
            }

            context.startActivity(intent)
            ""
        } catch (e: android.content.ActivityNotFoundException) {
            /*
             * 系统里没有能接这个 intent 的 Activity：定制 ROM 把安装器改名
             * 或禁用了就是这样。单独接住它，给一句说得清的话——不然会被
             * 下面的泛 catch 变成"拉起安装器失败：…"，用户看不出所以然。
             *
             * 不用 `resolveActivity` 预先判断：Android 11+ 的 package
             * visibility 默认看不到别的包，要另加 <queries> 才准，否则会
             * 误判成"没有安装器"（比这句 catch 更糟）。
             */
            "系统里找不到能安装 APK 的应用（安装器可能被禁用或精简）"
        } catch (e: IllegalArgumentException) {
            // FileProvider 找不到匹配的 root：file_paths.xml 里没覆盖这个路径
            "安装包不在可共享目录内（FileProvider 未覆盖）：${e.message}"
        } catch (e: SecurityException) {
            "系统拒绝了安装请求：${e.message}"
        } catch (e: Exception) {
            "拉起安装器失败：${e.message}"
        }
    }
}
