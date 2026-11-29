# Agent Note: Loop 角色用的 skill 是"会话插件",按名字只加载进那个会话，不装成全局插件

Status: accepted
Date: 2026-11-28
Basis: 负责人 2026-11-28 同意：角色定义留在 `cloud/loop/roles/`,skill 放在 `packages/clawdot-plugins` 里;只在 Loop 的会话加载，不影响项目的 skill;claude、codex、agy 都要实测。

## Problem

shaper 和 shape-qa、researcher 和 research-qa 各自的 Role Profile 里写着同一套规则(不丢信息、不编造、一个工单一个 PR、验收命令必须能失败;调研要有证据、写清「未验证」),两边各写一份，以后容易改得不一致。这套规则应该是一个 skill,写的人和查的人都加载。

shape-qa 的打回数据(本机 loop.db,28 个工单)说明这套规则很要紧：57% 的工单被 QA 打回过,32 条 major 里约 25 条是"验收命令不可能失败"。Loop 后面就靠这些命令判断 Dev 做没做完，人批准工单时很难看出这种问题。所以加工和调研都保留独立 QA,不合并成一个会话。

难点是让 skill 只到 Loop 的会话里：

- 不能出现在人自己的会话里;
- 不能挡住项目自己的 skill 和人自己的 skill;
- 每台跑会话的机器上都要有。

## Decision

1. **会话插件是单独的一个 marketplace。** 放在 `packages/clawdot-plugins/session-plugins/`,名字 `cycle-session`,用 Claude 的插件布局，只放 skill(没有 MCP、hook、agent、command)。目前有 `cycle-shape`(skill `shape`)和 `cycle-research`(skill `research`)。
   - 不放在 `plugins/` 下:那里的每个目录都会被 daemon 给三家 agent 全局装上。
   - 打包时随 daemon 一起复制(`apps/daemon/scripts/build.ts`)。
2. **L1 只传名字，不传路径。**
   - `session/new` 的 `_meta["cycle/plugins"]` 是插件名字的列表，能力标志是 `sessionPlugins`。
   - daemon 只在自己随应用带的插件里找，找不到、agent 不支持、Codex 装不好时都让建会话失败(fail closed),不让角色缺了 skill 就开工。
   - 名字存进会话索引。每次启动 agent 时重新换成本机路径，用 `{name, dir, marketplace}` 告诉 agent,所以 Cycle 更新后用的是新正文。
   - Loop 不能让 daemon 去加载任意路径上的代码。
3. **只做追加，不做过滤。** 三家都只是多加一个 skill。项目的 skill 和人自己的 skill 照常加载。
4. **各家怎么加载**(2026-11-28 实测，隔离的 HOME):
   - **Claude**(SDK 0.3.331):`plugins: [{type: "local", path, skipMcpDiscovery: true}]`。
     - 实测 init 消息：加了的会话出现 `cycle-loop:demo`,项目 skill 还在;没加的会话没有。
   - **Codex**(0.171.0):daemon 从 `cycle-session` 把插件装好，一直保持关闭(每次 `plugin add` 之后都写回关闭)。线程的 `config` 里每个插件写一个带点的键 `plugins.<name>@cycle-session.enabled = true`,只在这个线程打开。
     - 实测：全局关闭时，只有带这个键的线程，请求里的 skill 清单才有它，项目 skill 还在。
     - 带点的单键写法也实测过。
   - **agy**(1.5.19):会在会话的每个 `additionalDirectories` 下的 `.agents/skills/` 里找 skill。适配器把 skill 拷到 agy HOME 下 `cycle-session-skills/<pid>-<n>/.agents/skills/<skill>/`,加到这个会话的 `additionalDirectories` 里;被信号结束的适配器留下的目录，由下一个适配器按 pid 清掉。
     - 实测：命令列表多了 `demo`,`proj-y` 还在。
     - 在 `--process-per-session` 下(daemon 就是这样启动的),同一进程里没加这个目录的会话看不到它;不加这个参数会串到别的会话。
     - 真发一轮，模型确实照 skill 的正文回答了。
     - 只放 `skills/`(Claude 的插件布局)不认。
5. **对人隐藏。**
   - `_cycle/plugins/list`、`available` 里不出现 `cycle-session` 这个来源和它的插件。
   - 对它们的安装、卸载、更新、开关和来源操作，一律按"没有这个插件"拒绝。
