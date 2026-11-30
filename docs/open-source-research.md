# Ledger 开源项目调研与选型

核验日期为 2026-11-16。许可证引用固定到核验时的仓库提交，产品功能引用项目公开文档。运行实验使用 npm 发布包和合成账目。

## Actual Budget 二次开发结论

Actual Budget 的 MIT 许可证允许修改、分发和商业使用，分发代码或实质部分时须保留原版权与许可声明。官方主仓库中的 API 和同步服务包均声明 MIT。旧 `actual-server` 仓库已归档，后续评估从主仓库对应版本的 `packages/sync-server` 开始。任何代码复用仍需逐项核验所选版本的依赖、资源、品牌和许可声明。 [主仓库许可证](https://github.com/actualbudget/actual/blob/fa593d0d21cd518069c5bc11872a873fcc279c93/LICENSE.txt) · [API 包](https://github.com/actualbudget/actual/blob/fa593d0d21cd518069c5bc11872a873fcc279c93/packages/api/package.json) · [同步服务包](https://github.com/actualbudget/actual/blob/fa593d0d21cd518069c5bc11872a873fcc279c93/packages/sync-server/package.json) · [归档仓库](https://github.com/actualbudget/actual-server)

Ledger 采用自有账本和存储边界。Actual 支持的本地预算、拆分、匹配与备份适合参考，也适合后续通过独立适配器兼容。直接基于 Actual 交付 Ledger 会同时涉及交易模型、分类层级、租户授权和外部查询四处核心边界的改造，维护升级时也须处理这些差异。当前仓库未引入 Actual 源码或运行依赖。 [Actual 架构](https://actualbudget.org/docs/contributing/project-details/architecture/) · [Actual API 数据模型](https://actualbudget.org/docs/api/reference/)

| 核验项 | Actual 的能力 | Ledger 的设计影响 |
| --- | --- | --- |
| 本地存储与同步 | 引擎在本地访问 SQLite。Browser API 在 Worker 中运行，仍标为实验功能。同一预算的 Browser API 同时只能在一个标签页打开。可选服务器负责设备间同步，支持为预算开启端到端加密。 [架构](https://actualbudget.org/docs/contributing/project-details/architecture/) · [Browser API](https://actualbudget.org/docs/api/) · [同步](https://actualbudget.org/docs/getting-started/sync/) | 将离线可用性、同步协议和备份恢复分别验收。移动端安装与后台同步需独立在真机验证。 |
| 账本与金额 | 交易关联单账户，转账关联两侧交易，拆分是父子交易。公开接口金额使用整数，比例固定为 100。 [API](https://actualbudget.org/docs/api/reference/) · [拆分](https://actualbudget.org/docs/transactions/split-transactions/) | 适配器转换到交易加平衡分录，校验分录金额与账户币种。币种小数位及类型由 Ledger 自己定义。 |
| 分类与标签 | 公开模型为分类组加其中的分类，另有标签。 [API](https://actualbudget.org/docs/api/reference/) · [交易标签](https://actualbudget.org/docs/transactions/tags/) | 导入保留组和分类映射。Ledger 的更深层级、事项、分类归档和历史统计由自有模型表达。 |
| 多用户与授权 | 支持以 OIDC 接入用户，设有 Basic/Admin 角色和预算文件级访问管理。官方 API 是本地引擎客户端，支持预算范围的 API 密钥。 [多用户管理](https://actualbudget.org/docs/config/multi-user/) · [API 授权](https://actualbudget.org/docs/api/) | Ledger 服务端需要独立实施 Workspace 成员校验、只读授权、撤销和审计。授权契约应针对 REST 与 MCP 查询设计。 |
| 中国账单 | 官方银行同步文档列出 Akahu、Enable Banking、GoCardless、SimpleFIN、Pluggy.ai。 [银行同步](https://actualbudget.org/docs/advanced/bank-sync/) · [文件导入](https://actualbudget.org/docs/transactions/importing/) | 微信与支付宝走用户提交个人导出文件的流程，独立实现格式识别、预览和入账确认。 |

## 本地运行验证

Windows、Node.js `v26.13.0`、`@actual-app/api@26.11.0`。在临时目录安装发布包并使用本地数据目录，未配置服务器 URL、账号和密码。下列金额单位为合成账本的分。

| 项目 | 运行证据 |
| --- | --- |
| 新建预算和读取账户、分类 | 建立合成预算、钱包账户、分类组及两个子分类。重新载入预算后查到账户和交易。 |
| 拆分与余额 | 交易 `-1234`，两个子项 `-1001` 和 `-233`。写入并重载后分别断言父交易、每个拆分和当时账户余额，余额为 `-1234`。 |
| 同源编号去重 | 对同一账户重复导入合成编号 `SYNTHETIC-001`，两次新增数为 `[1, 0]`，明细仅保留一条。 |
| 导出和恢复 | 导出 ZIP 为 `13,190` 字节，重新导入后以原交易 ID 读回 `-1234`。字节数依每次运行自动生成的数据而变化。 |
| 退出与边界 | 脚本以退出码 `0` 结束。无服务器配置时 `runImport` 结束阶段产生 `cloudStorage.upload ... unauthorized` 日志，本地结果通过。该实验也观察到 `addTransactions` 返回 `"ok"`，与文档所列的 ID 数组有差异，持久化校验以重新查询为准。此实验未覆盖浏览器端、云同步、端到端加密或多用户协同。 |

复验路径为在临时目录安装固定版本并调用 `api.init({ dataDir })`。`dataDir` 须提前创建。用 `runImport` 建账、`createAccount` 和 `createCategoryGroup` 建立账户和组，再用 `createCategory`、`addTransactions` 写入拆分。以 `loadBudget` 和 `getTransactions` 读回，以 `importTransactions` 重放同一合成 `imported_id`，最后用 `exportBudget` 和 `importBudget` 校验往返。 [发布包 26.11.0](https://www.npmjs.com/package/@actual-app/api/v/26.11.0) · [函数契约](https://actualbudget.org/docs/api/reference/)

## 同类项目借鉴记录

| 项目 | 固定版本许可证 | 适合借鉴的产品行为与约束 |
| --- | --- | --- |
| ezBookkeeping | [MIT](https://github.com/mayswind/ezbookkeeping/blob/0af821f89c8520adcaac034dcdacecc53951ca05/LICENSE) | 官方覆盖微信账单、支付宝 App 与网页账单，字段支持不同。参考其按来源单独适配的方式，分别验证账户、来源单号与交易对方字段。 [导入与导出](https://ezbookkeeping.mayswind.net/export_and_import/) |
| BeeCount（蜜蜂记账） | [自定义源码许可](https://github.com/TNT-Likely/BeeCount/blob/0a17d185719ca7017c64d0339794e46f76920c32/LICENSE_EN)，约定商业使用另行付费授权 | 参考中文二级分类、移动端截图与语音记账、用户可选同步位置的交互。作为产品观察对象，本项目不采用其代码或素材。 [产品说明](https://github.com/TNT-Likely/BeeCount/blob/0a17d185719ca7017c64d0339794e46f76920c32/README_EN.md) · [商业许可](https://github.com/TNT-Likely/BeeCount/blob/0a17d185719ca7017c64d0339794e46f76920c32/COMMERCIAL_LICENSE.md) |
| Cashew | [GPL-3.0](https://github.com/jameskokoska/Cashew/blob/9cfbe50c16d95429891d44faf5f2c77a3abdb93b/LICENSE) | 参考灵活日期范围预算、交易加入特定预算以及图表呈现。以公开仓库所示行为为范围。 [项目说明](https://github.com/jameskokoska/Cashew/blob/9cfbe50c16d95429891d44faf5f2c77a3abdb93b/README.md) |
| Flow（flow-mn/flow） | [GPL-3.0](https://github.com/flow-mn/flow/blob/e4c33463645c0dd87219eac62267c4b34cccff32/LICENSE) | 参考手机端快捷记账、带账户上下文的 URL 入口和 Apple Shortcuts 交互。Ledger 的未来入口应先进入草稿或确认页。 [项目说明](https://github.com/flow-mn/flow/tree/e4c33463645c0dd87219eac62267c4b34cccff32) |
| Sure（we-promise/sure） | [AGPL-3.0](https://github.com/we-promise/sure/blob/40f69e06e87da690f4750ac1d94d0c5fd2ca9beb/LICENSE) | 参考自托管部署及浏览器、手机、API、代理等客户端围绕同一财务数据产品提供不同入口的结构。 [项目说明](https://github.com/we-promise/sure/tree/40f69e06e87da690f4750ac1d94d0c5fd2ca9beb) |
| Firefly III | [AGPL-3.0](https://github.com/firefly-iii/firefly-iii/blob/e1a90bf8ee7499524039b331179e40431b3c84af/LICENSE) | 参考复式记账、规则、标签、报表和 REST API。Ledger 让明细查询与图表复用同一过滤和计算口径。 [项目说明](https://github.com/firefly-iii/firefly-iii/tree/e1a90bf8ee7499524039b331179e40431b3c84af) |

本阶段使用以上项目作为公开产品与架构参考。若以后引入上游代码或包，变更应记录来源、固定版本、许可证与通知，并核对项目所选分发方式。GPL 和 AGPL 的相应源代码义务需要按实际衍生关系评估，AGPL 第 13 节还规定修改版经网络提供交互时的源代码获取要求。 [GPL-3.0](https://www.gnu.org/licenses/gpl-3.0.html) · [AGPL-3.0](https://www.gnu.org/licenses/agpl-3.0.html)

## Actual 兼容适配器的验收条件

1. 支持明确标注的 Actual 导出版本。只读打开副本并保存来源信息，预览后由用户确认写到选定的 Workspace。
2. 测试正负金额、拆分总额、双侧转账、同源编号重放、已关闭账户和跨币种精度。无法映射的字段给出逐行说明。
3. 对输入和结果比较余额、分类汇总和来源交易数量。输出差异报告并保留指向每笔源交易的记录。
4. 端到端加密的预算文件、服务器远程访问、兼容范围之外的导出版本分别有可复验的授权与失败路径。
