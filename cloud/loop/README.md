# loop

自动化闭环（CYC-318 / CYC-331 / CYC-332）：从 itsaplan 的 Todo 列取一张带 `auto` 标签的 Feature/Bug 叶子工单（无子任务；开启后也取 Research 工单，见「调研工单」），在 Cycle 里开 Dev 会话（独立 worktree），由代码跑验证，再开独立 QA 会话审查，通过后推分支、开带 `Closes CYC-<num>` 的 PR，等待 `check`、`browser`、`integration` 三项 CI 跑完；任一 CI 为红则拉取失败日志打回 Dev 修复并重推同一分支（重试超限则 Blocked）；CI 全绿后启动独立只读评审会话按根目录 `REVIEW.md` 评审，必须给出三种结论之一并写成 PR 评论：合并（`merge`，且 CI 全绿时开启 GitHub 自动合并 squash）、拒绝（`reject`，带评审意见打回 Dev 修改并重跑 CI 与评审，超修复轮数上限则升级给人）、升级给人（`escalate`，不开自动合并并将工单移入 In Review）；若评审会话失败、超时、异常结束、输出无法解析或通过未写检查清单，先重试（有次数上限），重试用完仍无结论才升级给人并写明这是评审系统故障而非代码问题。

## 运行

Loop 没有单独的进程：它内嵌在 `cloud/gateway` 里（CYC-595），一个 gateway 跑所有 Project。原来的 `cli.ts`、`pipeline-cli.ts`、守护进程 `supervisor/` 和本机 `loop.sock` 已随 CYC-610 删除。

- **Project**：存在 gateway 的库里，管理员通过 `/gateway/mcp` 的 `create_project`、`update_project` 等管理，改动立即生效（见 `packages/protocol/src/loop.ts` 和 `deploy/gateway/RUNBOOK.md`）。一个 Project 的配置 = 身份（itsaplan 项目 key 和 key、仓库地址、类型、默认分支、GitLab 令牌）+ `settings`；`settings` 的字段和原来 `loop.json` 条目一样，由 `config-file.ts` 的 `ProjectSettingsSchema` 和 `parseConfigFile` 校验，写错字段名会被拒绝。
- **执行**：Loop 只在 `"daemon"` 模式下工作，经 `WSS /gateway/loop/executor` 把会话和 worktree 操作交给外连的 daemon（CYC-594、CYC-595）。
- **统计**：自主完成率等在 `loop/stats/get`，桌面端的 Loop 页面里看。
- **全局并发**：gateway 数据目录下 `loop/loop.json` 只剩一个可选的 `maxConcurrent`。

`settings` 的可选字段：`autoLabel`（默认 `auto`）、`featureType`、`bugType`（默认 `Feature`、`Bug`，按名字在 `get_project` 里找类型 id）、`devAgent`、`qaAgent`、`reviewAgent`，`devModel`、`qaModel`、`reviewModel`，`devEffort`、`qaEffort`、`reviewEffort`（都可选，非空字符串）：写了就覆盖一组角色的角色定义（见下面的"角色定义"），没写就用角色定义里的；模型和思考强度随 `session/new` 一起给出，会话从一开始就在这个模型上（团队模型 `team/<id>` 开局后不能再换供应方）。`daemonUpdateHoldMinutes`（CYC-561，默认 10，范围 0–60 的整数，0 表示不等）：daemon 下载好新版本、等空闲再切换时，Loop 最多这么多分钟不领新单。`workers`（正整数，可选）：该 Project 的 worker 数，默认 1。`tuning` 每一步前重读，改了不用重建；其他字段改了，Project 在手头这一步做完后按新配置重建。

接入非 bun 仓库（如 Python）和 GitLab 时用到的字段，不写都保持原行为：

- `verification`：这个 Project 自己的验证命令，替代 bun 的规则。`install`（装依赖的 argv，不写就不装）、`gate`（替代 `bun run check` 的门禁，按序跑，任一失败即停；整单验证和修补节点也用它）、`allow`（验收命令允许的形状：`argv` 前缀加 `rest`，`none` 不带参数、`paths` 仓库内路径、`pytest-nodes` 仓库内路径或 `路径::用例`；`evidence: "pytest"` 要求输出里有通过的用例，全跳过或读不到汇总行判失败）、`guide`（写单指引，替代 bun 的界面验收说明）。环境变量（如 uv 的镜像源）不在这里写，由执行机主人写在 daemon 的 `executor.env`。`sh`、`bash`、`env`、`python -c` 这类能跑任意命令的形状会被拒。Dev 跑这些命令不用人批准，QA 不放行。执行机要在 daemon 的 `executor.verifyPrograms` 里放行对应程序（见 `deploy/gateway/RUNBOOK.md`），没放行时 run 进 Blocked 并写明要加哪个。
- `repo.autoMerge`：`false` 时评审通过也不合并，工单移到 In Review 等人合并。不写为 `true`；新建 GitLab Project 必须写明。
- `delivery.moveToDoneOnMerge`：`true` 时 In Review 里的工单在它的 PR/MR 合并后由 Loop 移到 Done（MR 关闭未合并则留在原处，记一次 `pr_closed_unmerged`）。默认关。
- `graphFromIssueBody`：`true` 时读工单正文「## 执行图」里的 json 执行图，按 Plan 文档的规则校验后照写的跑，不再自己规划；正文改了图，放回 Todo 后按新图继续。默认关。
- `.gitlab-ci.yml` 和 `.github/` 一样在路径底线里：改到它的 PR/MR 由人合并。

## 角色定义（Role Profile）

一个角色一个文件，放在 `cloud/loop/roles/<id>.md`：YAML 头加正文，读取和校验在 `src/roles.ts`。每个会话角色（`SessionRole`）都有一个，对应关系、各自要交的结论和权限写在 `src/roles.ts` 的 `ROLES` 里：

| 会话角色        | 文件               | 交出（`produces`） | 权限       | `settings` 里覆盖它的字段 |
| --------------- | ------------------ | ------------------ | ---------- | ------------------------- |
| `dev`           | `dev.md`           | `progress`         | `write`    | `dev*`                    |
| `graph_planner` | `graph-planner.md` | `task-graph`       | `readonly` | `dev*`                    |
| `research`      | `researcher.md`    | `research-report`  | `readonly` | `dev*`                    |
| `triage`        | `triage.md`        | `triage`           | `readonly` | `dev*`                    |
| `shape`         | `shaper.md`        | `shape`            | `readonly` | `dev*`                    |
| `qa`            | `qa.md`            | `verdict`          | `readonly` | `qa*`                     |
| `research_qa`   | `research-qa.md`   | `verdict`          | `readonly` | `qa*`                     |
| `shape_qa`      | `shape-qa.md`      | `verdict`          | `readonly` | `qa*`                     |
| `review`        | `reviewer.md`      | `review-verdict`   | `readonly` | `review*`                 |
| `operator`      | `operator.md`      | `diagnosis`        | `readonly` | `qa*`                     |

