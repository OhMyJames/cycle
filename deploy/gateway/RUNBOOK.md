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
- **SQLite 备份位置**：`/opt/cycle-gateway/backups/gateway-<UTC>.db` 与 `/opt/cycle-gateway/backups/loop-<UTC>.db`（每次部署前自动同步热备双库，各自保留最近 14 份）。
- **回滚**：部署健康检查失败时 `deploy-cycle-gateway` 会自动回滚到 `/opt/cycle-gateway/current-image`；如需手工回滚，直接用上一版 digest 再次执行 `deploy-cycle-gateway` 即可。
- **紧急暂停云端 Loop**：在 `/opt/cycle-gateway/.env` 加一行 `CYCLE_GATEWAY_LOOP=off` 并重启 `cycle-gateway`，所有 Project 停止调度（`/gateway/loop/rpc` 返回 `503 loop_unconfigured`），网关 OIDC 登录与团队模型代理不受任何影响；项目配置仍在库里，删掉这一行再重启即恢复。只停一个 Project 用管理员 MCP 的 `delete_project`（历史保留，同一个 key 再建回来会接上）。
- **管理 Project（CYC-610）**：Project 存在 `gateway.db` 里，管理员通过 `/gateway/mcp` 的 `list_projects`、`create_project`、`update_project`、`delete_project`、`add_project_member`、`remove_project_member` 管理，改动立即生效，不用重启。itsaplan 的 key 和 GitLab 令牌只进库，任何工具都不返回。成员只看得到自己参与的 Project，管理员看全部。
- **改 `.env` 后重建容器**：`docker restart` 不会重新读 `.env`。改完在 `/opt/cycle-gateway` 下执行 `sudo docker compose --env-file image.env up -d`，容器会按新的环境重建。
- **云端 Loop 用的 GitHub 令牌**：对 GitHub 项目，云端 Loop 推分支、开 PR、看 CI、重跑失败的 CI、开自动合并，用的是网关容器环境里的 `GH_TOKEN`（没有时退回 `GITHUB_TOKEN`），写在 `.env` 里（见 `.env.example`），实现见 `cloud/loop/src/env.ts` 与 `cloud/loop/src/assemble.ts` 的 `githubForge`。GitLab 项目不用它，用 Project 自己的 `repo.token`。令牌用 fine-grained personal access token，只授权对应仓库，权限为：
  - Contents：读写（推分支、自动合并）
  - Pull requests：读写（开、改、评论、自动合并 PR）
  - Actions：读写（读失败日志；CI 失败后自动重跑 `gh run rerun --failed`。只给只读时重跑会被 GitHub 拒绝，Loop 无法自动重跑）
  - Checks：只读
  - Commit statuses：只读

  没有令牌或权限不够时，对应的 `gh` 调用会失败。
- **管理员身份何时生效**：`CYCLE_GATEWAY_ADMIN_EMAILS` 只在完整走一次单点登录（OIDC）时判断（`cloud/gateway/src/store/sqlite.ts` 的 `upsertIdentityUser`）；刷新令牌续期不会重新判断。所以把邮箱加进名单并重建容器后，要退出桌面端再重新登录一次。确认办法：用网关令牌调 `GET /v1/me`，看返回的 `role` 是 `admin`。
- **更新宿主机脚本/compose**：仅当 `deploy/gateway/compose.yaml` 或 `deploy/gateway/deploy.sh` 变化时，由管理员审核后手工同步到宿主机，CI 不会自行修改宿主机部署脚本或 `.env`。

## 3. 云端 Loop 停机切换窗口（CYC-595）

将个人笔记本上的本地 Loop 切换至 `cycle-gateway` 内嵌控制面与常驻算力机外连执行，按以下顺序一次性完成：

1. **停掉本机旧 Loop，确认网关镜像带导入命令**：
   - 在个人笔记本停止本地 Loop 进程，确保不再写入旧库或操作工单。
   - 新网关已经部署在 `infra-sgp` 上。确认宿主机的 `compose.yaml`（内存上限 `512m`）与 `deploy.sh`（双库热备）是 `deploy/gateway/` 里的当前版本，并确认 `/opt/cycle-gateway/image.env` 里的镜像带 `import-loop-db`（含 CYC-616 的提交，对照 `gateway-deploy.yml` 的部署记录）。不要用不带参数的 `import-loop-db` 试跑：不认识这个命令的旧镜像会把它当成启动网关。
   - 然后按下面「导入旧 Loop 的历史」操作，之后再 `create_project`。
