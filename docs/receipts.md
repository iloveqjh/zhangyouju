# 票据识别与核对

个人账本在「总览 → 识别票据」打开，公司账本在「工作台 → 识别票据」打开。支持单张清晰中文小票、发票或银行回单。扫描功能需要本机 OCR 组件，手动粘贴文字始终可用。

## 使用流程

<img src="images/receipt-review.png" alt="合成票据的识别原图、字段和草稿确认" width="320">

1. 在文本框粘贴内容，点「提取字段」。也可以展开「从图片识别」，选择 JPG 或 PNG，预览图片后主动点击「在本机识别图片」。选图本身不会发送识别请求。
2. 对照图片和「票据原文」。字段的行号指向文本框，含 OCR 生成的空行。可直接修改日期、人民币金额和来源编号，也可以修改原文后重新提取。原文变化会清除上一次字段预览。
3. 个人账本需要选择收支方向。商户分类沿用现有规则、明确指定的偏好和可关闭的历史推荐。点击「带入记账草稿」后再确认账户、分类、金额和日期。只有点「保存交易」才记账。退款、转账、冲正应使用相应的原交易或专门入口。
4. 公司账本复用发票和回单识别。核对后点「带入凭证识别结果」，再点「填制凭证」。原单金额用于对照，用户自行填写摘要与借贷分录。沿用建账日、会计期间、月结、借贷平衡等检查，扫描不会触发审核、过账或申报。

## 边界与数据流

| 场景 | 处理位置 | 网络与保存 |
| --- | --- | --- |
| 粘贴票据文字 | 当前页面 | 本地解析，无请求 |
| iOS / Android 静态包已内置识别资源 | 本机 Web Worker | 点击识别后仅加载包内脚本和简中模型，图片通过内存传递 |
| 同一台电脑上的回环 HTTP 服务 | 本机 Node 独立进程 | `POST /v1/receipts/ocr`，仅传重新编码的 PNG，不传文件名或账本 |
| 局域网、远程网页、缺少支持的 WebView | 文字提取 | 可先用系统相册识字后粘贴 |

- 页面不持久保存图片或完整原文。关闭弹窗后释放图片 URL 并中止正在执行的识别。个人草稿可将来源编号带入备注，用户可删除。公司结果保留识别字段供当次核对，清除结果即可移除。最终手动保存的字段和普通账目遵循相同备份与同步设置。
- 图片不经过云端大模型。公司页面原有的可选外部解释仅接收 `previewCompanyAssistantRequest` 生成的匿名标记。识别结果不能证明票据真伪、抵扣资格或申报有效性。
- 仅从明确标签提取日期、金额、编号和交易对方。金额使用 `parseMinor` 和 `formatMinor` 做精确转换，不将小数交给浮点数运算。金额冲突、疑似被空格切断、非正数等情况需人工补填。透视、遮挡、表格多列、热敏纸褪色以及小数点漏识别均可能造成误读。多张连拍、PDF 与 HEIC 暂不支持。
- 个人重复提醒覆盖备注编号、已导入的交易号或订单号、同方向同日同商户同额，排除已冲正的交易。公司按未作废凭证的来源编号提示。提醒依据当前账本快照，用户可经核对继续，不构成跨设备唯一约束。

## 运行与资源

在仓库根目录执行以下命令，安装依赖时需要网络。识别运行时使用本地资源。

```powershell
npm ci --include=optional
npm start
```

- 本机服务要求监听地址和调用方均为回环地址，来源、Host、端口必须一致，拒绝代理转发、查询参数及其他方法。仅接受显式长度、不带内容编码的 PNG，最长边 2400 像素，最大 6 MiB。每个服务进程同时处理一张图片，接收上限 15 秒，独立进程运行上限 25 秒。设置 `LEDGER_RECEIPT_OCR=0` 后重启可关闭图片接口，不影响粘贴识别。
- 浏览器选图上限 10 MiB，先在本地画布上缩放并重新编码，清除原始 EXIF。识别文本上限 12,000 字。移动端最长边限制为 1800 像素，Worker 运行上限 35 秒。取消、无法加载组件或解码失败时可改用粘贴。
- `node mobile/stage-ios.mjs` 为两个原生平台准备网页资源。安装根目录可选依赖时，额外生成 `receipt-worker.js`、`receipt-model.bin` 与 `receipt-NOTICES.txt`。当前三项合计约 6.08 MiB，分别用 deflate 试压约 3.03 MiB，实际安装包增量以打包结果为准。未安装可选依赖时构建会提示跳过图片功能，仅保留文字识别。检查产物是否内置可看 `mobile/www/index.html` 的 `data-receipt-local` 标记。
- 电脑进程使用 [Tesseract.js](https://github.com/naptha/tesseract.js) 7.0.0，指定本地 `langPath` 并关闭缓存。移动包使用 [tesseract.js-core](https://github.com/naptha/tesseract.js-core) 7.0.0 的非 SIMD LSTM 核心，脚本内嵌 WebAssembly，附带 Apache-2.0 许可。两者共用 [naptha/tessdata](https://github.com/naptha/tessdata/blob/gh-pages/README.md) 中的 `4.0.0_best_int` 简中模型。`@tesseract.js-data/chi_sim` 1.0.0 的 npm 包标注 MIT，移动包只提取 [Tessdata Best](https://github.com/tesseract-ocr/tessdata_best) 整数化模型并随包附带其 Apache-2.0 许可，不打包 npm 包装代码。未采用 [Windows.Media.Ocr](https://learn.microsoft.com/en-us/uwp/api/windows.media.ocr) 作为桌面依赖，微软列出的桌面支持范围要求应用包标识。

## 验证

```powershell
node --test test/receipts.test.mjs
node mobile/stage-ios.mjs
$env:LEDGER_TEST_RECEIPT_OCR='1'
$env:LEDGER_TEST_MOBILE_RECEIPT='1'
npx playwright test e2e/receipts.pw.mjs --browser=chromium
npx playwright test e2e/receipts.pw.mjs --browser=webkit
```

2026-12-12 使用本地隔离端口、合成账本及合成图片验证。单元和 HTTP 检查共 7 项通过，Chromium 与 WebKit 在 390 × 844 视口分别通过 5 项。两个可选用例实际执行本机及包内简中 OCR，需要可选依赖和简体中文字体。合成发票正确提取 2026-12-12、123.45 元及 123456789 号。空白图、损坏图、包内资源加载失败、关停历史推荐、重复提示、错误同源及公司手动纠错均有覆盖。

移动测试使用真实 staged 文件，模拟 Android 平台标记并拦截网络请求验证不外发。尚未验证 iOS WKWebView、Android 系统 WebView 的真机行为、低内存设备和真实脱敏票据识别率。下一步应在真机分别测试相册授权、缩放后小数点、后台切换取消、长票据及模糊照片。