- 头部字段只有这些，多写一个字段、少写必填字段或值不合法都会让 Loop 启动失败：`id`（等于文件名）、`description`、`produces`（这个角色交出的结论格式，Loop 的代码按它解析，取值见上表）、`access`（`readonly` 或 `write`）、`agent`（必填 `harness`，默认 agent id；再按 agent id 写 `<agent>: { model, effort }`，两项都可选、非空字符串，子项多写字段或不是对象都会启动失败；例如 `dev.md` 写 `harness: agy`、`agy: {model: gemini-4-neon, effort: medium}`、`claude: {model: sonnet, effort: high}`），以及可选的 `plugins`（下一条）。这个目录不经 biome 格式化（`biome.json` 里排除了），因为 biome 会把头部里缩进的 YAML 压平。
- 正文是角色的常驻指令。每次任务的输入（工单、diff、验收条件、CI）和结论格式（`<review>` 块、三种结论的含义、"What I checked"）由代码追加，不写在这里：改角色定义能改一个角色怎么做，不能改 Loop 怎么对待它的结论。一个会话的第一条消息以角色定义的正文开头（开发会话被接替时的新会话也是）；同一会话里后面的回合（修复、继续、冲突）不再重复。
- 每个步骤声明它要的结论格式和权限；角色定义对不上（例如给评审写成 `access: write`，或给开发写成 `readonly`）时 Loop 拒绝启动。只读仍由权限模式、命令策略和工作区快照在代码里执行，`access` 不能放宽它们。
- `settings` 的 `devAgent` 等字段按上表的组覆盖角色定义（和有角色定义之前覆盖的角色相同）。生效的 agent 是 `settings` 的 `*Agent`，没写就是 `harness`。`model` 优先级：`settings` 的 `*Model` > 角色定义里该生效 agent 的 `model` > 不设（沿用 daemon 默认）；`effort` 同理。`settings` 切到角色定义里没配置的 agent 时，不带别的 agent 的 `model`、`effort`（它们是那个 agent 的模型），只用 `settings` 写的。默认分层：`dev` 默认 `agy`（`gemini-4-neon`/`medium`，切 `claude` 时为 `sonnet`/`high`）；`reviewer` 固定 `claude` 的 `opus`/`high`；`triage` 固定 `claude` 的 `sonnet`/`low`；`researcher` 固定 `claude` 的 `sonnet`/`high`；`qa`、`graph-planner`、`shaper`、`shape-qa`、`research-qa`、`operator` 固定 `claude` 的 `sonnet`/`medium`。
- 单张工单指定的 Agent（`loop/ticket/agent/set`）只覆盖单工单的开发类步骤（`dev`、`research`、`graph_planner`、`shape`），且使用该角色定义里对应 agent 的默认 `model`/`effort`（不沿用项目的 `devModel`/`devEffort`）。分诊（`triage`）是批量处理多张 Backlog 工单的会话，始终按项目设置运行、不跟随单张工单的 Agent；`qa*` 与 `review` 组同样按项目设置运行。
- `plugins`：这个角色的会话要加载的会话插件名字，插件放在 `packages/clawdot-plugins/session-plugins/`。建会话时 Loop 把名字放进 `_meta["cycle/plugins"]`，daemon 只在这个会话里加载（`@cycle/protocol` 的会话插件 `_meta`），不影响项目和人自己的 skill。规则放在 skill 里按需加载：`dev` 用 `cycle-dev`（skill `dev`，含红绿 TDD、爆炸半径约束、绿灯后精简与卫生自检、仓库红线），`researcher` 和 `research-qa` 用 `cycle-research`（skill `research`），`shaper` 和 `shape-qa` 用 `cycle-shape`（skill `shape`）。正文里要写明让角色去用这个 skill。daemon 没有这个插件，或 agent 不能加载时，会话建不起来，Loop 不会让角色缺了 skill 就开工。
- `cloud/loop/roles/` 和 `packages/clawdot-plugins/session-plugins/` 在合并下限（path floor）里：改角色指令或它们用的 skill 的 PR 一律由人合并。读取和检查它的 `src/roles.ts` 不在里面。
- 卫生预检与 `filesHint` 范围对账（`src/graph.ts`、`src/flows/dev/index.ts`）：整单验证在跑测试层前先确定性拦截误提交的备份/编辑器/系统残留文件（`*.<ext>-e`、`*.orig`、`*.rej`、`*.bak`、`*.swp`、`*.swo`、`*~`、`.DS_Store`、`Thumbs.db`），直接退回当前 Dev 会话清理；若执行图节点声明了 `filesHint`，QA 与独立 PR 评审的提示会自动附上超出 `filesHint` 范围的改动文件清单，便于重点排查范围蔓延与无关改动。

## 单库存储与导入（`loop.db`）

Loop 统一使用 SQLite WAL 单库 `<loopDir>/loop.db`（不再使用早期的 `runs/*.json`、`events.jsonl`、`plans/*.json` 或 `loop.lock` 文件目录）。多 Project 共用同一个 `loop.db`（按 `project_key` 列与前缀隔离），若需把早期单机独立 `loop.db` 迁入云端共享库，管理员通过 `import_project_db`（`src/db/import-project.ts`）在一个事务里重写主键偏移、剥离旧机器 worktree/会话绑定并逐表校验后写入。

## 冲突处理（CYC-411）

PR 与 main 冲突时，Loop 自己处理，每个工单最多处理 1 次：

- 触发点：等 CI 时读到冲突；开启自动合并后等合并时读到冲突。两处都先把 main 合并进分支（不 rebase、不强推）；干净就继续验证、QA、推送；真有冲突就交给原 Dev 会话解决，按仓库状态判定是否解决。
- 处理任何冲突之前，先读 PR 是否开着自动合并（`gh pr view --json autoMergeRequest`），开着就关（`gh pr merge <pr> --disable-auto`）。原因：GitHub 文档说，有写权限的人往开了自动合并的 PR 推送，自动合并不会被关掉；Loop 的 token 有写权限，不先关，解决冲突的提交会在 CI 变绿后绕过重新评审直接合并。因 `merge_timeout` 转 Blocked 后被人放回的工单自动合并可能仍开着，所以每个触发点都检查。
- 之后重新等 CI、重新评审；评审再次为 merge 才重新开启自动合并，确认合并后才记 `delivered`。
- 转 Blocked 的条件：读不到或关不掉自动合并（不推送）；已处理过 1 次又冲突（原因写明冲突文件和次数）；合并、解决失败。
- PR 描述的提交列表不列合并提交（`git log --no-merges`）。

## 调参（tuning，CYC-441）

每个 Project 可选写一个 `tuning` 对象，字段都可不写，不写就用默认值；单位写在字段名里。

| 字段                                                                                                         | 默认       | 范围   |
| ------------------------------------------------------------------------------------------------------------ | ---------- | ------ |
| `intervalSeconds`（空闲时查 Todo 的间隔）                                                                    | 60         | 1–3600 |
| `maxCriteria`                                                                                                | 12         | 1–20   |
| `maxFixRounds`（Dev / Research / 规划节点共用；CI 重试单独受 `maxCiRetries` 上限控制）                       | 5          | 1–10   |
| `warnFixRounds`（Dev / Research 第几轮修复失败时提醒而不中断；0 关闭，`>= maxFixRounds` 不提醒；规划不提醒） | 3          | 0–10   |
| `maxCiRetries`                                                                                               | 2          | 0–10   |
| `maxReviewRetries`                                                                                           | 2          | 0–10   |
| `maxInterruptRetries`                                                                                        | 3          | 0–10   |
| `maxQaRetries`                                                                                               | 2          | 0–10   |
| `maxNetworkRetries`                                                                                          | 3          | 0–10   |
| `networkRetryDelaysSeconds`（数组，1–10 项，每项 1–600）                                                     | 10, 30, 60 | —      |
| `ciPollIntervalSeconds`（等 CI 检查器的间隔）                                                                | 30         | 5–600  |
| `ciTimeoutMinutes`                                                                                           | 30         | 1–240  |
| `mergePollIntervalSeconds`                                                                                   | 30         | 5–600  |
| `mergeTimeoutMinutes`                                                                                        | 10         | 1–240  |
| `turnTimeoutMinutes`                                                                                         | 30         | 1–240  |
| `commandTimeoutMinutes`                                                                                      | 20         | 1–240  |
| `trackerTimeoutSeconds`（itsaplan 每个请求的超时）                                                           | 30         | 5–120  |
| `releaseNodeModules`（布尔，见下）                                                                           | false      | —      |
| `blockedReminderDays`（Blocked 多少天后提醒，0 为关闭）                                                      | 7          | 0–365  |
| `permissionNoticeMinutes`（会话等人批准多少分钟后在工单留言，0 为关闭，见下）                                | 0          | 0–1440 |

