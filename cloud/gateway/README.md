# @cycle/gateway

Cycle 云端控制面网关（CYC-578 / CYC-585）：以机密客户端代理 Authentik OIDC 登录（标准 OIDC Broker）、内部用户系统（`bun:sqlite`）、按环境隔离的 `gateway_token`、直连 Bifrost 的团队模型代理（`/v1/models`、`/v1/responses`、`/v1/chat/completions`），以及按工具鉴权的 Streamable HTTP MCP（`POST <base>/mcp`）。

启动：`CYCLE_GATEWAY_...=... bun run --cwd cloud/gateway start`。

## 环境变量

| 变量                                          | 默认                                      | 说明                                                                                                                                                                                        |
| --------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CYCLE_GATEWAY_BASE_URL`                      | `https://cycle.ops.shrimpdot.ai/gateway`  | 对外基地址，也是 OIDC `issuer`；路径部分即前缀（`/gateway`）。仅 `https:` 或 loopback `http:`                                                                                               |
| `CYCLE_GATEWAY_HOST`                          | `127.0.0.1`                               | 监听地址                                                                                                                                                                                    |
| `CYCLE_GATEWAY_PORT`                          | `8787`                                    | 监听端口                                                                                                                                                                                    |
| `CYCLE_GATEWAY_DATA_DIR`                      | `~/.cycle-gateway`                        | SQLite（`gateway.db`）与签名密钥（`signing-key.json`，0600）目录，自动创建 0700                                                                                                             |
| `CYCLE_GATEWAY_CLIENT_ID`                     | `cycle-desktop`                           | 给桌面端使用的公开 OIDC client_id                                                                                                                                                           |
| `CYCLE_GATEWAY_EXTRA_CLIENTS`                 | 空                                        | 逗号分隔的固定 MCP client_id，目前支持 `codex-mcp`、`claude-code-mcp`。这些客户端只接受 loopback HTTP 回调，路径最长 64 个字符且不得含 query 或 fragment                                    |
| `CYCLE_GATEWAY_UPSTREAM_ISSUER`               | 必填                                      | Authentik 应用的 issuer，如 `https://auth.example.com/application/o/cycle-gateway/`                                                                                                         |
| `CYCLE_GATEWAY_UPSTREAM_CLIENT_ID`            | 必填                                      | Authentik 机密客户端 ID                                                                                                                                                                     |
| `CYCLE_GATEWAY_UPSTREAM_CLIENT_SECRET`        | 必填                                      | Authentik 机密客户端密钥                                                                                                                                                                    |
| `CYCLE_GATEWAY_ADMIN_EMAILS`                  | 空                                        | 逗号分隔的管理员邮箱（不区分大小写），登录时幂等授予 `admin`                                                                                                                                |
| `CYCLE_GATEWAY_BIFROST_URL`                   | 空（不启用模型代理）                      | 上游 Bifrost 基地址，如 `https://bifrost.ops.shrimpdot.ai`；仅 `https:` 或 loopback `http:`，不得含 userinfo/query/fragment。未设置时服务正常启动，模型端点返回 `503 models_not_configured` |
| `CYCLE_GATEWAY_BIFROST_API_KEY`               | 空                                        | 网关直连 Bifrost 的 API Key（通过 `Authorization: Bearer` 发送，绝不进入日志或响应）；未设置时不带上游认证头                                                                                |
| `CYCLE_GATEWAY_BIFROST_MODELS_TTL_MS`         | `60000`                                   | `/v1/models` 内存缓存 TTL（毫秒，整数 `0`–`3600000`）；设为 `0` 时禁用缓存                                                                                                                  |
| `CYCLE_GATEWAY_BIFROST_TIMEOUT_MS`            | `15000`                                   | `/v1/models` 上游请求超时时间（毫秒，整数 `1000`–`120000`）                                                                                                                                 |
| `CYCLE_GATEWAY_DOCS_S3_BUCKET`                | 空（不启用文档服务）                      | 项目文档对象存储桶名；未设置时不注册文档路由（返回 `404`），若同时设置了其他 `CYCLE_GATEWAY_DOCS_*` 变量会打印警告并忽略                                                                    |
| `CYCLE_GATEWAY_DOCS_S3_ENDPOINT`              | 空                                        | S3 兼容对象存储端点（如 RustFS / MinIO）；仅 `https:` 或 loopback `http:`，不得含 userinfo/query/fragment                                                                                   |
| `CYCLE_GATEWAY_DOCS_S3_REGION`                | `us-east-1`                               | S3 区域                                                                                                                                                                                     |
| `CYCLE_GATEWAY_DOCS_S3_ACCESS_KEY_ID_ENV`     | `CYCLE_GATEWAY_DOCS_S3_ACCESS_KEY_ID`     | 读取 S3 Access Key ID 所用的环境变量名                                                                                                                                                      |
| `CYCLE_GATEWAY_DOCS_S3_SECRET_ACCESS_KEY_ENV` | `CYCLE_GATEWAY_DOCS_S3_SECRET_ACCESS_KEY` | 读取 S3 Secret Access Key 所用的环境变量名                                                                                                                                                  |
| `CYCLE_GATEWAY_DOCS_S3_SESSION_TOKEN_ENV`     | `CYCLE_GATEWAY_DOCS_S3_SESSION_TOKEN`     | 可选，读取 S3 临时 Session Token 所用的环境变量名                                                                                                                                           |
| `CYCLE_GATEWAY_DOCS_MAX_BYTES`                | `5242880`（5 MiB）                        | 单个文档版本的内容字节上限（整数 `1`–`104857600`）                                                                                                                                          |

