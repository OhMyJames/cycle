# Agent Note: 团队模型迁入 `cloud/gateway` 并复用 `gateway.json` 环境凭证

Status: accepted
Date: 2026-11-29
Basis: CYC-586（承接 CYC-585 服务端直连 Bifrost 与 CYC-579 桌面端登录切至 `cloud/gateway`，合并原 CYC-576；2026-11-29 负责人拍板）。

## Problem

CYC-579 将桌面端登录切至 `cloud/gateway` 后，`account.accessToken()` 变为 `cloud/gateway` 自签的 Ed25519 JWT；而 CYC-302 的 `TeamModelsManager` 仍持该 JWT 直连只认 Authentik 的 `llm-portal.ops.shrimpdot.ai/v1/tokens`，在 `v0.3.42` 上稳定返回 `401`（「公司不接受这把密钥」），团队模型完全不可用。同时，桌面端与 daemon 各自维护 `gateway.json`（`cyc_gw_`）与 `team-provider.json`（llm-portal Virtual Key）两套环境密钥，登出吊销、轮换与运行期 `401` 自愈都需要双份机制。

## Decision

1. **团队模型凭证统一收编至 `gateway.json`**：daemon 的 `TeamProvider` 直接消费 §18 `_cycle/gateway/*` 维护的 `<dataDir>/gateway.json`（`cyc_gw_` 令牌，`0600` 且在 `protectedFiles` 中），不再经 `_cycle/team/set` / `_cycle/team/clear` 维护独立密钥，也不再落盘 `team-provider.json`（启动时若发现历史遗留文件静默清理）。桌面端移除对 `llm-portal` 的直连铸票与独立吊销。
2. **协议契约向后兼容并补齐自愈与细化原因**：
   - `TeamStatus` 保持 `{ state, sub, tokenId, label, reason, syncedAt, models }` 形状（`sub` / `label` 取自 `gateway.json`，`tokenId` 恒为 `null`，绝不含令牌）；
   - `TeamReason` 扩展为 10 个固定词（新增 `account_disabled`、`rate_limited`、`budget_exceeded`、`not_configured`、`renewal_throttled`），严禁传原始报错正文；
   - `_cycle/team/refresh` 增加可选 `{ force?: boolean }`，穿透云端 60s 目录缓存（`?refresh=1`）；
   - 新增 daemon → 客户端通知 `_cycle/gateway_auth_needed({ reason: "unauthorized" | "account_disabled", source: "refresh" | "inference" })`，只带固定词，供桌面端主进程在 10 分钟防循环守卫（`RenewalGuard`）内自动重铸 `cyc_gw_`，或对 `account_disabled` 立即熔断并触发账号刷新。

## Alternatives considered

- **在 `llm-portal` 增加对 `cloud/gateway` JWT 的信任、继续保留两套密钥**：保留 `llm-portal` 中转与双套 Virtual Key 生命周期，无法收敛到统一网关控制面，且运行期撤销/停用熔断仍需跨两套服务协调。
- **彻底删除 `TeamStatus.tokenId` 字段或改写 `_cycle/team/status` 响应结构**：破坏已有 UI 桥接与契约兼容性，收益有限；将 `tokenId` 固定为 `null` 即可平滑过渡。

## Consequences

- **收益**：每个环境只持有一把 `cyc_gw_` 令牌，登录下发、登出/换号吊销、停用熔断与运行期 401 自愈全部收口到 `cloud/gateway` + `gateway.json` 一套链路；团队模型目录与 Codex 推理统一走 `cloud/gateway` 直连 Bifrost。
- **成本与约束**：`gateway.json` 成为团队模型与后续团队 MCP Hub 的共用凭证，任何 `set` / `clear` 变更须即时联动 `TeamProvider`（按变更类型拆分为 `onChange` 状态变更与 `onModelsChange` 目录变更，避免无关状态变化触发全量模型菜单刷新）；`401` 自愈由主进程的 10 分钟 `RenewalGuard` 限制频率（仅在实际重铸成功后占用窗口，离线或失败不误判限流），避免被吊销令牌触发无限重铸；推理首包前 `403 account_disabled` 由 `startGateway.onAccountDisabled` 立即熔断；无客户端期间已在 daemon 侧落入 `unauthorized` / `account_disabled` 的环境，桌面端连接并确认 `already_synced` 后经 `TeamModelsManager.onConnected` 补齐恢复。
- **已知限制**：旧 daemon 不认识 `_cycle/gateway/*` 或 `_cycle/team/*` 时仍按 `-32601` 处理；`CYC-302` 的 `_cycle/team/set` 与 `_cycle/team/clear` 已随本次收口从协议、客户端与 daemon 中一并移除；历史 `team-provider.json` 在 daemon 启动时静默删除，旧 `llm-portal` Virtual Key 因桌面端已切换为 `cloud/gateway` JWT 无法调用旧接口吊销，由服务端下线 `llm-portal` 时统一失效。本机环境令牌标签自本次起改为按安装目录隔离的 `cycle@local#<hash>`（持久化在 `<userData>/install-id`），升级后无论首次连接还是强制同步均会检测并吊销旧的裸 `cycle@local` 令牌（若服务端吊销瞬时失败则在后续本机同步时自动重试）。

## Related

- [2026-11-29-desktop-login-via-cloud-gateway.md](2026-11-29-desktop-login-via-cloud-gateway.md)（`_cycle/gateway/*` 与 `gateway.json` 环境凭证底座）
- [2026-11-24-codex-own-models-through-a-pi-ai-gateway.md](2026-11-24-codex-own-models-through-a-pi-ai-gateway.md)（Codex 本地模型网关架构）
- [docs/protocol.md](../../docs/protocol.md)（§10 团队模型与 §18 云端网关凭证）
