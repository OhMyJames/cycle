# 设计:以 cloud 为核心的顶层架构

状态:草稿。日期:2026-11-30。意图见 [intent-cloud-core.md](intent-cloud-core.md)。本文定组成、归属、实体和第一阶段的先后,不定接口和字段格式。

## 一条总原则

**工单归 itsaplan,其余都归 Cycle cloud。**

- **itsaplan 持有**:工单(带评论和状态)。只通过 API 访问。
- **Cycle cloud 持有**:项目和项目成员、文档(产物)、执行记录(run)、机器。会话在第二阶段加进来。
- Cycle cloud 对工单只存引用(`projectKey`、工单 id),不复制内容;工单里只放指向文档的链接。同一样东西只有一个地方为准。

**项目和 itsaplan 保持同步,以 Cycle 为准**:在 Cycle 建项目,就在 itsaplan 建对应的项目;名字和成员在 Cycle 里改,同步过去。已有的 itsaplan 项目(比如 CYC)可以关联进来。

## 现状

| 部分            | 在哪                                | 规模      | 怎么访问                                                         |
| --------------- | ----------------------------------- | --------- | ---------------------------------------------------------------- |
| `cloud/gateway` | 云上,单实例 SQLite                  | 约 3 千行 | HTTP;登录(Authentik)、用户、`gateway_token`、团队模型代理        |
| `cloud/loop`    | 每台跑 Loop 的电脑上,一个项目一个库 | 约 3 万行 | 本机 unix socket;桌面端 `apps/desktop/src/main/loop.ts` 是客户端 |
| 项目            | Loop 所在电脑的 `loop.json`         | -         | 含 itsaplan 的 key、仓库、本地目录                               |
| daemon          | 每台机器                            | -         | 只听本机 socket;Loop 通过本机的 `daemon.sock` 让它开会话         |

所以现在离开那台电脑就看不到项目和 Loop。CYC-575 已经在 Loop 的库里写了 daemon 注册、心跳和领活的调度逻辑,但 daemon 这一端还没有连 cloud 的通道。

## 第一阶段的目标形态

```
网页 / 手机 ┐
桌面端 ─────┼──▶ Cycle cloud(一个服务、一个库) ──▶ itsaplan API(工单)
            │          ▲
            │          │ daemon 主动连上来:领活、取送文档
            └─────▶ 各台机器上的 daemon ──▶ agent(Codex、Claude、agy)
```

- **Cycle cloud**:`cloud/gateway` 和 `cloud/loop` 最终合成一个服务、一个库。登录、项目、文档、执行记录、机器、Loop 的编排都在这里。
- **桌面端和网页**:都用登录后的 HTTP 接口读同一份数据,共用 `packages/ui` 的页面。
- **daemon**:照常在本机跑 agent、记 JSONL。它**主动连出到 cloud** 领活、取送文档;cloud 不连进 daemon,daemon 只绑 loopback 或 unix socket 的红线不变。

## 实体

| 实体     | 是什么                                   | 关键内容                                                   |
| -------- | ---------------------------------------- | ---------------------------------------------------------- |
| 用户     | 团队里的一个人                           | 邮箱、Authentik 的身份、角色(管理员或成员)。gateway 已有   |
| 项目     | 主线                                     | 名字、成员、对应的 itsaplan 项目(一对一)、代码仓库         |
| 代码仓库 | 项目的代码在哪                           | GitHub 或 GitLab、地址、默认分支                           |
| 文档     | 项目目录树上的一个节点:文件夹或文件      | 名字、父节点、格式、种类(意图、计划、调研、产物)、状态     |
| 版本     | 文档的一次内容                           | 第几版、谁写的(人或哪次执行)、内容                         |
| 批注     | 人对文档某一段的问或改,以及 agent 的回复 | 锚在哪个版本的哪段文字、问还是改、是否已解决               |
| 机器     | 一台跑 daemon 的电脑或服务器(幕后)       | 属于谁、能跑哪些 agent、最后在线时间。取代 Loop 的 daemons |
| 执行记录 | Loop 对一张工单的一次执行(幕后)          | 现在 Loop 库里的 runs 及其事件,加上项目 id                 |

不建表的:**团队**(一个部署就是一个团队)、**验收**(文档上的动作,记成状态加一条批注)、**"等你处理"**(从文档状态、工单状态和执行记录现算)。

## 文档服务

一棵目录树,把文件存好。

- 每个项目一棵树。文件格式不限,先只有 Markdown 能划选批注,其他格式整篇评论。
- 每改一次存一个新版本,旧版本可回看。
- 批注沿用 CYC-604 的格式(MRSF)和交互,只把存储从仓库旁边换到 cloud。
- **网页上写的批注怎么让 agent 去改**:它是一件异步的活,和 Loop 派的活走同一条路:cloud 记下来,有空的 daemon 领走,取一份工作副本给 agent,回合结束把新版本传回。不是实时对话,不需要 cloud 往 daemon 转发消息。agent 拿不到 cloud 的凭据。

## 第一阶段的先后

项目是共享底座:执行记录、文档、成员、网页访问都挂在项目 id 上。按 Expand → Migrate → Cutover 推进,每一步发出去都能用,`loop.json` 在所有消费方迁完之前继续有效。

1. **项目进 cloud。** gateway 的库里加项目、成员、仓库和 itsaplan 关联;itsaplan 的 key 只放在 cloud。桌面端从 cloud 读项目列表。Loop 启动时从 cloud 取项目,`loop.json` 里的项目保留作后备。
2. **Loop 的数据和接口上云。** Loop 搬到 cloud 运行,桌面端现在通过 socket 读的那些(看板、执行记录、Timeline、事件)改成登录后的 HTTP 接口。这一步要先做 daemon 主动连 cloud 的通道,Loop 不再依赖本机 `daemon.sock`。这是第一阶段最大的一块。
3. **切换。** 桌面端只读 cloud;删掉 `loop.json` 的项目段、Loop 的本机 socket 接口和 `daemons` 表。
4. **文档服务和 Artifacts 页。** 取代 Loop 自管的 `plans`、`plan_items`、`intents` 里的文档部分和 `notices`,取代"完整流程"放在工单里的四份文档,取代 CYC-604 的仓库存储。
5. **网页和手机。** 由 cloud 提供同一套页面,只看、评论、验收。此时去掉 AGENTS.md 里"独立 Web 端在 v1 范围外"。

`loop.json` 和项目配置现在的消费方(动第 1 步前再按代码和在研工单核一遍):`cloud/loop` 的 `config-file.ts`、`pipeline-cli.ts`、`runtime.ts`、`cli.ts`、`supervisor/`、`projects.ts`(给桌面端的项目列表),桌面端 `main/loop.ts`,以及 `docs/protocol.md` §17。

## 和 AGENTS.md 的关系

第一阶段只改一条:做到第 5 步时去掉"独立 Web 端在 v1 范围外"。"daemon 自己保存会话历史"不变,会话上云是第二阶段。

## 还没定的

- 网页上点 Timeline 的一段、或工单里的一次执行,会话内容还不在 cloud,显示什么:只显示执行记录和结论,还是提示"在桌面端打开"。
- 计划文档和它拆出的工单怎么互相指:工单正文里的链接够不够,还是要 itsaplan 的自定义字段。
- 有人直接在 itsaplan 里改了项目名字或成员时怎么办:倾向以 Cycle 为准,下次同步时覆盖回去,并记一条日志。
- 以用户身份做的 itsaplan 写操作(如工单评论)怎样落到对应成员名下。
