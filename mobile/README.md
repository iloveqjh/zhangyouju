# 账有据 iPhone 工程

这个 Xcode 工程以 Capacitor 封装账有据，应用的网页资源随包放入手机。个人账本、公司账本和合成示例使用同一套本地记账模块。手机原生应用使用独立的数据空间，电脑浏览器里的账本可通过备份文件迁移。原生导出和恢复仍需真机验证。

## 在 Mac 上安装到自己的 iPhone

测试设备使用 iOS 17 或更高版本。XLSX 导入依赖 WebKit 的压缩流接口，iOS 17 是本工程选择的试用基线。开发机器使用 Capacitor 8 支持的 Xcode 和 macOS 以及 Node.js 24 或更高版本。从源码包的根目录执行以下命令。 [Capacitor 环境要求](https://capacitorjs.com/docs/getting-started/environment-setup) · [WebKit 压缩流支持](https://webkit.org/blog/13966/webkit-features-in-safari-16-4/#compression-streams-api)

```sh
npm ci
cd mobile
npm ci
npm run sync:ios
npm run open:ios
```

在 Xcode 打开 `App` target 的 **Signing & Capabilities**，选择有权限的 Team。工程以 `dev.ledgerworkspace.ios` 为试用 Bundle Identifier。如果该标识符无法注册，使用团队可注册的标识符，并同步修改 `mobile/capacitor.config.json` 和 Xcode 的 Bundle Identifier。

连接自己的 iPhone，按 Xcode 提示完成信任和开发者模式，在设备列表选中 iPhone 后运行 App。可用 Xcode 的 Personal Team 做个人设备测试，签名有效期和设备数量按 Apple 的规则执行。[Apple 开发者账户说明](https://developer.apple.com/help/account/basics/about-your-developer-account)

## 分发给测试者

使用具备权限的 Apple Developer Program 团队在 Xcode 中 Archive。测试设备已注册时，可以导出签名的 `.ipa` 给该设备安装。也可以从 App Store Connect 通过 TestFlight 分发。[Apple 已注册设备分发流程](https://developer.apple.com/documentation/xcode/distributing-your-app-to-registered-devices/) · [Apple beta 分发流程](https://developer.apple.com/documentation/xcode/distributing-your-app-for-beta-testing-and-releases)

要在已配置签名的 Mac 上重复导出，先在 Xcode 选定签名团队，并将测试 iPhone 注册到该团队。使用 Xcode 导出到已注册设备时生成的 `ExportOptions.plist`，从源码包根目录执行以下命令。输出目录的上级目录须存在。

```sh
bash mobile/export-ipa.sh /path/to/ExportOptions.plist ./ledger-ios-export
```

脚本准备网页资源、归档并导出，在写出 `ledger-ios-export/Ledger.ipa` 前验证签名和设备描述文件。可在 Mac 的本地环境中设置 `LEDGER_IOS_DEVICE_UDID`，让脚本核对目标 iPhone 是否在描述文件内。签名身份和设备描述文件由构建机管理。 [Xcode 命令行导出](https://developer.apple.com/library/archive/technotes/tn2339/_index.html)

Windows 可运行 `npm ci` 和 `npm run sync:ios` 准备工程资源。无签名的 iPhone 设备归档已通过 Xcode 26.6 构建检查。生成签名安装包需要在具备 Xcode 与签名权限的环境中完成归档。 [云端构建记录](https://github.com/iloveqjh/zhangyouju/actions/runs/46429280206)

## 首轮真机验收

1. 飞行模式启动后，新建个人流水，完全退出再打开，核对流水和金额。
2. 从顶部打开「公司账本」，载入合成演示，检查凭证、对账、月结和申报底稿，再切回个人账本。
3. 通过 iOS「文件」选取合成微信 XLSX，核对预览、部分退款和转账配对。
4. 点击个人及公司账本的备份导出，在系统分享面板选择「存储到文件」，将文件重新导入为独立账本，核对流水或凭证。测试公司申报底稿和月度复核包的导出及取消。

这份工程内置本地网页资源。需要服务器的个人云同步、公司云备份和在线 AI 在此试用配置中未连接。Windows 可验证资源准备及浏览器交互。签名、iPhone 文件选择、导出、数据持久化和真机离线行为仍待验收。
