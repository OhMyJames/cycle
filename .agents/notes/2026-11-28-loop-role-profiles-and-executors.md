# Agent Note: Loop 的角色由 Loop 定义(Role Profile),多台机器的 daemon 作为 Executor 只提供能力，按角色名额调度

Status: accepted
Date: 2026-11-28
Basis: 2026-11-28 与用户的架构讨论(本会话)：用户提出多台机器的 agent 注册进 Loop、agent 要有标准定义、并发从"按工单"改成"按各角色 agent 数量"(例:5 个 coder、3 个 QA、3 个 reviewer),给出一张"多个 daemon register/heartbeat 到 Loop Engine"的图，并在讨论(含对这张图的修改建议、环境变量分工、Profile 格式)之后回复"同意",要求在本会话里完成。对照的现状代码:`cloud/loop/src/loop.ts`(`workerSpecs`)、`engine/engine.ts`(`#drive`)、`ports/sessions.ts`(`DaemonSessions`、`READ_ONLY_ROLES`)、`config-file.ts`(`devAgent`/`qaAgent`/`reviewAgent`)、`types.ts`(`SessionRole`)、`env.ts`;`docs/protocol.md` §6"环境"。Codex 的验证见下文"证据"。

## Problem

- **没有统一的角色定义。** 一个角色由什么组成，散在五处：`SessionRole` 枚举、`loop.json` 里只覆盖三个角色的 `*Agent`/`*Model`/`*Effort`、`READ_ONLY_ROLES`、`prompts/` 里的模板字符串，以及各流程自己挑 agent(research 和 graph_planner 直接用 `devAgent`)。加一个角色要改核心代码。[每个需求一张多角色流程图](2026-11-28-loop-runs-one-role-graph-per-requirement.md)要求"角色映射到配置好 skills 和 MCP 的 Agent",这一层不存在。
- **并发单位是工单。** `--workers N` 把同一个 `step` 复制 N 份；一个 worker 认领一个工单后在 `#drive` 里同步跑完所有阶段，等 CI 时也占着。按角色设名额在这个结构里起不了作用。
- **只连一个 daemon。** `DaemonSessions` 只连本机一个 unix socket,无法把 session 派到多台机器。
- 多台机器以后，环境变量和凭据归谁维护没有约定。

## Decision

### 1. 角色由 Loop 定义,daemon 不绑定角色

- **Role Profile** 是角色的唯一定义，属于 Loop,不属于某台机器。
- 每台机器上的 daemon 作为 **Executor** 只报告能力：装了哪些 agent(harness)、能同时跑几个 session、有哪些仓库的 worktree、特殊能力(如浏览器)。
- "5 个 coder"是 Loop 侧的角色名额，不固定在某台机器上。

用户最初的图把 Role A/B/C 画在各个 daemon 上。agent 提出上面的分工，用户没有单独回应这一点，而是对包含它的整体方案回复了"同意"。

**状态：只是决定，未实现。**

### 2. 环境变量按四类分工

| 类别                                              | 归谁维护                                                    | Loop 下发什么                                                     |
| ------------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------- |
| 机器基础环境(PATH、工具链、缓存)                  | Executor 机器自己(镜像或部署脚本)                           | 不下发；Executor 注册时报版本和能力                               |
| agent 登录和计费(账号登录、provider key)          | 各台 daemon 自己的 `config.json` 和 agent 设置              | 不下发，只说用哪个 harness 和模型                                 |
| 任务需要的项目变量                                | 普通变量由 Loop 管;密钥的值在 Executor 本机的 `secrets.env` | 普通变量连名带值;密钥只下发名字(沿用 `docs/protocol.md` §6"环境") |
| 交付凭据(`GH_TOKEN`、itsaplan key、push 用的 SSH) | 只在 Loop                                                   | 永不下发                                                          |

由此得到两条要求:

- Executor 不 push。Loop 用自己连 Executor 的 SSH 身份把 commit 拉回 `delivery.git`,沿用 [delivery repo 与干净环境](2026-11-27-loop-delivery-repo-and-clean-env.md) 的做法。
- 验证命令跟着 worktree 搬到 Executor 上运行。`verifyEnv` 一类拼环境的逻辑在 Executor 侧执行，Loop 只下发隔离要求。

**状态：只是决定，未实现。**

### 3. Role Profile 的格式：Markdown 文件加 YAML 头

**位置**:`cloud/loop/roles/<id>.md`,一个角色一个文件。

**头部**:用 zod 严格校验(`.strict()`),只接受 Loop 实际用到的字段，未知字段让启动失败。第一版字段：

- `id`:等于文件名。
- `description`。
- `produces`:结论格式的 id,由 Loop 代码解析。目前只有 `review-verdict`。
- `access`:`readonly` 或 `write`。
- `agent`:`harness`(daemon 的 agent id),可选 `model`、`effort`。
- `plugins`(可选，后加):这个角色的会话加载的会话插件名字，见 [会话插件](2026-11-28-loop-skills-are-session-plugins.md)。

`cloud/loop/roles/` 不经 biome 格式化(`biome.json` 排除，同 plugin 里的 skills)。2026-11-28 实测 `biome check --write` 不把头部识别为 front matter:会在开头的 `---` 后加空行，并把缩进的 YAML 子项压平，嵌套字段因此失效。用户选择排除这个目录，而不是让格式迁就 biome。

**正文**:角色的常驻指令。

**不放进 Profile 的内容:**

- 每次任务的输入(工单、diff、验收条件)：作为节点输入由代码拼入。
- 结论格式和解析：放在代码里，比如 `<review>` 块、三种结论的含义、"What I checked"。理由：改 Profile 能改角色怎么做，不能改 Loop 怎么对待它的结论。
- 返工规则：归流程图。
- 角色名额：归部署配置。
- 凭据的值：在 Executor 本机。
- 命令白名单的具体形态：`policy.ts` 按 `access` 选用。

**权限检查**:每个流程步骤声明它要的结论格式和权限(`RoleNeeds`),对不上就拒绝启动。只读仍由权限模式、命令策略和工作区快照在代码里执行;`access` 只能被校验，不能放宽它们。

**合并下限**:`cloud/loop/roles/` 加入 [path floor](2026-11-27-loop-path-floor.md)。理由:Profile 的正文就是评审员的指令，不该由评审员自己放行对它的修改。覆盖范围只是指令文本，和 `REVIEW.md` 在 floor 里、`flows/dev/review.ts` 不在是同一个程度。读取和权限检查(`src/roles.ts`)、结论格式(`src/prompts/review.ts`)、传入指令的地方(`flows/dev/review.ts`)都不在 floor 里。把 `checkRole` 移进 `guard/` 是可以考虑的后续改动，未做。全部角色迁移后，9 个角色的常驻指令都在 floor 里：调整开发、QA、规划任一角色措辞的 PR 都要人合并;`src/prompts/` 里的任务输入和结论格式仍不在 floor 里。

**不从被开发的仓库读 Profile**:那里的内容由 agent 和 PR 带入。

**状态：已实现。** 2026-11-28 先迁了 reviewer 作为样例，同日把其余 8 个 `SessionRole` 都迁了过来(`roles/` 下 9 个文件，`src/roles.ts` 的 `ROLES` 表，所有建会话的地方经 `sessionAgent` 取 agent)。loop.json 的 `devAgent`/`qaAgent`/`reviewAgent` 及对应的 model、effort 仍按原来的分组覆盖 Profile。

### 4. 原生 subagent 格式只作为翻译的目标，不作为定义的来源

建 session 时由各家适配层把 Role Profile 翻译成原生形式:

- **Claude**:SDK(0.3.331)的 `agents` 加 `agent` 选项，主线程直接用这个身份。
- **agy**:`--agent`。按官方文档支持，未实测。
- **Codex**:0.171.0 没有让主线程以自定义 agent 运行的入口，翻译成 `thread/start` 的 `config` 层，或 `developerInstructions`/`model`/`sandbox` 参数。