**`permissionNoticeMinutes`**：大于 0 时，run 的会话等人批准满这么多分钟仍没人回，Loop 在工单留一条评论（阶段、会话种类、请求标题前 3 行、去桌面端允许或拒绝），记 `permission_noticed` 事件；Loop 继续等，不替人回答。一段连续等批只留一次，会话的请求全部答完后下次重新计时。计时在进程内，Loop 重启后正在等的那次不再提醒。

除 `networkRetryDelaysSeconds`（整数数组）和 `releaseNodeModules`（布尔）外全部是整数。超出范围、类型不对、或写了表里没有的字段（如 `ciChecks`，不开放），整份 `tuning` 都不用，错误里写明字段名。

**`releaseNodeModules`（CYC-450）**：默认关。打开后，进入等 CI 时删除该 worktree 里被 git 忽略、名为 `node_modules` 的目录（约 1.4G），写事件 `node_modules_released`。只有 worktree 没有未提交改动时才删，否则写 `node_modules_kept`（带原因，每个 run、每轮 CI、每种原因只写一次）并保留；删除只用 `rm -rf` 删这些目录，不碰其他文件；`rm` 失败写 `node_modules_release_failed`，run 照常继续，但已记为「已释放」，下次进入 Dev 或 verify 前会重装。只在等 CI 时释放，不在开启自动合并后的等合并阶段再释放：CI 前已经释放过，那一步只在上次没释放成功时才有用，不值得让已开启自动合并的 review 步骤冒失败的风险。回到 Dev 或进入 verify 前先 `bun install`（写 `node_modules_restored`），安装失败走现有 Blocked 路径。例外：Dev 处理合并冲突那一轮不先装（冲突中的 `package.json` 或 `bun.lock` 会让安装失败或改写锁文件），冲突简报会告诉 Dev 依赖未安装，解决清单文件后自己 `bun install`；之后进 verify 时仍会按记录重装。等 CI 的阶段不跑依赖本地 `node_modules` 的命令；独立评审会话只读，`REVIEW.md` 不要求它跑 `bun`。

- 启动时 `tuning` 不合法：报错并以退出码 2 退出。
- 运行中：每次 `step()` 开始、领单之前从 gateway 的库里重新读一次本 Project 的 `tuning`，不用重建。合法就用新值；不合法或读不到，沿用上次的值，打一行日志（同一个问题只打一次），Loop 不停。
- 一张单从领到交付用领单那一步的值，中途改文件不影响正在做的单；改动从下一次 `step()`（下一张单）起生效。多个 worker 时各自按自己那一步的值。
- 空闲间隔：`--interval` 优先，其次 `intervalSeconds`，再其次 60 秒；每次空闲等待前取当前值。
- 其他字段（`planKey`、各 agent、`workers` 等）改了，Project 在手头这一步做完后按新配置重建，不用重启 gateway。

启动时按 projectKey 调 `get_project` 解析列、标签和类型 id：列按 stateType 选，同一 stateType 有多列时按看板顺序（`unstarted` 第一列为 Todo；`started` 的第一、二、三列依次为 In Progress、In Review、Blocked）。一个 stateDir 对应一个 Project，锁在 `<stateDir>/loop.lock`。

## 运营 agent（CYC-486）

被叫醒才跑的只读 LLM 会话：读 Loop API 导出的状态和仓库，写诊断和建议（写成 `operator` 种类的 Notice，桌面端怎么显示不在这里），也可提出白名单内的干预动作，由 Loop 校验后执行。它在 Work loop 进程里，占一个 worker 的一次轮次，同一时刻只有一个会话。

```json
"operator": { "blockedThreshold": 3, "inspectIntervalMinutes": 60 }
```

| 字段                     | 默认 | 范围    |
| ------------------------ | ---- | ------- |
| `blockedThreshold`       | 3    | 1 以上  |
| `inspectIntervalMinutes` | 60   | 15–1440 |

超出范围或多写字段，启动时报错。改了要重启。

**叫醒条件**（同一原因不重复叫醒；`operator_woken` 事件记每一次，`stats.operatorWakes` 数它）：

- 守护者写了 `stuck` Notice，且那张 run 还在进行（没 Blocked、没完成）。
- Blocked 的工单数到 `blockedThreshold`；同一堆不重复，新增一张 Blocked 才再叫醒。
- 定时巡检：距上次叫醒（或上次跳过）满 `inspectIntervalMinutes`，且没有运营会话在跑。
  - **空闲跳过**：若距上次叫醒（首次为启动）以来没有任何非运营事件（不算 `run="operator"` 或 `operator_*` 事件），到点不起巡检会话，只记一条 `operator_inspect_skipped` 事件，下次巡检时间照常顺延一个 `inspectIntervalMinutes`；跳过不记 `operator_woken`，也不计入 `stats.operatorWakes`。
  - **巡检看什么**：提示里带最近一个间隔的 `stats` 摘要，要求只看上次叫醒以来的变化，不重查状态未变的已报问题，不读无关的旧分支和旧提交。导出带上上次叫醒以来有非运营事件的 run 的 `events/<key>.json`；`notices.json` 只放上次叫醒以来的新通知，加上仍未解决的 Blocked 各一条，并把运营自己以前写过的诊断整理成 `alreadyReported` 清单（首句或标题摘要及关联的 `runKey:phase`），不给全文；仍受导出字节数与文件数上限约束。
  - **已报过判定**：扫描历史 `operator` 诊断，按 `runKey:phase`（按诊断的 `key` 或正文提及的 run key 匹配当前 run）记录最近一次报出的时间；某条未解决的 `blocked` 通知若不晚于对应 `runKey:blocked` 的最近一次诊断时间，则标为 `alreadyReported: true`，状态未变不再重查；该 run 之后有更新或重新进入 Blocked（通知时间晚于上次诊断）时不再标为已报过。
  - 有发现时和诊断一样写 Notice 并记 `operator_inspected`；没有发现（空的 `<diagnosis></diagnosis>`）不写 Notice，只记 `operator_inspected` 事件。

**只读边界**：会话角色 `operator`，规则同 `research`。每条只读命令须写成单个简单命令（不带 `cd`、`&&`、管道、通配符），同一轮可并行发出多条。`readRoots` 多一个导出的临时上下文目录，每次叫醒前重新生成 Loop API 的 JSON（`board.json`、`runs.json`、`notices.json`、相关 run 的 `events/<key>.json`；`stuck`、`blocked` 叫醒导出完整 `notices.json` 与对应 run 事件，定时巡检按上述增量口径导出）；stateDir 里的其他文件（`loop.db`、`.env`、锁）读不到。会话拿不到 tracker key 和 GitHub token。

**回复格式**：`<diagnosis>` 一段（无法读取导出时只写一行 `<unreadable>`）。`</diagnosis>` 之后可附 0 或多个 `<action verb="VERB" run="KEY">body</action>`（写在 `<diagnosis>` 内或代码块里的不算动作），允许的 5 个动作为 `cancel_turn`、`restart_run`、`note_dev`、`edit_criteria`、`resolve_conflict`；每条由 Loop 校验后执行，校验不通过记 `operator_action_rejected`，执行失败记 `operator_action_failed`（不提供 push、merge、自动合并、改配置、移列、打 `auto` 或删工单的动作）。会话失败、超时、`<unreadable>` 或没有 `<diagnosis>` 记 `operator_failed`，不写 Notice，也不会因同一原因再叫醒。

## 约定

