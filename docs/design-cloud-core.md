# 设计:以 cloud 为核心的顶层架构

状态:草稿。日期:2026-11-30。意图见 [intent-cloud-core.md](intent-cloud-core.md)。本文只定组成、归属和实体关系,不定接口和字段格式。

## 一条总原则

**工单归 itsaplan,其余都归 Cycle cloud。**

- **itsaplan 持有**:工单(带评论和状态)。它是工单的后端,只通过 API 访问。
- **Cycle cloud 持有**:项目和项目成员、文档(产物)、会话、执行记录(run)、机器。
- Cycle cloud 对工单只存引用(`projectKey`、工单 id),不复制内容;工单里只放指向文档的链接。同一样东西只有一个地方为准。

项目放在 Cycle,因为它是主线,以后的能力都围绕项目展开:文档、代码仓库、跑在哪些机器上、会话、执行记录、对项目的持续理解(项目模型),以及以后加的东西。

**项目和 itsaplan 保持同步,以 Cycle 为准**:在 Cycle 建项目,就在 itsaplan 建对应的项目;项目的名字和成员在 Cycle 里改,同步到 itsaplan。已有的 itsaplan 项目(比如 CYC)可以关联进来,关联后同样以 Cycle 为准。

## 组成

```
手机 PWA / 网页 ┐
桌面端 ─────────┼──▶ Cycle cloud(一个服务、一个库、对象存储) ──▶ itsaplan API(工单)
                │        │  ▲
                │        ▼  │ 会话同步、领活、取送文档
                └─────▶ 各台机器上的 daemon ──▶ agent(Codex、Claude、agy)
```

- **Cycle cloud**:现在的 `cloud/gateway` 和 `cloud/loop` 合成一个服务、一个库。登录、团队模型、项目、文档、会话、机器、Loop 的编排都在这里。文件和会话内容放对象存储(S3),库里放索引。
- **网页和 PWA**:由 Cycle cloud 提供,和桌面端共用 `packages/ui` 的界面组件。
- **daemon**:照常在每台机器上跑 agent、本地记 JSONL,同时把会话同步到 cloud,从 cloud 领 Loop 派的活,替 agent 取送要读写的文档。
- **itsaplan**:只通过它的 API 访问。

## 实体关系

```mermaid
erDiagram
  USER ||--o{ MACHINE : owns
  USER ||--o{ SESSION : starts
  PROJECT ||--|| ITSAPLAN_PROJECT : "synced to"
  PROJECT ||--o{ REPO : has
  PROJECT ||--o{ DOCUMENT : "tree of"
  PROJECT ||--o{ SESSION : "belongs to"
  PROJECT ||--o{ RUN : has
  ITSAPLAN_PROJECT ||--o{ TICKET : contains
  DOCUMENT ||--o{ DOCUMENT : "folder / parent"
  DOCUMENT ||--o{ VERSION : has
  DOCUMENT ||--o{ ANNOTATION : has
  DOCUMENT ||--o{ TICKET : "plan splits into"
  TICKET ||--o{ RUN : "executed by"
  RUN ||--o| DOCUMENT : "delivers artifact"
  RUN ||--o{ SESSION : "dev / qa / review"
  SESSION }o--o| DOCUMENT : "grows on"
  SESSION }o--o| TICKET : "grows on"
  SESSION }o--|| MACHINE : "runs on"
```

### Cycle cloud 里的实体

| 实体     | 是什么                                   | 关键内容                                                                                             |
| -------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| 用户     | 团队里的一个人                           | 邮箱、Authentik 的身份、角色(管理员或成员)                                                           |
| 项目     | 主线,人打开 Cycle 看到的第一样东西       | 名字、成员、对应的 itsaplan 项目(一对一,同步过去)、代码仓库                                          |
| 代码仓库 | 项目的代码在哪                           | GitHub 或 GitLab、地址、默认分支                                                                     |
| 文档     | 项目目录树上的一个节点:文件夹或文件      | 名字、父节点、格式、种类和状态(见下一节)                                                             |
| 版本     | 文档的一次内容                           | 第几版、谁写的(人或哪个会话)、对象存储里的位置                                                       |
| 批注     | 人对文档某一段的问或改,以及 agent 的回复 | 锚在哪个版本的哪段文字、问还是改、是否已解决                                                         |
| 机器     | 一台跑 daemon 的电脑或服务器(幕后)       | 属于谁、能跑哪些 agent、最后在线时间                                                                 |
| 会话     | 一段对话                                 | 属于哪个项目、跑在哪台机器、谁开的或哪次 run 开的、用的 agent 和模型、挂在哪份文档或哪张工单上(可空) |
| 执行记录 | Loop 对一张工单的一次执行(幕后)          | 哪张工单、状态、交付的 PR 或 MR、交回的产物文档                                                      |

