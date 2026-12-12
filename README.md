# 账有据

账有据是一款面向个人和小企业的本地优先记账工具。个人可以整理微信和支付宝账单、关联退款原单、核对账户间转账。企业可以填制凭证、导入银行流水、对账和月结，从报表查回记账依据。

浏览器通过 IndexedDB 保存账本。金额以人民币整数分存储，分类汇总和余额使用同一套确定性计算。项目早期以 Ledger 为开发名。

## 试试这几个问题

在个人账本的「账本助手」中打开独立的合成演示，按顺序试问「最近三个月餐饮花了多少」「和上月比呢」「明细呢」。本机助手会保留当前分类和查询月份，列出两期金额与每笔分摊。问「帮我复盘这个月」还会检查支出变化、最大消费、预算和待整理记录。

「连续记账」可以一次粘贴多行收支。输入「午餐 18.50；午餐 18.50；收入 兼职 120」，核对助手标出的疑似重复，再决定保存哪几笔。「商户偏好」能查看和修改已记住的分类，也可以停用历史建议。

<p>
  <img src="docs/images/audit.png" alt="WebKit 手机尺寸下的合成月度复盘" width="293">
  <img src="docs/images/batch.png" alt="多笔草稿中重复午餐默认不选" width="293">
  <img src="docs/images/watch.png" alt="合成预算进度和支出趋势" width="293">
</p>

[多轮助手](docs/assistant.md) · [预算与提醒](docs/watch.md) · [本机票据识别](docs/receipts.md) · [远程只读授权](docs/remote-mcp.md)

### 微信小程序独立试用