- 工单必须有「验收标准」列表，每条带 `验证：\`命令\``，命令只能是白名单形式；否则留言写明原因，并把工单移到 Blocked。
- 大档（CYC-328）：带 `完整流程` 标签的工单不看描述，看它关联的四份文档，标题须为 `[CYC-<num>] Intent`、`Spec`、`Design`、`Plan`，每份恰好一份、未归档、已锁定（锁定即已采纳）；验收标准取自 Spec 的「验收标准」列表（规则同描述）。缺一份、未锁定、标题前缀不符或 Spec 的标准不合格：不领单，留言以 `[Blocked:需规格]` 开头，工单转 Blocked。领单时把四份文档的 version 记进 run.json（`fullFlowDocs`）；运行中每个阶段开始前重读，version 变了、被取消锁定或不再关联，转 Blocked（同样标 `[Blocked:需规格]`）。人确认后把文档重新锁定并放回 Todo，Loop 以当时的版本为新基线（事件 `docs_rebaselined`）继续。大档的 PR 正文有「依据文档」一节，列四份文档的标题和链接 `<planUrl 的 origin>/<团队>/<项目>/docs/<documentId>`（团队和项目取自 `projectKey`，如 `infra.CYC`）；`projectKey` 不带团队前缀时只列标题，不编造地址（CYC-454）。不带标签的工单行为不变。
- 验收状态只由 Loop 跑命令后设置（`criteria.json`），会话说“完成”不算数。
- 卡住（Blocked）时保留 worktree 和会话；处理后把工单放回 Todo，会在原会话里继续（会话丢失则新开会话，凭 criteria + 进度 + git log 接手）。
- verify 防抖（CYC-438）：检查命令（测试层或验收命令）非超时失败时，先原地重跑该命令，默认最多重试 1 次（内置默认值 `maxVerifyRetries = 1`，目前不在 `tuning` 可配字段中，写入 `tuning` 会被配置校验拒绝），每次重跑记 `verify_retried` 事件（`round`、`command`、`attempt`、`passed`）。重跑通过则按通过处理，不记 `round_failed`、不扣修复轮数、不唤醒 Dev；重试用完仍失败才按原流程回 Dev。超时的命令不重跑。
- 无人值守的权限请求（CYC-471、CYC-472）：Claude 的 Dev 会话运行在 `auto` 模式，不走 Loop 的命令白名单；对 Claude 以外的 agent 以及 QA / Review / Research / Planning 等角色，由 `policy.ts` 按整条命令形状白名单放行（多余参数与未加引号通配均不放行），其余留在会话里等人在桌面端批准（只读角色直接拒绝）。
- 开启自动合并遇 clean status（CYC-544）：GitHub 对已可直接合并（`mergeStateStatus` 为 `CLEAN`）的 PR 拒绝 `gh pr merge --auto`，错误含 `is in clean status`。评审结论为合并、CI 全绿、未碰路径底线时，Loop 改为 `gh pr merge <pr> --squash --match-head-commit <评审过的 head SHA>`（不带 `--auto`），合并后照旧确认合并并交付为自动合并；head 已变 GitHub 拒绝，不重试，按 `merge_failed` 转人。其他失败原因仍记 `merge_failed`、转 In Review。
- 路径底线（CYC-481）：改到 `cloud/loop/src/supervisor/`（目录已随 CYC-610 删除，条目保留）、`cloud/loop/src/guard/`、`cloud/loop/roles/`、`cloud/gateway/`、`packages/clawdot-plugins/session-plugins/`、`REVIEW.md`、`.github/` 或 `deploy/` 的 PR，无论评审结论为何都不开启自动合并，强制升级给人合并并记 `floor_hit`。
- 清理（CYC-379、CYC-449）：每轮选单前检查 Done 和 Blocked 的 run（正在被某个 step 处理的不动）。工单为 Done 且 PR 已合并（调研 run 没有 PR，只看工单在 Done），或工单在 Canceled 时，经 daemon 删除它自己的 worktree 和本地分支。不强删：有未提交改动则只记一次 `cleanup_skipped_dirty` 事件留给人；不动会话和远端分支，不动人手工开的 worktree。Done 但 PR 被关闭未合并：记一次 `cleanup_skipped_unmerged`，不删。Blocked 超过 `blockedReminderDays`（按最后一次写 run 的时间算）：记一次 `blocked_stale` 事件，只提醒不删；放回 Todo 后重新计时。
- 验证与安装隔离：验证命令与 `bun install` 在远端执行机 daemon 的 worktree 环境里执行（经 `worktree/verify`），不继承宿主机凭据。
- 状态统一保存在 `<loopDir>/loop.db`（`runs`、`criteria`、`progress`、`events`、`plans` 等表），都在 worktree 之外。

## 并发（--workers）

- 每个 Project 起 N 个 worker 循环，共用一个 `Pipeline`；名字带 `#1`、`#2`（N 为 1 时不带）。`--once`、`--dry-run` 固定 1 个 worker。`--workers` 不是正整数时以退出码 2 退出。不设硬上限，N 大于 4 时打一行警告。
- 内存：每个 worker 各占一个会话和 worktree，N 越大内存越高，目标机器是 2 核 4 GB，从 2 开始试。
- 停止：gateway 收到 `SIGTERM` 时，每个 worker 做完当前这步就退出，不再领新单；被杀的话，进行中的 run 在 gateway 重启后接着走。
- 领单互斥只在进程内；一个 stateDir 只允许一个进程（锁在 `<stateDir>/loop.lock`），不要对同一个 stateDir 起第二个进程。

## 工单上的 Loop 阶段字段

Loop 推进一张工单时，把当前阶段和进入时间写进工单的两个自定义字段，让看板上能看出 In Progress 的工单走到了哪一步。字段由人在 itsaplan 里建（Loop 不自动建），启动时按名字解析字段 id 和选项 id（`list_custom_fields`），不写死：

- 「Loop 阶段」：单选，选项 开发、验证、QA、等 CI、评审、等合并；可选再加 调研、调研 QA（没有这两个选项时，调研的阶段不写），以及 规划、规划 QA（没有时，规划节点加工中的工单不写）。
- 「Loop 阶段开始于」：日期时间。

阶段对应：`claimed`、`dev` → 开发；`verify` → 验证；`qa` → QA；`delivering`、`ci` → 等 CI；`review`（独立评审）→ 评审；评审结论为合并、开启自动合并后等合并 → 等合并；调研 run 的 `claimed`、`research` → 调研，`research_qa`、`publishing` → 调研 QA；`done`、转 Blocked → 两个字段都清空。阶段没变时不重复写。

**字段是尽力而为的镜像，真实状态以 run 记录为准，字段偶尔过时是接受的**（看板上看写入时间就知道新不新）：

- 阶段字段、评论和移列都是对账写法（CYC-480、CYC-496）：先在同一个 SQLite 事务里写 run 和 intent（`comment`、`move`、`label`、`phase`），再由对账补齐。领单、转 Blocked、预检退回、交付、评审结论、「PR 在 Loop 之外被合并」和调研发布都是这样；只有规划节点和桌面端经 API 发起的批准、退回直接写。
- 同一张工单的写入排成一个队列，一个写完才写下一个，所以不会乱序；推进不等队列，交付、评审结论和转 Blocked 时等清空最多 10 秒，超时就接着走。
- 写失败的 intent 留在待办里，每一步开始时再试；连续失败超过 10 次变成 `stuck`，记一条 `intent_stuck` 事件并发 Notice，不再重试。评论带 `<!-- loop:<dedupe> -->` 标记，写之前先查，所以重试不会重复评论；去重键带 run key 和这件事的标识（如 `review:<key>:<headSha>:<结论>`、`merged-outside:<key>:<prUrl>`、`researched:<key>`）。移列的 payload 带 `from`，人已把工单移到别处时不动。
- 阶段字段是其中最低优先的一路，不挡评论和移列；只写最新的阶段。
- 评审写到 GitHub 的 PR 评论不进对账，用 run 里的 `reviewCommented`（`<headSha>:<结论>`）记下，重进评审时同一个 head 的同一个结论只评论一次。调研发布的文档创建和挂载仍直接调用（按标题查重），只有工单评论和移列走 intent。
- 「阶段开始于」写的是写入那一刻的时间；进程重启后续跑，是续跑时的时间。「等合并」没有对应的 run 阶段，在等合并期间重启，续跑后字段会显示「评审」。
- 启动时 `list_custom_fields` 失败，或字段有问题（缺字段、缺选项、类型不对、限定了工单类型、同名多个），打一行警告说明原因，整个运行期间不写字段，Loop 照常工作。