会话的完整内容(JSONL)放对象存储,库里只放索引和同步到哪一条。

### itsaplan 里的实体

| 实体 | 是什么                 | 说明                                                      |
| ---- | ---------------------- | --------------------------------------------------------- |
| 工单 | 一个能被人验收的小闭环 | 由计划文档拆出;状态列沿用 itsaplan;正文里放指向文档的链接 |
| 成员 | itsaplan 项目的成员    | 由 Cycle 同步过去,和 Cycle 的用户按邮箱对应               |

### 不建表的东西

- **团队**:一个 Cycle cloud 部署就是一个团队,不单独建表。等真有第二个团队再加。
- **验收**:是在产物文档上做的动作(通过、调整、退回),记成文档状态,加一条批注。
- **"等你处理"**:从文档状态、工单状态和执行记录现算出来。
- **项目的访问权限**:由 Cycle 项目的成员决定,同步到 itsaplan 项目,两边是同一份名单。

## 文档服务

文档服务要轻:**一棵目录树,把文件存好**。

- **目录树**:每个项目一棵。节点是文件夹或文件。Epic 到 Feature 的层级用目录或父子关系表达,不另造概念。
- **任何格式**:文件放对象存储,格式不受限(Markdown、HTML 报告、图片、视频等)。以后加格式,只是加一种渲染方式,存储不变。
- **种类和状态**:意图、计划、调研、产物都是"文档",靠种类区分;状态是草稿、已确认、待验收、已验收。
- **版本**:每改一次存一个新版本,旧版本保留、可回看。
- **批注**:沿用 CYC-604 的批注格式(MRSF),从放在 git 仓库里改成放在 cloud 上该文档旁边。CYC-604 的阅读、划选对回源文字、回合结束写回都保留,换掉的只是存储这一层;它的验证笔记本来就要求把存储隔离在接口后面。批注先只支持 Markdown,其他格式先只能整篇评论。
- **agent 怎么改文档**:daemon 从 cloud 取一份到本地工作副本给 agent,回合结束后作为新版本传回。agent 不直接访问对象存储,也拿不到 cloud 的凭据。
- **和仓库的关系**:人确认的定稿,需要时可以另外落一份到仓库(比如 `docs/`),但以 cloud 为准。

## 身份

Cycle 和 itsaplan 都用 Authentik 登录,按**邮箱**对应同一个人。Cycle cloud 用服务自己的凭据访问 itsaplan API;以用户身份做的写操作(如工单评论)怎样落到对应成员名下,在实现时定。

## 合并与取代

- `cloud/gateway` 和 `cloud/loop` 合成一个服务,一个库。
- Loop 里的 `daemons` 表由"机器"取代。
- Loop 里自己管的计划、意图、Notice(`plans`、`plan_items`、`intents` 里的文档部分、`notices`)由文档服务和现算的"等你处理"取代。到对应那一步时逐张核对,取代了就删。
- Loop "完整流程"放在工单里的 Intent/Spec/Design/Plan 文档,由文档服务取代。
- CYC-604 的仓库 sidecar 存储由文档服务取代;[intent-artifacts.md](intent-artifacts.md) 里"文档和批注的内容只在仓库里,不上 cloud"一条被本文取代。
- 桌面端的会话列表从"按机器、按文件夹"改为"按项目"。

## 和 AGENTS.md 的关系

做到对应的步骤时要改两条:"daemon 自己保存会话历史"改成"daemon 本地记录并同步到 cloud";"独立 Web 端在 v1 范围外"去掉。

## 还没定的

- 计划文档和它拆出的工单怎么互相指:工单正文里的链接够不够,还是要 itsaplan 的自定义字段。
- 会话里的密钥、token 在上传前怎么去掉。
- 有人直接在 itsaplan 里改了项目名字或成员时怎么办:我倾向以 Cycle 为准,下次同步时覆盖回去,并记一条日志。