`GET <base>/health` 返回 `200 {"ok":true}`，无需鉴权。服务为单实例（SQLite WAL）；重启会清空进行中的登录事务，重新登录一次即可。

## 团队模型代理（直连 Bifrost）

配置 `CYCLE_GATEWAY_BIFROST_URL`（以及可选的 `CYCLE_GATEWAY_BIFROST_API_KEY`）后，网关对外暴露三个 OpenAI 兼容端点，统一使用 `cyc_gw_` 环境凭证或 OIDC 签发的 `access_token`（`Authorization: Bearer ...`）鉴权：

- `GET <base>/v1/models`（支持 `?refresh=1` / `?refresh=true` 绕过缓存刷新）：拉取并缓存 Bifrost 模型目录（带单飞合并），过滤 `typesafe/*` 非对话模型并输出含 `cycle` 元数据的标准化清单；上游目录 `404` 映射为 `502 gateway_error`（区分于推理接口的 `404 model_not_found`）。
- `POST <base>/v1/responses` 与 `POST <base>/v1/chat/completions`：校验 20 MB 请求体上限，自动完成兼容修补（剥离 `service_tier` 与 Responses 的 `prompt_cache_*`、补齐 `output_text.logprobs: []`），强制注入空 `x-bf-mcp-include-*` 头与 `x-cycle-user-id`（不透传客户端 `Authorization` / `Cookie` / `x-bf-*`），零缓冲透传 SSE 流并传播取消信号；上游所有 `401` / `403` 统一隔离映射为 `502 upstream_auth_error`（不向客户端透传，保持模型端点 `403` 仅表示 `account_disabled`），所有错误响应自动脱敏上游密钥。

## 项目文档服务（S3 兼容对象存储）

设置 `CYCLE_GATEWAY_DOCS_S3_BUCKET` 后，网关启用按项目隔离的文档接口（`/v1/projects/:projectKey/documents` 与 `/versions`），元数据存于 SQLite、内容以不可变对象写入 S3 兼容桶。

- 凭据仅在网关进程内从环境变量读取（默认 `CYCLE_GATEWAY_DOCS_S3_ACCESS_KEY_ID` 与 `CYCLE_GATEWAY_DOCS_S3_SECRET_ACCESS_KEY`，可选 `CYCLE_GATEWAY_DOCS_S3_SESSION_TOKEN`，也可通过对应的 `*_ENV` 变量改指其他变量名），绝不进入响应或日志。
- 若设置了 `CYCLE_GATEWAY_DOCS_S3_BUCKET` 但缺少任一必填 S3 凭据环境变量，网关会在启动时直接失败并提示缺失的变量名。
- 仅管理员与对应项目成员可访问文档；执行机令牌（`loop:*`）一律返回 `403`。

## Authentik 机密客户端

