# 远程 MCP 单月只读月报

更新于 2026-12-12。已实现独立的 OAuth 资源服务器，已用临时 HTTP 内省服务和合成账本复验。尚未在公网部署、接入真实授权服务器或完成 ChatGPT 账号联调。

## 能读什么

`node server.mjs` 仍只提供原本的应用服务。`node server.mjs --mcp` 仍使用本地 stdio 和原有令牌。只有单独运行 `node server.mjs --remote-mcp` 才会启动本页的服务，默认监听 `127.0.0.1:4174`。该进程以 SQLite 只读模式连接已有个人账本，不创建数据库，不挂载应用、管理、同步、文件、AI、公司账本或交易明细路由。

远程仅提供 `ledger_monthly_brief` 一个工具。唯一参数是 `period`，值限于授权的自然月，例如 `2026-12`。外部只能读到已同步快照的版本、月份、起止日期、币种、收入、原始支出、退款、净支出、收支净额和活动笔数、退款笔数。版本是整个账本的修订号，可用于在本地核对同一批数据。收支由账本的 `monthlyBrief` 和 `report` 计算，以人民币分整数字符串返回。净支出扣除退款，转账及期初不计收支。账本所有者可在本地按同一月份及快照版本核对交易。

## 授权链

1. 所有者把个人账本同步到自己控制的服务，在“月报授权”新建指定月份的授权，并在标签中注明接收方。每项授权有独立 ID，有效期七天。回到授权记录，在对应的有效项展开“远程 MCP 配置”。复制账本 ID 到 `workspaceId`、月报授权 ID 到 `grantId`，将该记录的授权月份填入 `period`。请勿复制创建时仅显示一次的令牌。所有者也可以通过应用本机接口 `POST /v1/workspaces/{workspaceId}/tokens` 提交 `{"role":"ledger:brief","label":"外部月报","period":"2026-12"}`。创建响应的 `id` 就是 `grantId`，也可用所有者身份查询 `GET /v1/workspaces/{workspaceId}/tokens`，按 `role`、`period`、`label`、`expiresAt` 和 `revokedAt` 核对记录。不要把响应的 `token`、所有者令牌或全账令牌放进远程配置、ChatGPT 或授权服务器。
2. 运维方在可信渠道核对接收人和所有者的授权，绑定授权服务器的用户主体 `sub`、接入方 OAuth 客户端标识 `client_id`、本地账本 ID、月份和授权 ID。每个授权 ID 只允许一个绑定。应用内暂未提供自助绑定界面。
3. 外部授权服务器负责用户登录、同意页、授权码和 PKCE S256、严格回调白名单、签发和撤销令牌。授权和换令牌时都需携带同一个资源地址。授权服务器应发布 OAuth 或 OIDC 发现元数据，按接入方配置预注册客户端、CIMD 或 DCR。接入前核对 [OpenAI 授权文档](https://developers.openai.com/plugins/build/auth) 中实际客户端及回调要求。用户同意时应看清接收方、账本、月份、汇总字段和失效时间。
4. 签发方须把本次同意的授权 ID 固定到该访问令牌的 `ledger_grant_id`，内省时返回。它是本项目扩展字段，须由可信授权服务器按同意记录生成。不要接受使用者自填、客户端自报或工具参数中的 ID，也不要让旧令牌随用户当前选择自动换月。授权服务器须只对该资源的访问令牌返回有效状态，并拒绝 ID 令牌及刷新令牌。
5. 每次请求均向固定 HTTPS 地址内省，不缓存。内省确认后，再查询本地授权 ID、账本和月份，检查签发时间、到期时间及撤销状态。读取月报时与快照读取共用一条 SQL，防止读到撤销之后的新快照。所有者在应用内撤销授权，或经本机接口 `DELETE /v1/workspaces/{workspaceId}/tokens/{grantId}` 撤销，下一次请求即被拒绝。外部撤销取决于签发方更新内省状态的时效。已交给接收方的数据无法通过撤销收回。

## 部署参数

只为远程子进程配置这些参数。密钥由机密管理服务或启动器注入，不要提交含密钥的配置。示例域名、标识和月份均是占位值。先启动应用完成同步和授权，再用同一个数据库文件启动远程进程。不要给两个进程设置同一个端口。

| 变量 | 取值或要求 |
| --- | --- |
| `LEDGER_DB` | 已同步且有月报授权表的个人 SQLite 文件，建议指定绝对路径 |
| `LEDGER_HOST` | 可省略。仅 `127.0.0.1` 或 `::1` |
| `LEDGER_PORT` | 默认 `4174`，与应用服务分开 |
| `LEDGER_MCP_URL` | `https://ledger-mcp.example.test/mcp`，同时是唯一 audience 和 resource |
| `LEDGER_MCP_ISSUER` | `https://issuer.example.test`，与返回的 `iss` 完全一致 |
| `LEDGER_MCP_INTROSPECTION_URL` | `https://issuer.example.test/oauth/introspect`，限定签发方同源 HTTPS |
| `LEDGER_MCP_CLIENT_ID` | 资源服务器用于内省的机密客户端 ID |
| `LEDGER_MCP_CLIENT_SECRET` | 上一项的机密客户端密钥，采用 `client_secret_basic` |
| `LEDGER_MCP_GRANTS` | 如下 JSON 数组，`clientId` 是调用方 OAuth 客户端 ID |

```json
[
  {
    "clientId": "example-consumer",
    "sub": "example-subject",
    "workspaceId": "example-workspace",
    "period": "2026-12",
    "grantId": "00000000-0000-4000-8000-000000000001"
  }
]
```

接入方的 `clientId` 须与内省返回的 `client_id` 相同。首轮联调建议预注册客户端或使用稳定的 CIMD 标识。动态注册若产生新的客户端 ID，应先核对并更新映射。更换客户端、续期或换月后更新 `LEDGER_MCP_GRANTS` 并重启远程进程。授权 ID 变化时，还需在签发方按新 ID 重新取得用户同意和访问令牌。仅撤销现有本地授权无需重启。

内省端点按 [RFC 7662](https://www.rfc-editor.org/rfc/rfc7662.html) 接收表单 POST 的 `token` 和 `token_type_hint=access_token`。本服务约定有效响应必须包含下列字段。示例时间为合成值，实际以当前 Unix 秒判断。

```json
{
  "active": true,
  "token_type": "Bearer",
  "iss": "https://issuer.example.test",
  "aud": "https://ledger-mcp.example.test/mcp",
  "exp": 1797091800,
  "scope": "ledger:brief",
  "sub": "example-subject",
  "client_id": "example-consumer",
  "ledger_grant_id": "00000000-0000-4000-8000-000000000001"
}
```

仅接受精确的单一 `ledger:brief` scope、单一受众字符串或只含该值的数组，以及整数秒的未来到期时间。可选的 `iat`、`nbf` 均须为不晚于当前时间的整数秒。`token_use` 若提供，必须为 `access`。暂不支持带 `cnf` 的发送者约束令牌。内省超过 5 秒、重定向、超过 64 KiB、返回错误或格式异常时停止读取，返回 503。不会退回本地令牌或上一次成功的鉴权结果。

## 网络与协议

使用独立 HTTPS 域名和受控反向代理，保持原始 Host、Origin、Authorization 和 MCP 请求头，关闭响应缓存及敏感日志，设置请求速率和连接数限制。代理只转发如下路径到回环端口，禁止转发应用的 4173 端口。服务核对配置的 Host，带 Origin 的请求必须与公开资源同源。公网需由代理完成 TLS 和域名验证。服务不依赖 `X-Forwarded-Host` 或用户传入的签发者地址。

| 请求 | 行为 |
| --- | --- |
| `GET /.well-known/oauth-protected-resource/mcp` | 公开资源元数据，也支持省略最后的 `/mcp` |
| `POST /mcp` | 每次一个 JSON-RPC 对象，最大 32 KiB，必须同时接受 `application/json` 和 `text/event-stream` |
| `GET /mcp` 和 `DELETE /mcp` | 405，无长连接、会话或恢复功能 |
| 其他路径和带查询参数的路径 | 404 |

无有效授权返回 HTTP 401，权限不足返回 403，附带 `WWW-Authenticate` 的资源元数据地址和范围。工具描述声明 `securitySchemes`，有效工具调用结构的鉴权失败响应还会携带 `_meta["mcp/www_authenticate"]`。实际 ChatGPT 连接与弹窗行为仍待联调。全部 MCP 请求包含工具发现都需要授权。

按 [MCP 授权规范](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) 和 [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) 采用无会话 JSON 响应。2026-07-28 请求带 `MCP-Protocol-Version`、`Mcp-Method`，工具调用还要带 `Mcp-Name`，并与请求体及 `params._meta` 中版本一致。支持 `server/discover`、`ping`、`tools/list`、`tools/call`。保留 2025-11-25、2025-06-18 和 2025-03-26 的 `initialize` 协商，不启用早期 HTTP+SSE 传输。

## 本地验收

```powershell
node --test test/platform.test.mjs test/remote-mcp.test.mjs
```

合成测试发出真实本机 HTTP 请求，启动两个 CLI 模式、临时 SQLite 文件和临时内省服务，仅在测试注入的传输层将 HTTPS 签发方地址替换为回环 HTTP。测试使用与授权界面相同的 REST 接口创建月报授权、查询记录并取出 ID，随后用该 ID 映射合成访问令牌。远程月报读取成功后，经 REST 撤销，再次访问返回 403。另覆盖大整数与退款、月报和本地汇总逐字段一致、授权主体及账本隔离、全账令牌不得转发、外部撤销、授权期满、畸形请求、响应超限及重定向拒绝。没有使用个人账单、真实密钥或外部模型。

正式联调仍需要独立 HTTPS 域名及证书、支持上述内省声明的授权服务器、接入方客户端注册及回调配置，以及所有者明确授权的测试账本。先用合成账本完成登录、同意、查询、撤销、重新授权和切换账号，再评估真实数据试用。