2. **初始化 `/opt/cycle-gateway/data/loop/` 并重启网关**：
   - Project 不再写 `loop.json`：网关启动后，管理员通过 `/gateway/mcp` 的 `create_project` 关联 itsaplan 项目（如 `infra.CYC`），把旧 `loop.json` 里该项目除 `repoRoot`、`stateDir`、`workspaceMode`、`planKey`、`planUrl`、`repo.url`、`repo.forge`、`repo.token` 之外的字段原样放进 `settings`；再用 `add_project_member` 加成员。需要全局 `maxConcurrent` 时，在 `/opt/cycle-gateway/data/loop/loop.json`（`10001:10001`，`0600`）里只写这一项。若 `loop.json` 里仍有旧格式的 `projects`，网关启动时会一次性导入库中（成员为空）并把它们从文件里删掉。
   - **先停旧 Loop、先导历史，再建 Project**:`create_project` 一执行，Loop 立即开始做这个项目的工单。所以必须先确认笔记本上的旧 Loop 已经停了，并按下面的「导入旧 Loop 的历史」做完，然后才能 `create_project` 建 `infra.CYC`。否则可能两个 Loop 同时做 CYC，或者做到一半的工单在云端找不到记录。导入命令发现这个 Project 已经建了会拒绝。
   - 不要直接把旧 `loop.db` 拷进 `/opt/cycle-gateway/data/loop/loop.db`:旧库里的记录没有 `project_key`,拷进来后云端读不到，历史等于丢了。
   - **导入旧 Loop 的历史（CYC-616）**：网关的 `import-loop-db` 命令把一个独立运行的旧 Loop 的 `loop.db` 作为一个 Project 并进云上的库，写上 `project_key`，然后把这个 Project 在新旧两边读出来逐项比对（执行记录、事件、统计、计划等），不一致就整体回滚。机器、租约、槽位这些运行时的表不导入。
     1. 旧 Loop 要先把手上的活收尾：执行记录只能是完成（`done`）或阻塞（`blocked`），也不能有没结束的规划轮次。否则命令拒绝，并列出是哪些。可以等它们做完，也可以先阻塞。阻塞的执行记录会放下旧机器上的工作区、分支和会话；人放回 Todo 后，云端会重新领取它，开新的工作区和会话。
     2. 停掉旧 Loop，在笔记本上用 SQLite 自己的备份做一份完整副本，传到 `infra-sgp`。不要直接拷正在用的文件：旁边有没写回的 `-wal` 时，命令会拒绝。

        ```bash
        sqlite3 <旧 Loop 的 stateDir>/loop.db ".backup /tmp/cyc-loop.db"
        scp /tmp/cyc-loop.db infra-sgp:/tmp/cyc-loop.db
        ```
     3. 在 `infra-sgp` 上把副本交给容器用户，停网关，先备份云上的库，再导入，最后启动网关。Project key 必须和之后 `create_project` 用的完全一样（这里是 `infra.CYC`），不然导进去的历史还是看不到。

        ```bash
        sudo install -d -o 10001 -g 10001 -m 0700 /opt/cycle-gateway/import
        sudo install -o 10001 -g 10001 -m 0600 /tmp/cyc-loop.db /opt/cycle-gateway/import/loop.db
        rm /tmp/cyc-loop.db
        cd /opt/cycle-gateway
        sudo docker compose --env-file image.env stop cycle-gateway
        sudo cp -a data/loop "backups/loop-before-import-$(date -u +%Y%m%dT%H%M%SZ)"
        sudo docker compose --env-file image.env run --rm --no-deps \
          -v /opt/cycle-gateway/import:/import:ro \
          cycle-gateway import-loop-db /import/loop.db infra.CYC
        sudo docker compose --env-file image.env start cycle-gateway
        ```

        成功时打印每张表导入的条数，以及哪些阻塞的执行记录放下了旧机器。被拒绝时打印原因，云上的库不变。同一个 Project 导过一次以后再导会被拒绝。
     4. 导入成功后删掉 `/opt/cycle-gateway/import/`,再 `create_project`。
   - 重启 `cycle-gateway` 并确认 `curl -fsS http://127.0.0.1:18170/gateway/health` 返回 `{"ok":true}`。
3. **签发执行器令牌并接入常驻算力机 `daemon`**：
   - 管理员通过 `/gateway/mcp` 调用 `mint_executor_token` 生成专用执行令牌（`loop:executor` scope）。
   - 在常开算力机（如 Mac mini）的 `<dataDir>/executor.token`（`0600`）写入令牌，并在 `<dataDir>/config.json` 配置 `executor.gatewayUrl`（以及可选 `executor.repos`；要跑非 bun 项目时加 `executor.verifyPrograms`，列出 Loop 可以在这台机器上跑的程序：裸程序名如 `uv`，或 worktree 内的相对路径如 `.venv/bin/pytest`，不收 `sh`、`bash`、`env`、`python` 等能跑任意命令的；放行仓库里的脚本等于信任这个仓库的内容，agent 能改它；这些程序需要的环境变量如 `UV_INDEX_URL` 写在 `executor.env`，只给 bun 以外的程序，盖不掉 daemon 自己的 HOME、PATH 和缓存目录），重启 `daemon` 后通过管理员 MCP `list_executors` 确认算力机在线。
   - `executor.token` 必须是以 `cyc_gw_` 开头的一行（不含换行）。文件为空或格式不对时，daemon 日志反复出现 `executor_token_unreadable`。写对以后不用重启 daemon：它每次重连都会重新读文件（退避间隔最长 30 秒），日志出现 `executor_connected` 就是连上了。
4. **发版更新团队桌面端**：
   - 团队成员更新至直连网关 `/loop/rpc` 的新版桌面端，登录即可共享实时看板、Timeline 与真名审批。