小粤是江粤校园现有的智能体。公开代码只提供可独立构建的个人记账模块和合成数据。校园应用内的试用与正式接入分开验收。[六项后续工作和验收条件](docs/prd.md#小粤与账有据的后续工作清单)

小粤记账试用复用账有据的整数分计算和查询工具。下图为独立 H5 试用在 WebKit 下的合成测试。另在校园前端的隔离副本验证了小粤入口并生成微信开发预览，手机扫码结果待确认。未启用真实校园登录、云端模型或线上发布。[运行与验收](integrations/wechat/README.md) · [接入评估](docs/campus-review.md)

<p>
  <img src="docs/images/webkit-ledger.png" alt="小粤试用页的本月净支出和逐笔明细" width="293">
  <img src="docs/images/webkit-draft.png" alt="小粤试用页等待确认午餐草稿" width="293">
</p>

## iPhone 界面预览

以下截图使用合成数据，在 Playwright WebKit 的 iPhone 15 尺寸（393 × 852）下从实际网页截取。

### 个人账本

总览显示本月收支、未分类笔数、账户余额和近期流水。点「账本助手」可集中整理分类。

<img src="docs/images/home-personal.png" alt="个人合成账本，展示月度收支、账本助手、账户余额和流水" width="393">

### 账本助手

合成案例中，本月同期净支出从 194 元变为 371.30 元。点击「净支出变化」核对两期流水，或在「整理分类」对照历史商户，逐笔修改建议。点击确认后才保存。

<p>
  <img src="docs/images/assistant-compare.png" alt="对比本月和上月同期净支出与分类变化" width="320">
  <img src="docs/images/assistant-review.png" alt="校内打印和校园咖啡两笔合成支出的分类复核" width="320">
</p>

### 微信账单导入

确认前可以映射支付方式、检查退款原单并配对转账两侧。

<img src="docs/images/wechat-import-preview.png" alt="iPhone 尺寸下的微信 XLSX 导入预览，展示支付方式映射和退款原单" width="393">

[查看退款关联与转账配对明细](docs/images/wechat-import-reconciliation.png)

### 公司账本

手机工作台汇总本期余额、记账凭证和月结状态。月结助手把待核对事项链接到相应的凭证、对账和月结页面。

<img src="docs/images/company-brief.png" alt="公司对账合成演示展示三笔流水和四条分录等待匹配" width="393">

## Android 界面预览

以下截图来自 Android 16 模拟器上运行的测试 APK，依次展示新建的个人账本和使用合成数据的公司账本。

<p>
  <img src="docs/images/android-personal-overview.png" alt="Android 个人账本总览，顶部可切换公司账本，底部可记一笔" width="320">
  <img src="docs/images/android-company-dashboard.png" alt="Android 公司账本的合成演示，展示凭证、对账和月结状态" width="320">
</p>

[下载 Android 测试 APK](https://github.com/iloveqjh/zhangyouju/releases)

## 快速开始

安装 Node.js 24 或以上版本。克隆仓库或解压源码后，在项目根目录运行以下命令。

```sh
npm start
```

打开 [本地账本](http://127.0.0.1:4173/)。启动基础 Web 应用无需安装第三方依赖或配置模型密钥。如需本机图片识别或在手机安装包中内置简体中文模型，先在根目录运行 `npm ci` 安装可选组件。

**一分钟试用助手。** 打开 [账本助手](http://127.0.0.1:4173/#assistant)，在空个人账本点「试用个人合成账本」。试问「上月餐饮花了多少」或「商户书店支出」，点金额查看原消费和退款。点「月度对比」查看本月与上月同期差额。演示数据存在独立本地账本，顶部可以切回原账本。

本地问答支持一组明确的中文问法。外部模型按次授权，可帮助选择查询任务。服务端还支持限时单月汇总授权，可用于本地 stdio 或独立远程只读 MCP 服务。远程接入需自备 HTTPS 和 OAuth 授权服务。 [助手能力与限制](docs/assistant.md) · [接入说明](docs/integrations.md)

- **试用个人账本。** 从「账户」添加银行卡、现金或负债账户并登记期初余额，再用「记一笔」登记收支或转账。也可以从「总览」或「流水」打开「导入账单」，完成文件预览和支付方式映射。
- **试用公司账本。** 点顶部「公司账本 → 打开合成演示」，依次查看已记账凭证、银行对账、月结和财务概览。可另开对账演示练习合并付款、拆分收款和跨月匹配。

## 个人账本

- **记账和分类。** 支持收入、支出、退款、转账和冲正。交易可分摊到多个类别，并记录标签、事项和备注。分类可分层管理。
- **微信与支付宝账单。** 在设备上读取已解压的 CSV 或 XLSX，预览重复、冲突和错误行，核对退款原单及转账两侧。确认前显示涉及账户的余额变动。导入批次可查原行，也可按规则冲正本批新增流水。 [账单格式和脱敏样例要求](docs/statement-formats.md)
- **统计与备份。** 按日期查看净收支、分类及事项汇总，点开相关流水核对金额。可导出 JSON 备份并恢复为独立副本。备份含原始业务信息，请保存在受控位置。

## 公司账本

- **建账与凭证。** 核对公司资料、会计制度和期初余额，录制借贷平衡的凭证，分别审核和记账。已记账的非银行凭证可在同一会计年度的开放期间对冲。
- **银行对账。** 映射银行 CSV 或 XLSX 列，确认币种及借贷方向。可将银行流水与已记账分录逐笔或组合匹配，核对手续费和跨月到账差异。
- **月结与复核。** 排除未完成凭证、余额差异等阻塞后月结。可查看财务概览并导出月度复核包。公司备份可单独启用本机加密版本库。
- **税务工作底稿。** 支持已核验的广东小规模纳税人部分境内服务场景。生成前须确认当期适用申报表和销售事实，设有试点新版提示。正式申报和缴款由经办人在电子税务局办理。 [公司演示、业务边界与依据](docs/company.md)

## 手机试用

电脑与手机处于同一可信局域网时，可将下方示例地址替换为电脑在该局域网内的 IPv4 地址。运行后从手机浏览器打开输出的网址。

```sh
node scripts/mobile-preview.mjs 192.168.137.1
```

局域网 HTTP 预览使用独立的内存服务，适合用合成数据体验流程。PWA 离线重开需先通过本机地址或可信 HTTPS 缓存页面。在 iPhone 的 Safari 中可从分享菜单添加到主屏幕。

| 平台 | 当前支持和验证范围 |
| --- | --- |
| iPhone | 可用 Safari 访问网页版并添加到主屏幕。原生 Xcode 工程最低设为 iOS 17，无签名设备归档已通过 Xcode 26.6 编译。签名安装、文件选择和系统分享仍待真机验证。上方截图来自 WebKit 的 iPhone 尺寸测试。 [iPhone 签名和导出步骤](mobile/README.md) |
| Android | 支持原生测试 APK 和移动网页。APK 面向 Android 10 及以上，需要 Android System WebView 108 或更新版本。内置个人与公司账本，支持系统返回键、文件选择与备份保存。 [构建与手机验收步骤](mobile/ANDROID.md) · [验收记录](docs/verification.md) |

旧浏览器如果缺少 XLSX 解压接口，导入页面会提示改用 CSV。系统版本、浏览器版本和实际设备会共同影响功能可用性。

## 可选的服务器同步

默认服务只监听本机。启用服务器账本后，浏览器可手动同步，服务器按账本和角色隔离访问。发生版本冲突时保留本机操作，能重放的操作可手动合并。会话令牌在刷新后需要重新输入。

下面以 PowerShell 为例。若默认端口上已有应用进程，先停止该实例，再于仓库根目录启动。

```powershell
$env:LEDGER_BOOTSTRAP_TOKEN = node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))"
$ledgerServer = Start-Process node -ArgumentList 'server.mjs' -WorkingDirectory $PWD.Path -PassThru -WindowStyle Hidden
```

应用启动后，在同一窗口发放账本。若需要把现有本地流水同步到一个新服务器账本，先在请求正文中填写「设置」页所示的本地账本 ID。省略 `id` 可创建另一个共享账本。

```powershell
$ledgerBody = @{name='共享账本'} | ConvertTo-Json
$ledgerProvision = Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:4173/v1/admin/workspaces' `
  -Headers @{Authorization="Bearer $env:LEDGER_BOOTSTRAP_TOKEN"} `
  -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($ledgerBody))
```

把返回的 `workspaceId` 和 `token` 填入「设置 → 服务器同步」，然后连接。其他使用者可以按需取得 Editor 或 Viewer 令牌。 [REST、只读 MCP 和模型配置](docs/integrations.md)

| 环境变量 | 用途 |
| --- | --- |
| `LEDGER_DB` | 服务器 SQLite 文件，默认 `data/ledger.sqlite` |
| `LEDGER_HOST`、`LEDGER_PORT` | 默认绑定 `127.0.0.1:4173` |
| `LEDGER_ALLOWED_HOSTS` | 反向代理允许的额外主机名，以逗号分隔 |
| `LEDGER_BOOTSTRAP_TOKEN` | 管理员建账令牌，配置后开启建账 API |

## 开发与测试

```sh
npm ci
npm test
npx playwright install chromium webkit
npm run test:browser
npm run test:browser -- --browser=webkit
```

Windows 如用已安装的 Edge 运行浏览器测试，在 PowerShell 设置 `$env:LEDGER_TEST_BROWSER_CHANNEL = 'msedge'`。运行 WebKit 前，以 `Remove-Item Env:LEDGER_TEST_BROWSER_CHANNEL` 清除这一设置。

- 查看版本、功能演进和待验收项。 [开发日志](CHANGELOG.md)
- 查看存储、导入、同步和金额计算。 [架构与账务口径](docs/architecture.md)
- 查看本地回归结果、合成样本和真实平台待验证项。 [验收记录](docs/verification.md)
- 查看取舍和后续计划。 [产品路线](docs/prd.md) · [开源调研](docs/open-source-research.md)

反馈导入问题时，请附平台、文件类型、复现步骤和预期结果。使用合成行或脱敏样例保留必要的列名与关联，便于复现。 [账单脱敏步骤](docs/statement-formats.md)

## 许可证

手机包选装的 Tesseract 识别核心与简体中文模型保留 Apache 2.0 声明，构建时生成 `receipt-NOTICES.txt`。小程序试用依赖由独立锁文件管理。

项目采用 MIT 许可证。各移动工程保留对应的 Capacitor 许可声明。 [项目许可证](LICENSE) · [iOS Capacitor 许可声明](mobile/ios/CAPACITOR-LICENSE.txt) · [Android 第三方许可](mobile/android/THIRD-PARTY-NOTICES.txt)