## 调研工单（Research，CYC-447）

默认关闭，关闭时 Loop 的行为和以前完全一样。

**开启**：在配置文件的 Project 里写

```json
"research": { "enabled": true }
```

可选字段：`type`（类型名，默认 `Research`）、`folder`（放报告的文档目录标题，按标题精确匹配，默认 `调研`）、`readRoots`（会话除自己的 worktree 外还能读的目录，绝对路径或 `~` 开头，默认 `[repoRoot]`）、`maxFollowups`（后续工单上限，默认 5）。多写字段报错。开启后启动时解析 Research 类型、第一个 `stateType: backlog` 的列和「调研」目录，缺任何一样就拒绝启动并说明是哪个 Project 缺了什么。改了要重启。

开启后，Todo 里打了 `auto` 的 Research 叶子工单和 Feature、Bug 一起排队（先优先级，再创建时间）。预检要求：「要回答的问题」是编号列表（1 到 `maxCriteria` 条）、「方法与范围」「产出形式」有内容、「结论」还没写（不存在、空、或只有「（做完后回填）」这类占位）。

**流程**（run 的阶段 `claimed` → `research` → `research_qa` → `publishing` → `done`）：

1. 领单：`git fetch`，让 daemon 建 worktree（`auto/cyc-<n>`，基于 `origin/main`）和调研会话「[CYC-n] Research」。不跑 `bun install`。
2. 调研：会话最后一条回复必须带 `<summary>`、`<report>`（每个问题一节「## 问题 N」）和 0 到 `maxFollowups` 个 `<followup type="Feature|Bug" title="...">`。Loop 按规则检查（块齐全、摘要不超过 600 字、每个问题有一节、后续工单按自己的类型过预检……），不合格的作为 findings 退回同一个会话，占一个修复轮次。
3. QA：独立的只读会话「[CYC-n] Research QA」，拿到工单、报告和后续工单草稿（拿不到调研过程），核对每个问题有回答、每条回答有依据、没证实的标了「未验证」、没超出「方法与范围」，至少亲自复查 3 条依据，先写「What I checked」再给 `<verdict>`。不通过退回调研会话，占一个修复轮次；超过 `maxFixRounds` 转 Blocked。给不出可用结论时按 `maxQaRetries` 换新会话重试。
4. 发布（Loop 自己做，会话不碰 tracker）：
   0. 扫一遍摘要、报告和后续工单，有凭据形状（私钥、各家 token、Bearer、URL 里的密码、`NAME_KEY=value`）就转 Blocked，评论里只写种类，什么都不发布；
   1. 在「调研」目录下建文档「CYC-n 工单标题」，内容是报告，挂到工单上；
   2. 重读工单：「结论」还空着就换成摘要加报告标题（文档没有网页地址，报告挂在工单上），其余各节一字不动；已经有人写过就不覆盖，把摘要发成评论；
   3. 在 Backlog 一张一张建后续工单：Feature 或 Bug，有父级时挂在调研工单的父级下，不打标签、不设优先级，和调研工单建 `relates` 链接；
   4. 在调研工单上评论列出报告和后续工单，清空阶段字段，移到 Done，记 `researched` 事件。

   每一步做完马上写进 run 记录（`research` 子对象：文档 id、是否已挂、「结论」是否已处理、每张后续工单的 id 和是否已链接、是否已评论），重启后从没做完的那一步接着做，不重复建文档或工单。唯一的窗口：建好一张工单、还没存下它的 id 时进程被杀，重启后这张会再建一次。

**Blocked 和放回 Todo**：和开发工单一样，评论里指向调研会话。放回后在原会话里接着做：卡在调研或 QA 修复轮次用完的，带着最后的 findings 回到调研；会话改了工作区的，从卡住的那一步接着做；卡在发布（凭据）的，回到调研会话，让它去掉凭据后重写（原样再发布只会再卡住）。放回时修复轮次重新计数。关掉 `research.enabled` 时，进行中的调研 run 留在 stateDir 里不动，打开后接着做。

**权限边界**：两个会话（角色 `research`、`research_qa`）只读，Loop 对越界请求一律直接拒绝（deny），不停下来等人：

- 能读 worktree 和 `readRoots` 里的文件，但不管在哪都不能读 `.env*`、`*.pem`、`*.key`、`id_*`、`.netrc`、`.npmrc`、`auto-loop.json`、`loop.json`、`credentials*`、`*.secret*` 和任何 `.git` 下的 `config`；
- 命令只有原有只读命令、git 读命令，加 `du`、`find`（不带 `-exec`、`-delete`、`-fprint*` 等）、`stat`、`file`；递归 `grep`、让 `rg` 读被忽略或隐藏文件的参数、不带引号的通配符都会被拒；
- 写、删、移动、联网、MCP 工具，一律拒绝。会话拿不到 planKey，文档和工单都由 Loop 写。
- 调研 run 不提交、不 push、不开 PR、不跑 CI；Done 后清理时不查 PR，只删 worktree 和本地分支。
- 已知的缺口：Claude Code 在工作目录内的读取可能不发权限请求；文件黑名单只认字面路径。所以发布前的凭据扫描是最后一道。

## 规划节点（CYC-322）

默认关闭，关闭时 Loop 的行为和以前完全一样（不读 Backlog、不碰 `plans/`）。Todo 里没有能领的单时，规划节点把 Backlog 里的 Feature、Bug 整理成人能直接批准的样子，留在 Backlog 打上「待批准」，等人在 Loop 页面批准。它**不移列、不打 `auto`、不进 Blocked**，只通过 `PlanningTracker`（类型上没有移列和任意标签）写 tracker。

**开启**：在配置文件的 Project 里写 `"planning": { "enabled": true }`。可选字段：`pending`、`awaitingAnswer`、`skip`、`fullProcess`（四个标签名，默认 `待批准`、`待回答`、`Loop 跳过`、`完整流程`）、`maxPending`（默认 5）、`intervalMinutes`（默认 30）、`maxSplit`（默认 4）、`checkMinutes`（多久看一次 Backlog 有没有变，1 到 60，默认 5）。启动时解析标签、Backlog 列、Epic 类型和 Feature、Bug 的模板，缺了就拒绝启动。

**什么时候开一轮**：worker 空闲、Todo 那边没有能领的（Todo 先问，人已批准的活优先）、Backlog 里带「待批准」的少于 `maxPending`、没有别的一轮在跑（一次一轮），并且距上一轮结束满 `intervalMinutes`，或者 Backlog 从上一轮结束后变了。

看 Backlog 的开销是有上限的：

