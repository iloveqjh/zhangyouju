# 账有据开放接口与接入

## REST 与 Workspace 授权

财务路由需要请求头 `Authorization: Bearer <token>`。在本地连接中，Owner、Editor 和 Viewer 代表发放的工作区令牌。平台以每个连接的令牌校验账本归属、访问角色及撤销状态。生产用户身份和邀请流程在后续版本。

| 方法及路径 | 权限 | 请求与响应 |
| --- | --- | --- |
| `GET /healthz` | 公开 | 返回可用状态。 |
| `POST /v1/admin/workspaces` | 引导令牌 | 提交 `{name,id?}`，返回 `{workspaceId,token,snapshot}`。 |
| `GET /v1/workspaces/:id/sync` | Owner、Editor、Viewer | 返回 `{version,snapshot}`。 |
| `POST /v1/workspaces/:id/sync` | Owner、Editor | 提交 `{baseVersion,operations}`。每批 1–500 条操作，最大请求体 2 MB。 |
| `GET /v1/workspaces/:id/brief?period=YYYY-MM` | 成员、`ledger:read` 或仅限授权月的 `ledger:brief` | 返回自然月收支、退款、活动笔数和服务器版本。 |
| `GET /v1/workspaces/:id/summary` | 成员或外部只读 | 接受 `from`、`to`，返回版本、币种、收支、分类、逐日、事项与账户详情。 |
| `GET /v1/workspaces/:id/transactions` | 成员或外部只读 | 接受 `from`、`to`、`limit`、`offset`，`limit` 为 1–100。响应含 `items`、`nextOffset`、`total` 和 `version`。跨页版本不一致时从第一页重取。 |
| `POST /v1/workspaces/:id/tokens` | Owner | 提交 `{role,label}` 发放 Editor、Viewer 或 `ledger:read`。发放 `ledger:brief` 须另带 `period`。明文令牌只返回一次。 |
| `GET /v1/workspaces/:id/tokens` | Owner | 列出授权记录，含角色、标签及撤销信息。 |
| `DELETE /v1/workspaces/:id/tokens/:tokenId` | Owner | 撤销指定非 Owner 授权。 |

外部 `ledger:read` 可读取整个授权账本的汇总及分页明细，包括备注和来源。请按用途发放单独令牌。撤销影响后续服务请求，离线设备已下载的数据由设备管理员管理。Viewer 无同步写入权限。浏览器上离线编辑会形成待同步操作，请向 Owner 申请 Editor 令牌才能上传。

**优先给外部工具发放单月汇总权限。** 以 Owner 连接到服务器后，打开「设置 → 服务器同步 → 月报授权」。输入月份和用途，创建令牌，关闭前保存到受控的客户端配置。有效期从签发时刻起算 7 天。授权记录中可以提前撤销。它不能获取账户、分类、原始交易、商户、备注、其他月份或同步快照。月中同步的未来日期流水若在授权月份内，也计入整月汇总。

以下命令采用 [启动说明](../README.md) 中的 `$ledgerProvision`，演示如何授权一个月。

```powershell
$ledgerBase = "http://127.0.0.1:4173/v1/workspaces/$($ledgerProvision.workspaceId)"
$ledgerOwnerHeader = @{Authorization="Bearer $($ledgerProvision.token)"}
$ledgerGrant = Invoke-RestMethod -Method Post -Uri "$ledgerBase/tokens" `
  -Headers $ledgerOwnerHeader -ContentType 'application/json' `
  -Body '{"role":"ledger:brief","label":"local-mcp","period":"2026-11"}'
$ledgerReader = @{Authorization="Bearer $($ledgerGrant.token)"}
Invoke-RestMethod -Uri "$ledgerBase/brief?period=2026-11" -Headers $ledgerReader
```

将 `$ledgerGrant.id` 用于撤销。连接方按最小权限保管密钥。服务端 SQLite 与浏览器数据都应受对应设备访问控制。

## MCP 与 ChatGPT

本地客户端配置工作目录为仓库根目录，命令 `node server.mjs --mcp`。设置 `LEDGER_DB` 指向已存在的服务器 SQLite 文件，`LEDGER_WORKSPACE_ID` 和 `LEDGER_READ_TOKEN` 分别指向账本 ID 和专用只读令牌。优先为数据库使用绝对路径。

