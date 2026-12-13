# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile

# ─────────────────────────────────────────────────────────────────────
#  自更新：APK 安装器
#
#  **必须保留，否则 release 包里这个方法会被 R8 删掉。**
#
#  它的唯一调用方是 Rust（updater.rs 的 install_android 用 JNI 按名字
#  `com/echolab/echoteam/ApkInstaller.install` 反射查找）。R8 做静态分析时
#  看不到任何 Java/Kotlin 调用点，于是把整个方法当死代码裁掉——编译期不报错，
#  dex 里类还在、方法是空的，真机上点「立即更新」才炸 NoSuchMethodException。
#
#  实测：0.2.5 第一次 release 构建出来的 classes.dex 里
#  `Class descriptor: Lcom/echolab/echoteam/ApkInstaller;` 的
#  `Direct methods: -`（零方法），就是这个原因。
#
#  保留整个类而不只保留方法：类名本身也被反射用到，改名会导致同一类失败。
# ─────────────────────────────────────────────────────────────────────
-keep class com.echolab.echoteam.ApkInstaller {
    <methods>;
}