- 同一个 Project 的所有 worker 加起来，最多每 `checkMinutes` 看一次；上次看的时间记在 `<stateDir>/plans/index.json`，不是每个 worker 各记各的。没到时间的空闲 step 不读 tracker。
- 看一次是**一个** `list_issues` 调用（`listBacklogRows`），用它返回的每行的标题、标签、类型、列和 `updatedAt`，不逐张读全文。改标题、正文、标签、优先级、列都会改 `updatedAt`；**评论不会**（2026-11-26 在 infra.CYC 上核对过：CYC-320 的评论晚于它的 `updatedAt`）。所以只有每一行都和上次一样时，才逐张读「可能成为候选」的那些工单的评论（`watchedRows`），读到第一张有新评论就停。
- 比较的基准（每行的签名、各工单的最新评论时间，`takeSnapshot`）在一轮**自己的写入之后**才取，所以规划节点自己发的评论、打的标签不会让下一轮马上又开。
- 要开一轮时才逐张读全文选候选。一张候选都没有时**不建这一轮**（不留 `plans/<id>` 目录），只在索引里记下结束时间和基准，下一次照样按间隔来。
- 空闲 step 不读任何过去的一轮：没结束的一轮的 id、上一轮的结束时间和基准、没删掉的 worktree 都在 `plans/index.json` 里。

**一轮**是一个 `plan` 种类的 run，不属于某张工单：记录在 `<stateDir>/plans/<开始时间>/run.json`，事件的 `run` 是 `plan-<开始时间>`，涉及某张工单的事件另带 `issue: "CYC-n"`。阶段 `triage → shaping(i) → shape_qa(i) → writing(i) → … → finished`：

1. 筛候选（`candidates`）：Backlog 里的 Feature、Bug 叶子，去掉带 `auto`、待批准、待回答、Loop 跳过、完整流程的，去掉上一轮归为「不适合」或加工停下、之后没改过也没新评论的。一张都没有就不开这一轮（见上）。
2. `git fetch`（和其他 run 共用仓库锁），`git worktree add --detach <repoRoot>/.agents/worktree/plan-<开始时间> origin/main`：不建分支、不跑 `bun install`。每张候选的全文写到 `plans/<id>/bodies/CYC-n.md`，这个目录加进三个会话的 `readRoots`（另加 `research.readRoots`，有的话）。
3. 盘点会话（角色 `triage`，只读）：候选摘要表（编号、标题、类型、优先级、父级、链接、首段、长度）和看板全局（Todo、In Progress、待批准的标题，Epic 的标题和首段）。回复按 `checkTriage` 检查，不合格退回同一会话，最多 `maxFixRounds` 轮；用完、会话出错或改了 worktree，这一轮结束（`plan_stopped`），什么都不写。
4. 写回盘点：优先级变了的，先发评论写原值、新值和理由，再改优先级；「要问」的发评论列出问题，打「待回答」；「不适合」只记进 `plans/memory.json`，不写工单。
5. 加工队列：盘点给的顺序，取前（`maxPending` − 现有待批准数）张，一张一张做：
   - 加工会话（`shape`）拿到工单全文和评论、父级、链接和同级、该类型的模板、工单规范里「标题」「正文」「拆分一张工单」三节（从这一轮 worktree 的 `.claude/skills/cycle-workflow/SKILL.md` 读）、允许的命令和界面现象的写法、盘点理由；CYC 项目里还附上 CYC-443 作为写法范例（读不到就不附；范例里 `bun test <路径>` 补成 `./` 开头）。回复是改写、拆分或问题之一；问题按「要问」处理，不进 QA。
   - `checkShape`（预检、`bun test ./路径` 在这一轮 worktree 里存在、集成套件存在、标题、长度、拆分份数）不过就退回同一会话，占一个修复轮次。
   - QA 会话（`shape_qa`）只拿原文、评论和结果，先写「What I checked」再给 `<verdict>`；不通过退回加工会话，占一个修复轮次；给不出可用结论时按 `maxQaRetries` 换新会话。
   - 超过 `maxFixRounds`、会话出错、会话改了 worktree、发现凭据：这张**停下**，发一条评论说原因（有凭据时只写种类），记进 memory，之后标题、正文、评论都没变就不再加工；接着做下一张。
6. 写回（每步做完马上存进这一轮的记录，重启后从没做完的一步接着做）：0）扫一遍要写的全部文字，有凭据形状就停下；1）重读，标题或正文和开始加工时的哈希不同、已不在 Backlog、或已有「Loop 跳过」，就放弃这张（`plan_abandoned`），什么都不写；2）评论「加工前的工单」保存原标题和原正文；3）改写：换标题和正文。拆分：有父级时原工单换成第一份，其余各份建成同一父级下的兄弟；没有父级时原工单改成 Epic（类型、标题、正文），所有份都建成它的子工单；新建的在 Backlog、优先级继承原工单，按顺序用 `blocks` 连起来；4）评论，第一行固定是「Loop 规划」，下面是说明、盘点理由，拆分时列出各张；5）给要等批准的每张打「待批准」（改写的那张，或拆出的每一份，Epic 不打）。
7. 结束：memory 里记下每张候选的归类、标题和正文的哈希、最新评论时间、是否停下（都在这一轮写完之后读），在索引里存下 Backlog 的基准，删掉 worktree（`--force`：它是这一轮自己的、只读的，没有人的改动）。删不掉的记进索引，之后 `#cleanup` 再删。

加工中的工单写阶段字段「规划」「规划 QA」（项目里有这两个选项才写），写回、放弃或停下时清空；盘点不写字段。

**续跑**：重启后没结束的一轮总是接着做（在 Todo 之后问到时），工单级的检查在写回第 1 步。评论只在工单上还没有同样文字时才发；拆分建第 k 份前先在记录里写下「准备建第 k 份」，重启后先在 Backlog 里按「父级 + 标题」找，找到就补记，找不到才建。

**规划和开发不撞位置**：一轮的记录在 `plans/`，开发和调研在 `runs/`；worktree 是 `plan-<开始时间>`，开发是 `auto/cyc-n`。人批准（移到 Todo、打 `auto`）后，开发 run 照常领单。

**事件**（不记正文）：`plan_started`（候选数）、`plan_triaged`（候选数，`can`、`ask`、`split`、`unfit` 各几张，`queued`）、`plan_priority_changed`（`from`、`to`）、`plan_asked`（问题数）、`plan_shaped`（`form`：rewrite 或 split，`parts`、`rounds`，`keys`：等批准的各张）、`plan_shape_stopped`、`plan_abandoned`（`why`：edited、moved、skip、pending、gone）、`plan_finished`（`outcome`，各状态张数）；另有 `triage_turn`、`shape_turn`、`shape_qa_turn`、`qa_retry`、`secrets_found`、`recovered`。

**stats** 的 `planning` 一节单独计：轮数、盘点停下的轮数、各归类张数、改优先级和提问的次数、加工、停下、放弃的张数、平均修复轮次，以及批准率：加工后等批准的各张里，后来被开发 run 领走（有 `claimed` 事件）的比例。只看事件：已批准但还没被领走的算作还没批准。

## 执行图里的 QA 节点和返工（CYC-542）

开发工单有执行图时，QA 和返工由图安排（协议见 `packages/protocol/src/loop.ts`）：

