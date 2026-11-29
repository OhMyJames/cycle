# @cycle/gateway

Cycle 云端控制面网关（CYC-578）：以机密客户端代理 Authentik OIDC 登录（标准 OIDC Broker）、内部用户系统（`bun:sqlite`）、按环境隔离的 `gateway_token`，以及仅管理员可用的 Streamable HTTP MCP（`POST <base>/mcp`）。

启动：`CYCLE_GATEWAY_...=... bun run --cwd cloud/gateway start`。

## 环境变量

| 变量                                   | 默认                                     | 说明                                                                                          |
| -------------------------------------- | ---------------------------------------- | --------------------------------------------------------------------------------------------- |
| `CYCLE_GATEWAY_BASE_URL`               | `https://cycle.ops.shrimpdot.ai/gateway` | 对外基地址，也是 OIDC `issuer`；路径部分即前缀（`/gateway`）。仅 `https:` 或 loopback `http:` |
| `CYCLE_GATEWAY_HOST`                   | `127.0.0.1`                              | 监听地址                                                                                      |
| `CYCLE_GATEWAY_PORT`                   | `8787`                                   | 监听端口                                                                                      |
| `CYCLE_GATEWAY_DATA_DIR`               | `~/.cycle-gateway`                       | SQLite（`gateway.db`）与签名密钥（`signing-key.json`，0600）目录，自动创建 0700               |
| `CYCLE_GATEWAY_CLIENT_ID`              | `cycle-desktop`                          | 给桌面端使用的公开 OIDC client_id                                                             |
| `CYCLE_GATEWAY_UPSTREAM_ISSUER`        | 必填                                     | Authentik 应用的 issuer，如 `https://auth.example.com/application/o/cycle-gateway/`           |
| `CYCLE_GATEWAY_UPSTREAM_CLIENT_ID`     | 必填                                     | Authentik 机密客户端 ID                                                                       |
| `CYCLE_GATEWAY_UPSTREAM_CLIENT_SECRET` | 必填                                     | Authentik 机密客户端密钥                                                                      |
| `CYCLE_GATEWAY_ADMIN_EMAILS`           | 空                                       | 逗号分隔的管理员邮箱（不区分大小写），登录时幂等授予 `admin`                                  |

`GET <base>/health` 返回 `200 {"ok":true}`，无需鉴权。服务为单实例（SQLite WAL）；重启会清空进行中的登录事务，重新登录一次即可。

## Authentik 机密客户端

1. 在 Authentik 新建 OAuth2/OpenID Provider 与 Application，名称 `cycle-gateway`。
2. Client type 选 **Confidential**；Redirect URI（strict）填 `https://cycle.ops.shrimpdot.ai/gateway/oauth/callback`。
3. Scopes 至少包含 `openid`、`email`、`profile`；签名密钥任选（RS256 即可）。
4. 把 Client ID / Client Secret 填入 `CYCLE_GATEWAY_UPSTREAM_CLIENT_ID` / `_SECRET`，`CYCLE_GATEWAY_UPSTREAM_ISSUER` 填该应用的 issuer URL。

## 生产部署与 Caddy（`infra-sgp`，仅 NetBird 内网可达）

容器镜像构建、Compose 编排、CI/CD 与回滚脚本见 [`deploy/gateway/RUNBOOK.md`](../../deploy/gateway/RUNBOOK.md)。`infra-sgp` 宿主机回环端口为 **`127.0.0.1:18170`**（`8787` 已被 `clawdotx-cloud` 占用），完整 Caddy 配置见 [`deploy/gateway/cycle.caddy.example`](../../deploy/gateway/cycle.caddy.example)。

## 在 Cycle Connectors 添加管理员 MCP

1. 以管理员邮箱登录一次（桌面端登录，或浏览器走 `/oauth/authorize`），再用 `POST /v1/tokens`（Bearer 为登录得到的 `access_token`，body `{"label":"admin-mcp"}`）铸造一个 `cyc_gw_...` 令牌，明文只返回一次。
2. 在 Cycle Connectors 里添加 Streamable HTTP MCP：
   - URL：`https://cycle.ops.shrimpdot.ai/gateway/mcp`
   - Header：`Authorization: Bearer cyc_gw_...`
3. 在对话中让 agent 调用 `list_users`、`list_audit_logs` 验证。

工具：`list_users`、`set_user_status`（停用会级联吊销该用户全部会话与令牌）、`set_user_role`、`list_tokens`、`revoke_token`、`revoke_user_tokens`、`list_audit_logs`。最后一个活跃管理员不能被停用或降级。非管理员访问 `/mcp` 返回 403。