**状态**:翻译适配层未实现。各角色仍经现有 L1 字段(agent、model、effort、prompt)运行。

### 5. 调度单位从工单换成可以执行的节点，按角色名额派活

前提是 11-28 决定里的"登记等待、释放 worker"先实现。之后：

- 调度器取一个依赖已满足的节点。
- 先看角色名额，再看 Executor 容量和亲和性。可写节点尽量回到原机器，自测失败也要回到原 session。
- 另设同时在做的需求个数上限(WIP),派活时优先处理已开始的需求。

**状态：只是决定，未实现。**

### 未定

**Executor 和 Loop 之间由哪一方发起连接，用户尚未选择。** 两种做法:

- Executor 主动连 Loop 注册并领活。需要新的入口和认证:`loop/*` 目前不对公网开放,`actor` 是自报的，没有认证。
- Loop 经 SSH 连各台 daemon。沿用 L1 协议和"远程走 SSH 隧道"的约定，新加机器要在 Loop 侧登记。

### 计划中、未实现

- 部署方在 Loop 配置目录放同名 Profile 覆盖默认角色。这次没做，原因有两个：一是它是一个同一 OS 用户可写、又能控制评审指令的位置，属于安全边界的改动，应单独决定；二是默认路径在 `~/.cycle` 下，测试隔离要另外设计。
- 每次开 session 时记录 Profile 内容的哈希，让结论能对应到当时的定义。
- Profile 中的 `mcpServers`、`env`、`requires`、`limits`、`readRoots`、`overrides.<harness>`,以及把 `harness`/`model`/`effort` 改成按优先顺序排列的候选列表。都等到对应能力接上时，再连同代码一起加进 schema。

## 证据:Codex 0.171.0 不能让主线程以自定义 agent 运行

2026-11-28 实测。用锁定的二进制，配一个临时 `CODEX_HOME`,接本地假模型服务，不用真实的 `~/.codex` 和凭据:

- 在 `agents/reviewer.toml` 写好自定义 agent 后，它只作为可派生的子角色出现在工具说明里。
- `thread/start` 的 config 传 `agent_type` 或 `agent_role` 被忽略。
- 传 `profile` 报错:legacy profile 已不支持。
- `--profile` 不能用于 `app-server`。
- 生成的 app-server 协议里,`agentRole` 只出现在派生出来的子 thread 上。
- 把同样的键(`developer_instructions`、`model`)放进 `thread/start` 的 `config`,或用 `developerInstructions`/`model` 参数，都生效。
- 未证明 `sandbox_mode` 经这条路生效：对照组本来就是只读。

## Alternatives considered

- **直接用三家原生 subagent 文件(`.claude/agents/*.md`、`.agents/agents/*.md`、`.codex/agents/*.toml`)作为角色定义。** 放弃。三家格式和字段含义不同(工具名、权限字段各异)。Codex 0.171.0 不能让主线程以自定义 agent 身份运行(见证据)。原生文件从被开发的仓库里自动读取，dev 节点改一下文件就能改下一轮评审员的指令和权限。
- **角色绑定在各个 daemon 上**(用户最初的图)。改为 Executor 只报能力。理由：角色固定在机器上就成了静态分配，一台机器的 coder 空着、另一台排不上队;而且 daemon 上本来没有常驻的角色进程，角色只在开 session 时实例化。
- **由 Loop 集中下发密钥的值给各台 Executor。** 放弃。Loop 和 Executor 之间的通道、Loop 本身都会成为所有密钥汇聚的地方，又和 Loop 手里的交付凭据混在一起。多台机器的 `secrets.env` 用部署工具或云厂商的密钥服务分发。
- **只把 `--workers N` 换成按角色的数量，不改调度单位。** 放弃。worker 从认领到交付一直占着一个工单，包括等 CI 的时间，角色名额管不住它。

## Consequences