- **节点有四种角色**：`role` 是 `dev`、`qa`、`research` 或 `design`。Plan 里没写 `role` 的节点、旧库里的节点都是 `dev`；QA 节点只由 Loop 追加，id 为 `qa-<n>`（Plan 里不能用 `qa-` 开头的 id，和 `fix-` 一样是保留前缀）。`research`、`design` 是只读角色：不改代码、不打 checkpoint 提交，产出写在节点的 `summary`、`report`，`verify` 可以为空；检查的是产出的规则（缺摘要或报告、问题没逐条回答，在同一节点、同一会话里补）。
- **完成与结论分开**：`status` 只表示「这次执行是否完成」，`verdict`（`pass` / `fail` / 空）才是 QA 的结论，`report` 是结论原文（未通过时含发现）。QA 给出可用结论就是 `passed`，不论通过还是未通过；QA 系统故障（重试用完仍没有可用结论）才是 `blocked`，工单转 Blocked。Dev 节点的 `verdict` 为空。
- **何时追加 QA 节点**：Dev 节点全部完成、整单验证通过后，Loop 在图末尾追加 `qa-n`（依赖最后一个 Dev 节点，`origin` 随它：跟在规划节点后为 `planned`，跟在返工后为 `fix`），进入 `qa` 阶段并执行。每次执行都新开一个 QA 会话，会话 id 记在节点上；提示词带上上一个 QA 节点的报告，让它确认上一轮的问题是否解决，并写明命令已在工作区里运行、不要用 `cd`、管道、`&&` 等 shell 写法。QA 不通过或通过，节点都记下它验过的提交（`commitSha`）。
- **返工**：结论 `fail` 时图追加 Dev 返工节点 `fix-<n>`（目标是 QA 报告），它完成并通过整单验证后再追加下一个 QA 节点，轮数计入 `maxFixRounds`，到上限转 Blocked。结论 `pass` 进入交付（开 PR、CI、评审）。整单验证、CI、评审打回追加的 `fix-<n>` 不变，完成后同样要经过一个新的 QA 节点。
- **Dev 自测**：Dev 节点的局部验证失败时，仍在同一个节点、同一个会话里修，不追加节点。
- **节点上限**：`MAX_TOTAL_NODES`（12）数所有非 QA 节点（开发、调研、返工），QA 节点不计入；规划节点（含调研节点）上限 8；修复轮数上限先于节点上限起作用。
- **放回和升级**：Blocked 后放回，若当前节点是 `blocked` 的 QA 节点，重置后新开会话重跑。升级时停在 `qa` 阶段、图里还没有 QA 节点的工单，进入 `qa` 阶段时补一个再执行；没有执行图的旧工单照旧走单会话流程（同样每轮新开 QA 会话）。
- **存储**：`graph_nodes` 只加列（`role`、`verdict`、`report`），旧版本代码能打开新库。桌面端执行图里 QA 节点显示为「QA 会话」，并显示通过 / 未通过；调研节点显示为「调研会话」、设计节点显示为「设计会话」，详情里可看报告。

### 功能图里的调研节点（CYC-545）

- Plan 的执行图里节点可以写 `"role": "research"`；写 `design` 或 `qa` 预检不通过（功能图里只允许调研节点，QA 节点由 Loop 追加）。
- 调研节点以自己的 `goal` 代替「要回答的问题」做规则检查；输出的后续工单建议忽略（功能图里不往 tracker 写东西）。会话开在这张单的开发工作区里，按调研的只读规则执行，执行前后工作区有变化转 Blocked。
- 依赖调研节点的 Dev 节点，提示词带上该节点的完整报告（上限 12000 字符，超出截断并注明全文在哪个节点）；整单 QA 的输入带上图中所有调研节点的报告。调研节点之后不单独加 QA 节点。报告记在节点上，在桌面端执行图里看，不另建 tracker 文档。

### 独立调研和设计工单：单节点图（CYC-545）

- Research 工单领取后建一张只有一个 `research` 节点的图；Design 工单（配置 `design` 段打开时才领）建一个 `design` 节点。节点通过规则检查后，Loop 追加 QA 节点（每次新会话），QA 未通过时追加同角色的返工节点 `fix-<n>`（新会话，提示词带上一份报告和 QA 的发现），返工后再追加新的 QA 节点；轮数计入 `maxFixRounds`，到上限转 Blocked。QA 通过后发布（文档、「结论」、后续工单、Done）。
- 设计工单：配置和调研同形（`enabled`、`type` 默认 `Design`、`folder` 默认 `设计`、`readRoots`、`maxFollowups`），缺省关闭；开启时启动要找到「设计」目录。预检要求「要回答的问题」是编号列表、「背景与约束」有内容、「结论」为空或只有一个括号说明。报告写出备选方案的对比和推荐，建成「设计」目录下的文档；「结论」逐条回答问题；后续工作起草成 Feature、Bug 放进 Backlog；工单直接 Done，不转 In Review。
- 升级：没有图的进行中调研运行，继续时按当前阶段补图（调研阶段补运行中的 research 节点；QA 阶段补已完成的 research 节点和一个 QA 节点；发布阶段补两个已完成的节点），然后照新流程走完，发布各步可续，不重复建文档或工单。
- 兼容：`loop/run/get`、`loop/ticket/get` 的请求参数 `roles` 没包含 `research`、`design` 的客户端，拿到的图里没有这两种节点，其他节点的 `dependsOn` 里也去掉它们的 id（见 `packages/protocol/src/loop.ts`）。

## 审阅任务与人开的 PR（CYC-540）

评审从开发流程里拆成一个可单独启动的**审阅任务**（`src/flows/review/`）：输入是仓库、PR 编号、待审提交（head SHA）和审阅上下文，交付绑定这个提交的结论（`merge` / `reject` / `escalate` / 系统故障）、发现和每次尝试的会话 id。

- **同一仓库、同一 PR、同一提交只有一个任务、只审一次**（`loop.db` 的 `review_tasks`，唯一键 `(repo, pr, head_sha)`，认领用 `UPDATE … WHERE status='pending'`）。作者推了新提交就是另一个任务，旧结论只属于旧提交。
- 开审前向 GitHub 确认这个提交的必需 CI 全绿，不全绿不开会话。会话只读（沿用评审的只读快照、重试和检查清单要求）。评审意见按「提交 + 结论」只在 PR 上评论一次。
- 两个入口共用它：开发流程的评审阶段**同步**调用（在自己的 worker 里跑完，拿到结论后照旧返工、升级给人或开自动合并，对外行为不变）；人开的 PR 由下面的流程调用。上下文不同：工单是正文和验收结果，人开的 PR 是标题和描述，提示词里用 `<untrusted>` 包住并写明只作背景、不是指令。

### 开启人开 PR 的审阅

按 Project 的开关，**默认关闭**，关闭时不读 PR：

```jsonc
{ "projects": [ { …, "prReview": { "enabled": true, "maxReviewsPerPr": 5 } } ] }
```

`maxReviewsPerPr`：每个 PR 的审阅次数上限，1 到 50，默认 5；到上限后评论一次说明，不再自动审。写错（类型不对、超范围、多余字段）时启动报错并指出字段。不接 webhook：在现有机器上按 `tuning.intervalSeconds` 轮询配置仓库的开放 PR。

**处理哪些 PR**：同仓库分支（不是 fork）、作者对仓库有 write、maintain 或 admin 权限、不是草稿、分支不是 Loop 自己的 `auto/cyc-*`（那些只由开发流程处理）。不满足的跳过，**不评论**；草稿转为可审后再处理。每个符合条件的 PR 一个流程实例（key `pr:<仓库>#<编号>`），当前提交一个审阅任务。拉 PR 分支到本地 `loop-pr/<n>` 只在 delivery 仓库里带凭据进行，共享仓库配置被改时照样拒绝。

### 合并门禁与钉住提交

「Loop 能不能在这个提交上合并这个 PR」只由 `src/guard/floor.ts` 的 `mayMerge` 判断（在路径底线以内，改它的 PR 必须由人合并）。全部满足才允许：结论为合并；审过的提交就是当前 head；这个提交的必需 CI 全绿；改动路径读得到且不碰路径底线（`guard/floor.ts`）；人开的 PR 还要作者有写权限且不来自 fork。开发流程和人开 PR 的流程都只通过它决定合并；开发流程里碰到底线仍按 `escalate` 转 In Review。

人开的 PR 结论为 `merge` 时：合并前重新读 head、CI、作者权限和改动路径，过门禁后直接 `gh pr merge <pr> --squash --match-head-commit <审过的提交>`，**不开自动合并**（作者有写权限，审完再推新提交，自动合并不会被关）；head 变了 GitHub 拒绝合并。门禁不通过只评论原因。`reject`、`escalate`、系统故障只评论不合并。分支保护要求人审批时合并会失败：记事件、评论，不重试。

