# 账有据 Android 工程

Android 应用将记账页面和计算代码打包到手机。个人与公司账本保存在应用自己的数据空间。可用 JSON 备份在网页版、Android 和 iPhone 工程之间迁移账本。

## 构建测试 APK

准备 Node.js 24 或更高版本、JDK 21、Android SDK Platform 36 和 Build Tools 35.0.0。将 `JAVA_HOME` 与 `ANDROID_HOME` 指向相应目录，再在仓库根目录运行以下命令。

```powershell
npm ci
npm --prefix mobile ci
npm --prefix mobile run sync:android
Set-Location mobile/android
.\gradlew.bat :app:assembleDebug
```

在 macOS 或 Linux 上使用 `./gradlew :app:assembleDebug`。生成的调试签名安装包在 `mobile/android/app/build/outputs/apk/debug/app-debug.apk`，应用标识为 `dev.ledgerworkspace.android`。Windows 上若 Gradle 拒绝包含非 ASCII 字符的工作目录，可将源码放在全英文路径后重试。

安装要求 Android 10（API 29）及以上。运行账本需要 Android System WebView 108 或更新版本。内置组件过旧时，应用会显示更新提示。编译与目标 API 为 36。 [Capacitor Android 环境](https://capacitorjs.com/docs/getting-started/environment-setup#android-requirements) · [Android System WebView 更新说明](https://developer.android.com/develop/ui/views/layout/webapps/jetpack-webkit-overview)

## 手机上的核对步骤

将 APK 传到安卓手机，用系统文件管理器打开安装。若系统要求授权，在相应设置中允许该文件管理器安装应用。

1. 安装后断网打开应用。新建一笔个人流水，返回桌面后重新打开，确认金额和记录仍在。
2. 打开「记一笔」，按系统返回键确认先关闭表单。切换其他页面再返回，检查导航和账本选择。
3. 点「公司账本 → 打开合成演示」，检查凭证、银行对账和月结。手机竖屏和横屏均应保留顶部入口与记账按钮。
4. 从原生文件选择器选取合成微信 CSV 或 XLSX，确认预览识别账户、金额、退款和转账。
5. 在设置中导出 JSON，选择「保存到文件」并选定目录。再从该文件恢复为独立副本，核对流水或凭证。

Android 系统文件选择器负责读取用户选中的文件。导出可保存到指定目录或通过系统分享面板发送。江粤校园、森林绿、海湾蓝、夜幕紫和自定义配色随应用提供，状态栏与手势区域跟随账本主题。系统使用三键导航时，按键区采用深色背景以保证可见度。应用本地功能可离线运行，需要服务器的云同步与 AI 服务不包含在此独立测试配置中。