1. 在 Authentik 新建 OAuth2/OpenID Provider 与 Application，名称 `cycle-gateway`。
2. Client type 选 **Confidential**；Redirect URI（strict）填 `https://cycle.ops.shrimpdot.ai/gateway/oauth/callback`。
3. Scopes 至少包含 `openid`、`email`、`profile`；签名密钥任选（RS256 即可）。
4. 把 Client ID / Client Secret 填入 `CYCLE_GATEWAY_UPSTREAM_CLIENT_ID` / `_SECRET`，`CYCLE_GATEWAY_UPSTREAM_ISSUER` 填该应用的 issuer URL。

## 生产部署与 Caddy（`infra-sgp`，仅 NetBird 内网可达）

容器镜像构建、Compose 编排、CI/CD 与回滚脚本见 [`deploy/gateway/RUNBOOK.md`](../../deploy/gateway/RUNBOOK.md)。`infra-sgp` 宿主机回环端口为 **`127.0.0.1:18170`**（`8787` 已被 `clawdotx-cloud` 占用），完整 Caddy 配置见 [`deploy/gateway/cycle.caddy.example`](../../deploy/gateway/cycle.caddy.example)。

## Cycle 成员 MCP OAuth

设置 `CYCLE_GATEWAY_MCP_ENABLED=1` 后，用 `CYCLE_GATEWAY_MCP_CLIENTS_JSON` 注册公开 OAuth 客户端，配置包括 `clientId`、`name` 和 `redirectUris`。默认保留逐用户、逐项目授权。只有受信任的客户端才应配置 `"projectAccess": "member"`，这表示管理员预先批准该客户端按登录用户的实时项目权限访问，不再向用户显示单独的 Cycle 项目授权页。

公开客户端的 `clientId` 不能证明应用身份。为成员模式优先使用由受信任应用控制的固定 HTTPS 回调地址；允许本机回调时，同机其他软件也可能自行发起 OAuth 并监听匹配的回调路径。

成员模式必须请求 `cycle:read`，需要使用写入工具时还须请求 `cycle:write`，且实际操作不能超出用户的当前权限。请求不包含项目名单；授权适用于用户当前所属及以后加入的项目，退出项目后即不能继续访问该项目。已有逐项目授权不会自动升级。用户可撤销授权；移除客户端的成员模式配置也会使该模式下的令牌无法通过在线校验或续期。

## 在 Cycle Connectors 添加管理员 MCP

1. 以管理员邮箱登录一次（桌面端登录，或浏览器走 `/oauth/authorize`），再用 `POST /v1/tokens`（Bearer 为登录得到的 `access_token`，body `{"label":"admin-mcp"}`）铸造一个 `cyc_gw_...` 令牌，明文只返回一次。
2. 在 Cycle Connectors 里添加 Streamable HTTP MCP：
   - URL：`https://cycle.ops.shrimpdot.ai/gateway/mcp`
   - Header：`Authorization: Bearer cyc_gw_...`
3. 在对话中让 agent 调用 `list_users`、`list_audit_logs` 验证。

管理 MCP（`/mcp`）接受已登录成员与管理员的普通网关令牌或访问令牌（带 `loop:*` 作用域的执行机令牌只能用于 `/loop/executor`，在这里一律返回 403）。桌面端写在机器上 `<dataDir>/gateway.json` 里的网关令牌，只要属于管理员，就能调 `mint_executor_token`、`create_project` 等全部工具，不必另外在 Connectors 里配。这个令牌属于账号，按 AGENTS.md 红线不能交给 agent，只能由人在自己的终端里用。

管理员身份只在完整走一次单点登录时按 `CYCLE_GATEWAY_ADMIN_EMAILS` 授予，刷新令牌续期不会重新判断：把邮箱加进名单后，要退出桌面端再登录一次。用网关令牌调 `GET <base>/v1/me` 看 `role` 确认。

权限按工具控制：

- 仅管理员可用：`list_users`、`set_user_status`（停用会级联吊销该用户全部会话与令牌）、`set_user_role`、`list_tokens`、`revoke_token`、`revoke_user_tokens`、`list_audit_logs`、`mint_executor_token`、`list_executors`、`list_projects`、`add_project_member`、`remove_project_member`。最后一个活跃管理员不能被停用或降级。非管理员调用这些工具返回 403。
- 非管理员成员可用：`create_project`（会用请求里的 `planKey` 调 itsaplan `get_project` 校验调用者是该项目的 `owner`）、`update_project` 与 `delete_project`（仅限操作自己创建的 Project），每次操作均写入审计日志且不记录或回显凭证。