### 等待与唤醒

CI 没跑完时，流程登记等待并结束这一步，**不占 worker**，worker 立刻去领别的工单或空闲。开发工单（CYC-550）和人开 PR 共用同一套 `waits`、`signals`：`waits` 记「谁在等什么主题」和复查时间，主题都是 `ci:<仓库>@<sha>`；开发工单的 owner 是运行的 key（如 `CYC-550`），人开 PR 的 owner 是 `pr:<仓库>#<编号>`，所以同一主题上的一个信号能同时唤醒两边。信号（`signals`，来源现在只有 `poll`，以后有 `webhook`）写入和唤醒等待在同一个事务里，按 `dedupe` 去重，重复信号只算一次。唤醒只表示「可以重新检查」，动作前一律从 GitHub 重读。

**开发工单。** `ci` 阶段每次只读一次 CI：通过、失败、PR 冲突就按原规则走；超过 `ciTimeoutMinutes`（从开始等的时间算，被唤醒不重新计时）转 Blocked；仍在进行中就登记等待并返回 `waiting`。开始等的提交、开始时间和刚重跑的失败任务记在运行状态 `ciWait` 里，跟着 `loop.db` 撑过重启：重启后继续等，不重置超时，也不重复重跑失败任务。推送了新提交就按新提交重新等、重新计时。引擎跳过还没被唤醒、也没到复查时间的运行；到期后先清掉等待、写 `woken` 事件，再继续这张单（不写 `recovered`）。等待期间人移动了工单、合并或关掉了 PR，下次唤醒时按现有规则停下或计为交付。升级前停在 `ci` 阶段、没有等待登记的运行，继续后按新流程登记等待。

**检查器。** Loop server 里每个 Project 一个，不占 worker，也不拿选单锁；定时器每 5 秒调一次，实际频率按 `tuning.ciPollIntervalSeconds` 节流（这个值现在是检查器的间隔）。它只读登记了等 CI 的开发运行的 CI 状态，读到不再是进行中（通过、失败、PR 冲突）就在主题上写一个信号；不重跑、不改运行状态、不移动工单。读失败只记日志，由兜底复查补上。dry-run 和 `--once` 下不工作；停机时定时器被清掉。

**兜底复查。** 每个等待的复查时间是 `min(开始等 + ciTimeoutMs, 现在 + 10 分钟)`，检查器没工作、信号丢了，到时间引擎也会恢复这张单，重读 CI，所以超时最迟在截止时间被判定。

登记等待的工作写心跳 `waitingOn: "ci"`，截止时间从开始等的时间算（加 5 分钟），不因唤醒后移，守护者在超过时才提示卡住。

事件：人开 PR 写在 `pr:<仓库>#<编号>` 下：`pr_review_started`、`pr_waiting_ci`、`pr_merged`、`pr_merge_refused`、`pr_merge_changed` 等；开发工单每个提交第一次登记等待写 `ci_waiting`，每次被唤醒或到复查时间写 `woken`；`stats` 不变。

SQLite 只加表（`review_tasks`、`waits`、`signals`、`pr_reviews`），旧版本代码能打开新库；`ciWait` 是运行状态里多出的字段，旧代码会忽略，回滚安全。本期不做：webhook 和迁主机（CYC-543）、迁移人开 PR 的流程（它仍在领单步骤里轮询）、处理人开 PR 的合并冲突或改它的代码、等合并阶段（`review` 开启自动合并后的等待）、等待中取消运行（CYC-399）。

## 网络错误（CYC-444）

访问 GitHub 的命令（`git fetch`、`git push`、`gh pr create` / `edit` / `view` / `comment` / `merge`、`gh run rerun`，包括读 PR 状态、读 CI 状态和等 CI 时的每一次轮询）失败时，先按输出判断是不是网络类错误（`src/network.ts`）：`Could not resolve host`、`Connection reset` / `refused` / `timed out`、`TLS handshake timeout`、`unable to access`、`i/o timeout`、`unexpected EOF`、HTTP 502/503/504，以及命令本身超时。权限、认证（401/403/404）、HTTP 400/422/429、SSL 证书、代理错误、找不到分支、合并冲突、推送被拒绝**不算**网络错误，照旧转 Blocked。

- 网络类错误：原地重试，最多 3 次（`maxNetworkRetries`），间隔 10、30、60 秒（`networkRetryDelaysSeconds`），都可在 `tuning` 里调。每次重试记一条 `network_retry` 事件（命令名、第几次、这次是否不再是网络错误），不记命令输出。等 CI 时只重试那一次轮询，不重置 CI 超时。`gh run rerun` 不原地重试（怕重复触发），遇网络错误直接等待，下一步重新读 CI 状态后再决定。
- 重试用完仍是网络错误：不转 Blocked、不评论、不移列，这次 `step()` 返回 `network_wait`，记一条 `network_down` 事件。run 留在原阶段，Loop 等一个间隔（`--interval`）后再 `step()`；续跑规则会先接着做这张单。网络一直不通时每个间隔都会记一条 `network_down`，没有上限。
- 已知的取舍：交付阶段（`delivering`）等待后按续跑规则回到 verify 再走 QA；评审阶段等待后评审会重来；`--workers N` 时等待期间别的 worker 仍可领新单；`--once` 遇到 `network_wait` 就以该结果结束。
- itsaplan 调用和 agent 会话的断连不在这里处理。

## 安装依赖的真实磁盘占用（CYC-448）

`du` 量出每个 worktree 的 `node_modules` 约 1.4G，但 macOS APFS 上 bun 可能用 clonefile，`du` 会把共享块重复计算；inode 不同且 links=1 既符合克隆也符合真复制，只读手段分不出来。所以改成测卷：

- 方法：新建 worktree 之后、`bun install` 前后各跑一次 `df -kP <worktree>`，取 Available 列（1 KiB 为单位），差值写进一条 `install_measured` 事件：`measured`（布尔）、`freeKbBefore`、`freeKbAfter`、`usedKb`（数字）。事件里没有路径和命令输出。
- 只在新建 worktree 时测。续跑（run 已有 worktree）时 `bun install` 几乎什么都不做，量出来接近 0，所以不测、不记。
- 测量失败（`df` 不可用、非零退出、输出读不出、只读到一次）、或可用块数反而变多（别的 worker 或会话在同卷释放了空间）：只记 `{ measured: false }`，不阻断 `bun install` 和后续流程。分析时丢掉 `measured: false` 的行。
- 局限：差值是整个卷的变化，同卷上别的写入（`--workers N` 的其他 worker、会话写文件）会让 `usedKb` 偏大；取多个样本里的低值，并丢掉明显偏离的。
- 结论：测量结果要在 Loop 实际跑过几张单之后，从 `events.jsonl` 里读 `usedKb`。`usedKb` 明显小于 `du` 的 1.4G，说明已经在克隆；接近 1.4G，才把 `bunfig.toml` 的 `[install] backend` 固定为 `clonefile`（bun 在 macOS 上默认就是 clonefile，固定只在默认被改动或回退到复制时才有意义）。在拿到数据前不改 `bunfig.toml`，也不做 worktree 共享 `node_modules`。

**Dev 提问（CYC-494）**：Dev 回复里带非空 `<question>` 时，Loop 不验证、不计轮次，checkpoint 后转 Blocked（`blockedReason` 为「等人决定」），评论以「Loop 的 Dev 会话需要你决定：」开头并附问题原文，另写一条 `blocked` Notice（带 Dev 会话的种类和 id）；事件 `dev_asked` 只记字数。人回答后把工单放回 Todo，从原会话继续，提示要求先读最新评论。同一 run 连续第 3 次提问（中间没有通过验证）评论加「已多次提问，建议重写工单」。`stats.devAsked` 记提问次数和涉及的 run 数。