该进程以只读方式打开 SQLite，支持 MCP stdio。单月令牌只列出 `ledger_monthly_brief`，参数为 `{"period":"2026-11"}`。全账令牌还列出 `ledger_summary` 与 `ledger_transactions`。服务启动及每次读账时校验授权。个人工具与 REST 复用账本版本和计算逻辑。协议 2025-06-18 及 2025-11-25 同时提供结构化结果和 JSON 文本，2025-03-26 仅返回 JSON 文本。 [MCP 工具结果规范](https://modelcontextprotocol.io/specification/2025-11-25/server/tools#structured-content) · [MCP 传输](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)

月报的金额字段为人民币分的整数字符串。`incomeMinor` 为收入，`grossExpenseMinor` 为退款前支出，`refundMinor` 为净退款，`expenseMinor` 为净支出，`netMinor` 为净收支。活动笔数 `activityCount` 与退款笔数 `refundEntryCount` 均按记录计数，包括相应冲正，不计算期初和转账。客户端核对时按同月和同版本查看统计页，避免把本地未同步的流水混入。

远程连接已有单独的 `node server.mjs --remote-mcp` 入口，只提供单月只读月报。参见[传输、授权、撤销与部署要求](remote-mcp.md)。本机已验证临时 HTTP 授权服务和 SQLite 读库流程。尚未连接真实 OAuth 服务或 ChatGPT 客户端。上线前须比对同一账本版本的 App、REST 与 ChatGPT 数值，并提示本机未同步部分。

## 公司加密备份与本地 MCP

公司备份库按租户、公司和版本保存验证后可重放的备份。账本内容采用 AES-256-GCM 加密，SQLite 仍可看到用于索引的租户标识、公司标识、版本和保存时间。写入时核对预期版本，已有版本可恢复为独立的浏览器账本。备份密钥由运营者独立保管。

第一次创建公司备份库时生成并保存一个密钥。后续启用 HTTP、备份、恢复或 MCP 都配置同一原密钥。

```powershell
$env:LEDGER_COMPANY_BACKUP_KEY = node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64url'))"
```

从浏览器公司设置导出 JSON。将下面的公司 ID 换成导出文件的 `snapshot.id`。

```powershell
npm run company:backup -- save --db data/company-vault.sqlite --tenant corporate-pilot --company COMPANY_ID --expected-version 0 --input data/export.json
npm run company:backup -- list --db data/company-vault.sqlite --tenant corporate-pilot --company COMPANY_ID
npm run company:backup -- restore --db data/company-vault.sqlite --tenant corporate-pilot --company COMPANY_ID --version 1 -o data/restored.json
```

恢复命令会保护已存在的输出文件。在「公司设置 → 备份和恢复」选择恢复后的 JSON 创建副本。可使用 `--stdin` 保存，使用显式的 `--stdout` 输出恢复内容。

在受控本机启用浏览器服务时设置 `LEDGER_COMPANY_BACKUP_HTTP=1`、`LEDGER_COMPANY_BACKUP_DB`、`LEDGER_COMPANY_BACKUP_KEY` 和 `LEDGER_COMPANY_BACKUP_ACCESS`。授权配置是 JSON 列表，包含 `tenantId`、`companyId`、`role` 和 `tokenHash`。令牌需由至少 32 随机字节生成并编码为 base64url，配置保存令牌 UTF-8 文本的 SHA-256 小写十六进制摘要。`reader` 可以查看版本及恢复，`writer` 也能保存新版本。启用后从「公司设置 → 本机加密备份服务」输入公司 ID 和专用令牌。要求本机同源 HTTP，令牌仅在页面内存保留。

| 同源请求 | 参数 | 权限 |
| --- | --- | --- |
| `POST /v1/company-backups/:id/list` | `{limit?}` | reader 或 writer |
| `POST /v1/company-backups/:id/save` | `{expectedVersion,backup}` | writer |
| `POST /v1/company-backups/:id/restore` | `{version?}` | reader 或 writer |

配置本地公司 MCP 客户端时使用命令 `node scripts/company-mcp.mjs`，工作目录为仓库。提供 `LEDGER_COMPANY_BACKUP_DB`、`LEDGER_COMPANY_TENANT_ID`、`LEDGER_COMPANY_WORKSPACE_ID`、`LEDGER_COMPANY_BACKUP_KEY`，可选 `LEDGER_COMPANY_BACKUP_VERSION`。进程启动时固定一份已验证备份。工具 `ledger_company_reports` 只接受 `{period:"YYYY-MM"}`，返回资产负债、月度及年累计损益、关账状态和备份版本汇总。恢复接口本身返回完整备份。公司实时协作、远程 ChatGPT OAuth 和托管部署仍待接入。

同一个公司进程还提供 `ledger_company_review`，参数仅含 `period`。它返回 `sourceBackupVersion`、`ledgerRevision`、合成演示标记、月结阻塞、凭证状态计数、银行对账汇总、本月损益及建议跳转。它不返回原始流水、凭证附件、账户名或用户输入的业务摘要。公司进程需要专用备份密钥，不能用个人月报令牌启动。

## AI Provider

个人助手在浏览器内识别常见问法。需要多种问法时，可在本机服务进程配置 `LEDGER_ASSISTANT_ENABLED=1`，另配置至少一对模型名称与 API 密钥，重启服务。从 `http://127.0.0.1:4173/#assistant` 输入问题，点「用 AI 理解问题」。能在本机识别的直接本地查询。其余先在本机查看可选服务商，再预览问题并同意发送一次。请勿在问题中填写敏感信息，接口只能防止部分明显的误传。模型可能识别错类型或月份，请核对结果标题、日期及明细。

| 仅限本机同源 HTTP 的 POST | 输入与响应 |
| --- | --- |
| `/v1/assistant/providers` | 空请求。只列出已配置模型名和密钥的服务商。配置存在无法证明密钥有效。 |
| `/v1/assistant/route` | 仅接受 `{"provider":"openai","question":"卖家退回了多少款？","consent":true}` 这样的 JSON 对象，最大 2,048 字节。响应只含 `intent` 和 `period`。 |

支持 `overview`、`spending`、`income`、`refunds`、`review`、`largest`、`accounts`、`compare`、`audit`、`watch`、`memory`、`trend`、`focusCompare`、`focusPrevious` 和 `unknown`。期间为 `current` 或 `previous`。模型只从清单选择任务。追问由设备解析本地上下文，复盘由本地编排多项查询。服务拒绝额外输入字段和异常返回，25 秒超时。手机离线包可用本地助手。公司侧独立配置 `LEDGER_COMPANY_AI_ENABLED`，按次发送临时编码与脱敏信号。 [功能边界](assistant.md) · [OpenAI 结构化输出](https://developers.openai.com/api/docs/guides/structured-outputs) · [Anthropic 请求头](https://platform.claude.com/docs/en/api/overview#authentication)

本地分类和报表无需外部密钥。CLI 输入一个 UTF-8 JSON 对象 `{merchantLabel,direction,categories:[{id,name}]}`，输出分类候选或空建议。例如以下合成输入。

```powershell
'{"merchantLabel":"Example Coffee","direction":"expense","categories":[{"id":"coffee","name":"Coffee"}]}' | npm run suggest -- --provider local
```

可选 `openai` 或 `anthropic` Provider，显式传递 `--consent`。分别配置 `OPENAI_API_KEY` 与 `OPENAI_MODEL`，或者 `ANTHROPIC_API_KEY` 与 `ANTHROPIC_MODEL`。Anthropic 组织密钥可另外配置 `ANTHROPIC_WORKSPACE_ID`。输入前使用经授权的简化商户别名和分类名，适配器再清理数字和货币标记，用临时分类 ID 发送。测试核对请求未带结构化账务金额、日期、账户、原始账单或历史订单 ID。建议回包经候选白名单验证，外部 Provider 无记账权限。 [OpenAI Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create) · [Anthropic Structured Outputs](https://platform.claude.com/docs/en/build-with-claude/structured-outputs)

两个 Provider 的传输和输出测试使用合成响应。首次接入由部署者配置有效密钥和模型，验证真实供应商返回、权限、超时和费用。浏览器不保存模型密钥。票据图片使用[本机独立识别路径](receipts.md)，不发送给模型服务商。

## 江粤校园接入预留

校园流水适配应位于导入边界，输入为学校正式授权的数据导出或 API 响应，输出为含稳定来源 ID、金额最小单位、交易时间、侧向和状态的标准行。操作路径沿用本地导入预览及确认。需要学校指定商户标识、退款关联、分页、撤销及测试环境契约。现有私人校园仓库保持独立。

使用校园账号映射 Ledger Workspace 需用户明确绑定。面向校园侧的外发接口应使用独立的限定汇总权限，例如指定账本的校园数据、日期和分类范围。现有整个 Workspace 的 `ledger:read` 角色不用于该场景。接入前需提供真实身份契约、接口文档、沙盒和经过授权的脱敏样本。
