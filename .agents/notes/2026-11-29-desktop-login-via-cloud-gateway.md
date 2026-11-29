# Agent Note: 桌面端登录经 `cloud/gateway` 的 OIDC Broker,并向各 daemon 下发环境凭证

Status: accepted
Date: 2026-11-29
Basis: CYC-579(依据 CYC-577 结论与 CYC-578)。部分取代 [2026-11-23-sso-login-desktop-must-sign-in](2026-11-23-sso-login-desktop-must-sign-in.md) 中"直连 `clawdot-team`"一节;其余(PKCE、30 天离线宽限期、钥匙串)不变。

## Problem

桌面端直连 authentik(`clawdot-team`)登录,云端控制面网关(`cloud/gateway`)无法识别桌面端和各 daemon,也没办法让账号被停用后及时收回 daemon 上的访问。团队模型和团队 MCP Hub 都需要一个统一的认证底座。

## Decision

1. 桌面端默认 issuer 改为 `https://cycle.ops.shrimpdot.ai/gateway`,`clientId` 为 `cycle-desktop`(`CYCLE_GATEWAY_SSO`)。旧 issuer 或旧 `clientId` 的存档按既有不匹配规则视为未登录,重新登录一次;本地会话、远端位置和偏好不动。`CLAWDOT_SSO` 的导出保留,回滚时把默认值切回它即可。
2. 新增独立的 L1 协议 `_cycle/gateway/{status,set,clear}`(docs/protocol.md §18),与 `_cycle/team/*`(CYC-302)解耦。daemon 把凭证存在 `<dataDir>/gateway.json`(0600,在 `protectedFiles` 里)。
3. 每个环境一枚独立的 `cyc_gw_` 令牌,桌面端按 `(user_id, label)` 铸造,单向下发;令牌只在主进程和目标 daemon 里,不到渲染进程、不到 agent。`status` 永不返回令牌。
4. 登出、换号时,桌面端先清各已连接 daemon 的凭证并尽力吊销服务端令牌。
5. 不设能力位:旧 daemon 回 `-32601`,桌面端视为不支持。

## Rejected

- 沿用直连 authentik、各 daemon 自己登录:账号停用后无法统一收回,每台机器要各登一次。
- 把桌面端的 access token 直接给 daemon:违反"账号 token 不得到达 agent"的红线,且 daemon 无法独立吊销。
- 把凭证放进 `_cycle/team/*`:CYC-302 的团队模型和本单的认证底座生命周期不同。
