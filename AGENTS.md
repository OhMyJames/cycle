# AGENTS.md

Code is the only truth. No comments, no fluff.

## 项目

项目范围见 [README.md](README.md)。可以参考 `OhMyJames/old-cycle` 的经验，不拷贝实现。

## 架构约束

- 改协议行为时，先更新 [docs/protocol.md](docs/protocol.md)，再改实现。
- L1 是客户端到 daemon 的稳定协议，L2 是 daemon 到 agent 的 ACP 接口，L3 是 agent 适配层。L1 保持 ACP v2 的消息字段和语义，由 daemon 映射 L2 更新。
- ACP 类型只从 `@agentclientprotocol/sdk/experimental/v2` 导入，版本锁在根 `package.json` 的 `workspaces.catalog`。Cycle 扩展用 `_cycle/*` 和 `_meta`，在 `@cycle/protocol` 用 zod 定义。
- 使用自包含、传输可替换的自有适配器（宿主契约与公共底座在 `@cycle/harness`，各家实现在 `harness/*`），禁止引入 `claude-agent-acp` 或 `codex-acp`。协议与传输分离，远程连接走 SSH 隧道。
- daemon 管理 git worktree 和 Cycle 创建的 session。会话历史通过存储接口写入 JSONL，由 daemon 提供重放。
- daemon 核心之外，从 [HARNESSES](apps/daemon/src/harnesses.ts) 读取 agent 名单，禁止写死单个 agent。接入步骤见 [加一个 agent](docs/daemon.md#加一个-agent)。

## 界面

改 `packages/ui` 或桌面端渲染进程前，先读 [DESIGN.md](DESIGN.md)、[cycle-design-taste](.claude/skills/cycle-design-taste/SKILL.md) 和 [packages/ui/AGENTS.md](packages/ui/AGENTS.md)。

## 命令

- 包管理和脚本使用 Bun。提交前必须通过 `bun run check`。禁止用 `--no-verify`、`@ts-ignore`、`@ts-expect-error` 或 `biome-ignore` 绕过门禁。
- 改界面时，提交前另跑 `bun run test:browser`。集成测试用 `bun run test:integration`，串行全跑。这两类测试独立于提交门禁，其他重型测试也单独运行。
- CI 测试作业按 2 核 4 GB 规划，目标 2 分钟，5 分钟强制终止。超预算就拆分作业。
- 测试放在各包的 `test/`，等待必须有上限。真实模型测试须显式开启，凭证只给对应 agent 进程，禁止从环境继承或放进 CI。命令见 [测试指南](docs/testing.md)和 [agy 适配指南](docs/adapters/agy.md)。

## 埋点

- 用户可感知的新功能和操作变更必须在同一次提交里加埋点、更新字典并补测试。纯重构、内部修复和样式微调免除。步骤见 [加新功能时怎么埋点](docs/analytics.md#加新功能时怎么埋点)。
- 事件只上报行为，属性限数字、布尔和固定枚举。禁止上报用户或 agent 内容、原始路径、标识符、配置值等自由文本，禁止使用 `z.string()` 定义属性。
- 只有 Electron 主进程可以持有 PostHog key 和发送埋点。页面只导入事件类型，不直接联网。页面和 daemon 禁止引入埋点 SDK。禁止开启自动采集、会话回放和异常自动收集。
- 源码运行和测试不设 `CYCLE_POSTHOG_KEY`，禁止向真实 PostHog 发数据。保留首次说明、用户开关及 `DO_NOT_TRACK` / `CYCLE_ANALYTICS=off`。

## 红线

- agent 只能接收显式白名单里的环境变量。禁止把账号或 SSO token 传给 agent。
- 测试使用隔离目录，禁止指向真实账号配置或 Cycle 数据。
- daemon 只绑定 loopback 或 Unix socket。
- 永久删除 session 前，客户端必须先确认。

## 约定

- 文档用中文，`AGENTS.md` 沿用所在目录的语言。代码标识符、协议字段和提交类型前缀用英文。提交信息简短，说明改动和原因。
- 新工单用 `CYC-`，已有的 `CYCL-` 保留原样。
- 常规发版只升 patch。修改 major 或 minor 由负责人决定，发版检查见 [release-guard.ts](scripts/release-guard.ts)。
