# 小粤记账 · 独立试用

这个 uni-app / Vue 3 项目演示将账有据的个人记账能力放进小粤的独立页面。只含演示账本，用游客项目标识。未接入学校账号、真实小粤模型、校园支付、账有据同步服务或线上小程序。请勿输入真实财务信息。

## 试用

在微信开发者工具里导入构建产物 `dist/build/mp-weixin` 所在目录，或解压试用包后选择含 `project.config.json` 的文件夹。电脑也可以启动 H5 试用。两者的数据彼此独立。

1. 进入 A。合成消费合计 76.30 元。「近三月餐饮」为 45.40 元，再问「和上个月比呢」显示比上月同期多 14.20 元，逐笔标明本期与上期。
2. 输入「记一笔 午餐 18.70」。日期为今天，账户为现金，可改分类。取消保留原金额，确认后当天所在月净支出变为 95.00 元。再输入一遍，同日、同商户、同方向、同金额会触发重复提示。仅在确实发生第二笔时勾选并确认。还可输入「记一笔收入 兼职 120」。
3. 退出并选择 B。初次使用时显示 0 元。切回 A 能看到已确认的流水。关闭后需重新选择，身份选择只用作演示，不提供访问控制。
4. 每本最多 500 笔，试用仅支持人民币单账户收支，未提供删除、冲正、云备份或迁移。需要重置时只清理试用项目的 `ledger-trial:v1:sample-a` 和 `ledger-trial:v1:sample-b` 两个本机存储键。不要清理真实校园小程序或账有据的存储。

## 开发

在完整源码根目录使用 Node.js 24+。小程序依赖单独安装，与校园候选使用同代编译器和 Vite 5.4.21。该编译器的 peer 声明固定 Vite 5.2.8，安装时按以下命令配合锁文件。仅用于隔离构建，试用服务只在本机分发已构建的静态文件。

```sh
npm ci
npm --prefix integrations/wechat ci --ignore-scripts --legacy-peer-deps
npm --prefix integrations/wechat run build:mp
npm --prefix integrations/wechat run build:web
node --test test/wechat-channel.test.mjs
npx playwright install chromium webkit
node integrations/wechat/verify.mjs
node integrations/wechat/preview.mjs
```

打开 [H5 本机试用](http://127.0.0.1:4177/)。测试脚本检查主包、分包、编译后 JS 和 H5 手机尺寸交互，拦截非本机资源与数据请求。验证不替代微信开发者工具、微信真机或正式身份接入。

## 如何接入

- 主包只有试用入口、生命周期和合成会话。使用 [uni-app 分包配置](https://uniapp.dcloud.net.cn/collocation/pages.html#subpackages)。`vite.config.js` 将工程外的账本源码解析为分包内模块，构建直接使用同一份账务、月报、智能体、预算与商户偏好模块，避免在公共包预载财务计算代码。试用页只开放其中部分工具。
- `src/subledger/channel.mjs` 将本机读写、身份和日期作为依赖。每次查询和提交都重验身份与代次，存储按账本分开，进入时重放操作。跨日、底层数据变化、草稿失效和重复确认都会阻止写入。没有跨进程原子性保证，生产多设备写入需服务端版本控制。
- 账本页在隐藏或卸载时清空私有输入和草稿，应用退后台撤销演示会话。未使用通用对话、微信网络 API、URL 参数或分享功能传递账单。支持所需 JS 能力的环境才会进入记账分包，不会退回浮点计算。
- 真正合入前需替换 `demo-session.js` 和示例存储，禁用演示种子，增加对账本的明确授权、设备存储保护、撤销及恢复。小程序各包在同一运行环境内，分包不能提供安全隔离。详见[小粤接入评估](../../docs/campus-review.md)。