6. **角色在 Role Profile 头部写 `plugins: [...]`。**
   - `sessionAgent` 把它和 agent、model、effort 一起带给所有建会话的地方。
   - 正文里写明"用 xx skill",测试会检查这一句在不在。
   - Loop 的权限策略放行 Claude 的 `Skill` 工具加载**这个角色自己插件里**的 skill(`<plugin>:<skill>`)。不放行的话，只读角色会把它当作不认识的工具拒绝：skill 列出来了却用不上，也不报错。别的 skill、别的工具不因此放行。Codex 和 agy 把 skill 当文件读，Loop 同样只放行读这个角色自己插件的那几个位置(见 docs/protocol.md)。
   - `session-plugins/` 加进 path floor,理由和 `cloud/loop/roles/` 一样:QA 照着这些规则判断，不该由 Loop 自己合并对它的修改。

## Alternatives considered

- **Claude SDK 的 `skills: [...]`。** 它是白名单(SDK 文档写明 "enable only the listed skills"),会把项目和人的 skill 藏起来。
- **装成全局内置插件(`plugins/` 下)。** 会出现在人的每个会话里。
- **Codex 用 `skill` 输入项直接指向 SKILL.md 的路径。** 实测：路径不在 Codex 的 skill 根目录里时，会被静默丢掉。
- **Codex 每个线程用 config 加一个本地 marketplace,不安装。** 实测不加载，必须先安装。
- **Codex 在线程 config 里传整张 `plugins` 表。** 会替换掉人自己对其他插件的开关设置(和 `shell_environment_policy` 用单键写法的理由一样)。
- **agy 用 `--add-dir`。** 对整个进程生效，不能按会话区分。
- **agy 用 `extra_skills_paths` 之类的设置。** 只能全局设置，或要写进被开发的仓库里。
- **由 Loop 把 SKILL.md 的正文直接放进第一轮 prompt。** 对这几个角色效果一样(它们每次都要用这个 skill),但人在自己的会话里就用不上这套规则了，正文也会在 prompt 和 skill 两处重复。三家都有按会话加载的办法，所以没有采用。
- **把 roles 和 skills 合进 `packages/` 下的一个包。** 两者到达执行机器的路径不同:role 的正文由 Loop 作为 prompt 经 L1 发过去;skill 由 daemon 在本机加载。合包后，要么 daemon 带着用不上的 role,要么 Loop 依赖一个插件包。

## Consequences

- 改 skill 就是改 `session-plugins/` 下的 SKILL.md,要同时改 `version`(Codex 按版本更新已安装的副本)。这个目录在 floor 里，改动由人合并。
- agy 的 skill 名字不带插件名：两个会话插件不能有同名 skill(适配器会拒绝)。项目里如果也有一个 `shape` skill,agy 会话里会出现两个同名 skill,这种情况没有实测。
- 旧 daemon 没有 `sessionPlugins` 能力时，带插件的角色(shaper、shape-qa、researcher、research-qa)建不起会话，需要先升级 daemon。
- Codex 的会话每次启动 agent(新建和恢复)前，都要确认插件已装好、是这个 Cycle 的版本、处于关闭状态(Codex CLI 或手改 config.toml 可能动过),装不好就不启动。每次多两次 `codex plugin` 调用。
- `codex plugin add` 会把插件打开，Cycle 随后再写回关闭：这中间一瞬间(或者恰好在这两步之间崩溃)启动的人的 Codex 会话会看到这些 skill。崩溃的情况，下一次带插件的会话启动时会被纠正。
- 未验证:
  - 在 Loop 真实的权限策略下跑一轮完整会话：Claude 的 `Skill` 调用是否会来问权限(会问的话已放行，只有单元测试);Codex 用 shell 读 `$CODEX_HOME/plugins/cache/...` 下的 SKILL.md,在 Loop 的只读策略下会不会被拒(推测不会问权限：读文件的命令在沙箱里直接执行);agy 实测那一轮没有发权限请求，但当时用的不是 daemon 的权限设置。
  - Windows;打包后的应用。
  - Codex 在 `thread/resume` 时的单键写法(代码和 `thread/start` 走同一条路)。
  - 模型在长上下文下是否每次都会主动调用 skill(正文里写了要用)。

## Related

- [Role Profile 与 Executor](2026-11-28-loop-role-profiles-and-executors.md):本笔记实现了其中"计划中"的 skill 部分(Profile 字段叫 `plugins`)。
- [随 Cycle 发的插件由 daemon 静默装好](2026-11-24-builtin-plugins-are-installed-by-cycle.md):全局内置插件那条路。会话插件和它分开放，安装方式也不同。
- [插件归 agent](2026-11-23-plugins-are-the-agents-their-mcp-is-cycles.md):仍然用各家自己的机制加载。
