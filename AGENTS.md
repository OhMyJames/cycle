# AGENTS.md

Code is the only truth. No comments, no fluff.

## 项目

项目定位见 [README.md](README.md)。可参考 `OhMyJames/old-cycle` 的经验，禁止拷贝实现。

## 架构不变量

- L1 是客户端到 daemon 的稳定协议（保持 ACP v2 语义，Cycle 扩展在 `@cycle/protocol` 用 zod 定义），L2 是 daemon 到 agent 的 ACP v2 接口，L3 是自有适配层（`@cycle/harness` 与 `harness/*`）。禁止引入 `claude-agent-acp` 或 `codex-acp`。
- 协议与传输分离，远程连接只走 SSH 隧道。
- daemon 独占 git worktree 与会话历史存储及重放，不依赖底层 agent 重放。
- daemon 状态存于 `<dataDir>/cycle.db`（SQLite WAL）。旧版 JSON/JSONL 首次打开时导入，原地保留到新 daemon 开始监听后才删除，自更新回退的旧 daemon 仍能读到历史。
- daemon 核心之外统一从 `HARNESSES` 读取 agent 列表，禁止硬编码单个 agent。

## 界面

- 改 `packages/ui`、桌面端渲染进程或网页端（`apps/web`）前，先读 [DESIGN.md](DESIGN.md)、[cycle-design-taste](.claude/skills/cycle-design-taste/SKILL.md) 和 [packages/ui/AGENTS.md](packages/ui/AGENTS.md)。
- 网页端（`apps/web`）由 `cloud/gateway` 同源托管（含 PWA 清单），与桌面端复用 `packages/ui` 组件；第一版仅覆盖团队账号浏览器会话登录、成员项目列表、文档列表与只读 Markdown 阅读（含历史版本切换），不含写入、批注、会话、推送或离线数据。

## 验证与预算

- 包管理和脚本使用 Bun。提交前必须通过 `bun run check`，禁止用 `--no-verify` 绕过门禁。
- 改界面提交前另跑 `bun run test:browser`；改协议、daemon、harness 或桌面主进程另跑 `bun run test:integration`（串行）。
- CI 作业按 2 核 4 GB 规划，目标 2 分钟，5 分钟强制终止；超预算即拆分。
- 测试等待必须设上限。真实模型测试须显式传参开启（`CYCLE_REAL_MODEL_TOKEN`、`CYCLE_CODEX_AUTH`），凭证只传给目标 agent 子进程，禁止从环境继承或进入 CI。

## 埋点隐私

- 用户可感知的新功能或交互变更须同次提交更新 `packages/analytics/src/events.ts`、[docs/analytics.md](docs/analytics.md) 并补测试；纯重构、内部修复和样式微调免除。
- 只上报行为，属性限数字、布尔和固定枚举，禁止上报用户或 agent 内容、路径、标识符、配置值等自由文本。
- 仅 Electron 主进程持有 PostHog key 并发送埋点；禁止开启自动采集、会话回放和异常自动收集。源码运行与测试不发真实数据，保留首次告知、用户开关及 `DO_NOT_TRACK` / `CYCLE_ANALYTICS=off`。
- 网页端（`apps/web`）第一版不发埋点，也不引入任何埋点库。

## 安全红线

- agent 只接收显式白名单环境变量，禁止把账号或 SSO token 传给 agent。适配器运行在 daemon 进程内，起子进程必须显式传 `env`，禁止依赖继承的 `process.env`。
- 测试使用隔离临时目录，禁止指向真实账号配置或 Cycle 数据目录。
- daemon 只绑定 loopback 或 Unix socket。
- 永久删除 session 前，客户端必须先经用户确认。

## 约定与发版

- 文档用中文，`AGENTS.md` 沿用所在目录语言；代码标识符、协议字段和提交前缀用英文，提交信息简短说明改动与原因。
- 新工单用 `CYC-`，既有 `CYCL-` 保留。
- 常规发版只升 patch，升 major 或 minor 由负责人决定。发正式版前须在内网对真实 `cloud/gateway` 完成登录、云端凭证同步与团队模型对话冒烟。