- 加一个角色或调整角色的指令和 agent,只改 `cloud/loop/roles/` 里的文件。因为这个目录在 floor 里，这类改动一律由人合并。
- 迁移改变了 prompt 的顺序：角色的常驻指南(QA 的"先查证再判断"、code-review 和对抗式审查，shape 的规则、两个 QA 的检查项、调研的"How to work"、triage 的优先级说明)原来在任务输入之后，现在在最前面;任务输入之后只剩"What I checked"和结论格式。QA 的 diff 最长 12 万字符，指南离结论更远，长上下文下遵循程度可能变化，未验证。需要时可以在代码里、结论格式之前加一句提醒。
- 开发被接替时，如果当时在处理冲突，新会话的第一条消息现在也以 `dev.md` 的正文开头(原来只有冲突说明)。
- `Config` 多了 `roles`(每个角色的 Profile);`devAgent`/`qaAgent`/`reviewAgent` 从带默认值 `claude` 改为可选，只表示"loop.json 写了"。默认的 agent 改为取各 Profile 的 `agent.harness`(目前都是 `claude`,行为不变)。
- reviewer 的 prompt 有几处改动：开头一句里的 PR 链接和工单号拆成单独一行，放在指令之后;"先查证再判断"一句移到任务输入之前，其中"the diff above"改为"the diff",原句后半的"choose exactly ONE of the three decisions"留在代码里，成为结论格式的开头。其余文字不变。其余角色迁移时同样处理：开头带工单号的身份句改为不带工单号的一句(在 Profile 里)加一行"Your work item: …"(在代码里);QA 里两处"above"(diff、base)改为不指位置。开发的四种首回合(新开、接替、Task Node、Task Node 接替)原来各自写一遍"在当前 worktree 工作、先读 AGENTS.md、commit 不 push",现在统一为 `dev.md` 的同一段：接替时也多了"包括它指向的笔记"一句,Task Node 的"交付等所有节点和整单 QA 通过后"保留为单独一条。
- loop.json 指定的 agent 和 Profile 的不同时，不再使用 Profile 里的 `model`/`effort`(它们是另一个 agent 的模型)。
- 多 Executor、调度、环境分工都未实现、未验证。
- 合并 main 时加了 CYC-486 的 `operator` 角色(`operator.md`,结论格式 `diagnosis`,沿用 loop.json 的 `qa*` 字段)。同一批合进来的 CYC-545 设计工单的 `designBrief` 和执行图里调研节点的 `nodeResearchBrief` 还把常驻指令写在代码里，没有迁成 Role Profile;设计会话以 `research` 角色运行，所以也会加载 `cycle-research` 插件。评审改成了共用的 `flows/review/index.ts`(也评审人开的 PR):评审员指令照样来自 `reviewer.md`,其中"和工单的意思一致"改为"和它要做的事(工单，或 PR 自己的说明)一致"。

## Related

- [2026-11-28-loop-skills-are-session-plugins](2026-11-28-loop-skills-are-session-plugins.md):Profile 的 `plugins` 字段，角色用的 skill 只加载进那个会话。

- [2026-11-28-loop-runs-one-role-graph-per-requirement](2026-11-28-loop-runs-one-role-graph-per-requirement.md):本笔记给出它所说的"角色映射到 Agent"那一层，并依赖它的"等待时释放 worker"来做按角色调度。
- [2026-11-28-loop-on-a-host-takes-webhooks-and-merges-any-pr](2026-11-28-loop-on-a-host-takes-webhooks-and-merges-any-pr.md):Loop 在独立主机上，同机 daemon 是第一个 Executor。
- [2026-11-27-loop-delivery-repo-and-clean-env](2026-11-27-loop-delivery-repo-and-clean-env.md):交付凭据只在 Loop、验证用临时 HOME,本笔记把它们延伸到多机器。
- [2026-11-27-loop-path-floor](2026-11-27-loop-path-floor.md):`cloud/loop/roles/` 加入 floor。
- [2026-11-24-keep-agents-from-reading-secrets-env](2026-11-24-keep-agents-from-reading-secrets-env.md):Executor 本机的 `secrets.env` 沿用这里的保护。
