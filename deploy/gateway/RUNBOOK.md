# Cycle Gateway 运维与部署手册（`infra-sgp`）

本目录是 `@cycle/gateway`（`cloud/gateway`，CYC-578）的生产打包与持续部署配置：

- `Dockerfile`：基于 `oven/bun:1.4.4-slim` 的多阶段构建，打包为单文件 JS bundle，以非 root 用户 `10001:10001` 运行。
- `compose.yaml`：生产容器编排，只读根文件系统、`cap_drop: ALL`、`no-new-privileges`，绑定宿主机回环端口 **`127.0.0.1:18170 -> 8787`**（避开 `clawdotx-cloud` 占用的 `8787`），数据卷挂载 `/opt/cycle-gateway/data:/data`。
- `deploy.sh`：安装在 `infra-sgp` 的 `/usr/local/sbin/deploy-cycle-gateway`（root 只读）。校验 GHCR digest、执行 SQLite 在线备份、拉起新镜像、轮询健康检查，失败自动回滚到上一版本。
- `cycle.caddy.example`：Caddy 站点片段，仅 NetBird 内网（`10.214.0.0/16`）与 loopback 可达，其余返回 404，日志自动剔除认证头与 query 参数。
- `.github/workflows/gateway-deploy.yml`：CI/CD 流水线。PR 跑测试 + 镜像构建 + 容器冒烟；合并到 `main` 后推送 digest 固定的镜像到 `ghcr.io/ohmyjames/cycle-gateway`，并由 `infra-sgp` 上的受限自托管 runner 调用 `deploy-cycle-gateway` 自动上线。

> `deploy/` 在 Loop 自动合并保护清单（`cloud/loop/src/guard/floor.ts`）中，改动必须由人合并。

## 1. 首次初始化 `infra-sgp`

### 1.1 创建目录与配置

```bash
sudo mkdir -p /opt/cycle-gateway/data /opt/cycle-gateway/backups
sudo chown 10001:10001 /opt/cycle-gateway/data
sudo chmod 0700 /opt/cycle-gateway/data /opt/cycle-gateway/backups

sudo cp deploy/gateway/compose.yaml /opt/cycle-gateway/compose.yaml
sudo cp deploy/gateway/.env.example /opt/cycle-gateway/.env
sudo chmod 0600 /opt/cycle-gateway/.env
# 编辑 /opt/cycle-gateway/.env，填入真实 Authentik client_id / client_secret 与管理员邮箱

sudo install -o root -g root -m 0755 deploy/gateway/deploy.sh /usr/local/sbin/deploy-cycle-gateway
```

### 1.2 配置 Authentik 机密客户端

在 `clawdot-sso`（`https://sso.shrimpdot.ai`）创建机密 OAuth2/OpenID Provider + Application `cycle-gateway`（或在 `hosts/infra-sgp/clawdot-sso/deploy/blueprints/` 添加 Blueprint）：

- Client type：**Confidential**
- Grant types：**`authorization_code`**（注意：通过 Authentik API / Blueprint 创建 OAuth2 Provider 时默认 `grant_types` 可能为空 `[]`，会导致授权请求被拒并报 `Invalid grant_type for provider` / `invalid_request`）
- Redirect URI（strict）：`https://cycle.ops.shrimpdot.ai/gateway/oauth/callback`
- Scopes：`openid`、`email`、`profile`
- 将生成的 `client_id`、`client_secret` 和 `https://sso.shrimpdot.ai/application/o/cycle-gateway/` 写入 `/opt/cycle-gateway/.env`。

### 1.3 配置内网 DNS 与 Caddy

1. 在 NetBird DNS 的 `ops.shrimpdot.ai` zone 添加 A 记录：`cycle.ops.shrimpdot.ai -> 10.214.179.251`。
2. 在 `/opt/src/infrastructure/hosts/infra-sgp/caddy/deploy/` 放入 `cycle.caddy`（参考 `cycle.caddy.example`），并在 `Caddyfile` 末尾加入 `import cycle.caddy`。
3. 校验并热重载 Caddy：

   ```bash
   sudo docker compose -f /opt/src/infrastructure/hosts/infra-sgp/caddy/compose.yaml exec caddy caddy validate --config /etc/caddy/Caddyfile
   sudo docker compose -f /opt/src/infrastructure/hosts/infra-sgp/caddy/compose.yaml exec caddy caddy reload --config /etc/caddy/Caddyfile
   ```

### 1.4 配置最小权限 GitHub Actions Self-Hosted Runner

`infra-sgp` 同机托管 NetBird、SSO、Itsaplan 等核心基础设施，因此 runner **绝不加入 `docker` 组**，只允许无密码执行唯一一个 root 拥有的部署脚本：

```bash
sudo useradd --system --create-home --home-dir /opt/cycle-deploy-runner --shell /bin/bash cycle-deploy
cat <<'EOF' | sudo tee /etc/sudoers.d/cycle-deploy >/dev/null
cycle-deploy ALL=(root) NOPASSWD: /usr/local/sbin/deploy-cycle-gateway
EOF
sudo chmod 0440 /etc/sudoers.d/cycle-deploy
sudo visudo -cf /etc/sudoers.d/cycle-deploy
```

将 runner 注册到 `OhMyJames/cycle`，标签包含 `infra-sgp-gateway`，并在 GitHub 仓库创建 Environment `gateway-production`（部署分支规则限定仅 `main`）。

## 2. 日常运维与回滚

- **查看状态与日志**：

  ```bash
  sudo docker ps --filter name=cycle-gateway
  sudo docker logs --tail 100 cycle-gateway
  curl -fsS http://127.0.0.1:18170/gateway/health
  ```
- **手动部署指定 digest**：

  ```bash
  sudo /usr/local/sbin/deploy-cycle-gateway ghcr.io/ohmyjames/cycle-gateway@sha256:<digest>
  ```
- **SQLite 备份位置**：`/opt/cycle-gateway/backups/gateway-<UTC>.db`（每次部署前自动热备，保留最近 14 份）。
- **回滚**：部署健康检查失败时 `deploy-cycle-gateway` 会自动回滚到 `/opt/cycle-gateway/current-image`；如需手工回滚，直接用上一版 digest 再次执行 `deploy-cycle-gateway` 即可。
- **更新宿主机脚本/compose**：仅当 `deploy/gateway/compose.yaml` 或 `deploy/gateway/deploy.sh` 变化时，由管理员审核后手工同步到宿主机，CI 不会自行修改宿主机部署脚本或 `.env`。
