# cycle-v1

一个 ADE(agentic development environment)。cycle 的重写版:协议先行,更小、更容易维护和改造。

> 状态:v1 可用。桌面应用(macOS,Apple 芯片)加 Linux daemon,已接入 Claude、Codex、agy 三个 agent。应用会自动更新自己,也能在应用里升级远端的 Linux x64 或 ARM64 daemon,图标已有。从 0.3.16 起,发布的 macOS 包有 Developer ID 签名并经过公证。使用见 [docs/getting-started.md](docs/getting-started.md)。

## 目标(v1)

先把协议定下来,跑通三项核心能力:

1. 连接远程 daemon(通过 SSH 隧道)
2. 完整展示 session 的会话,并支持交互
3. 配置 agent(Claude、Codex、agy)

## 技术栈

Bun、TypeScript、Electron,均使用最新版本。

## 架构概览

```
Desktop(Electron) ──L1: Cycle 协议──▶ Daemon ──L2: ACP v2──▶ Agent 适配层(Claude、Codex、agy)
```

三层:L1 客户端到 daemon 是稳定协议(以 ACP v2 为蓝本加 `_cycle/*`),L2 daemon 到 agent 用 ACP v2,L3 是各 agent 自有适配层。

## 开发

```bash
bun install      # 安装依赖,并启用 pre-commit 钩子
bun run check    # 边界、类型、lint、单元测试
```

`apps/daemon`(daemon)、`apps/desktop`(Electron 应用)、`harness/*`(Claude、Codex、agy 适配)、`packages/*`(协议、客户端、适配底座、埋点、界面等)、`cloud/*`(网关与自动化闭环服务)。改界面另跑 `bun run test:browser`,集成测试跑 `bun run test:integration`,`bun run build` 构建产物,`bun run start` 启动。

## 文档

- [docs/getting-started.md](docs/getting-started.md):安装和使用
- [docs/analytics.md](docs/analytics.md):产品埋点隐私红线与事件字典
- [docs/brand/README.md](docs/brand/README.md):标志构造与色彩规则
- [DESIGN.md](DESIGN.md):五层视觉与交互设计系统

## 致谢

Cycle v2 设计语言（字体排版、硬件微高光材质与安全橙点缀）及部分交互形态（实时状态行、展开选择器）的视觉设计受到 [Rare UI](https://www.rareui.com/) 的启发，上下文进度环的弹簧动效受到 [Fluid UI](https://fluidui.willradoux.com/) 的启发，组件代码均为 Cycle 独立实现。
