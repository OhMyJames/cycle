# Agent Note: 文档批注的三个前提(CYC-603)的验证结论

Status: accepted
Date: 2026-11-30
Basis: CYC-603(Epic CYC-602 的 Research 工单),2026-11-30 在临时目录和本分支上动手验证;方案见 `docs/spec-artifacts.md`、`docs/intent-artifacts.md`。

## Problem

文档批注的方案建立在三件没验证过的事上:批注库能进 daemon 的单文件;Streamdown 渲染出的 DOM 上能把选区对回源文字;daemon 能在回合结束时拿到 agent 的最终消息并写回批注文件。任何一件不成立,CYC-604 的 Design 就要换路。

## Decision

三件都成立,CYC-604 按现方案走,但带下面的具体条件。这些是 Design 和 Plan 的输入,不是已实现的东西。

**1. `@mrsf/cli` 可以进 daemon 单文件。**

- `import * as m from "@mrsf/cli"` 用 `bun build --compile` 编出的可执行文件,体积 87,421,842 → 88,131,858 字节(多 0.7 MB,bundle 173 个模块),能启动。
- 在编出来的二进制里跑完整一圈都对:`addComment` → `populateSelectedText` → `writeSidecar` → 文档上方插入 4 行 → `reanchorFile`(`autoUpdate`、`noGit`、`updateText`)后行号 5 → 9、`x_reanchor_status: anchored` → `addComment` 回复(`reply_to`、`x_author_kind: agent`)→ `resolveComment` → `getThreads`。
- 未验证:加进 `apps/daemon` 后过 `bun run check`(knip、边界检查)。依赖的 chokidar 等是传递依赖,没有被调用路径用到,但 knip 的态度要在 CYC-604 里实际跑一次。
- 退路(只借字段设计、自己读写 YAML)这次没有动用,所以没有估成本。DocStore 接口仍要隔离,理由不变:库只有一位作者、规范是草案。

**2. 渲染文字对回源文字,在 Streamdown 的 DOM 上成立,但有三个条件。**

- 用 `mode="static"` 渲染文档,不能用现在 `Markdown` 组件写死的 `mode="streaming"`。流式模式把文档切块,每块的 `position` 都从 0 重来(实测 `P:0-77`、`UL:0-30`、`P:0-27`);静态模式是整篇的偏移(`P:12-89`、`UL:91-121`、`P:190-217`)。现在的 `Markdown` 输出里没有任何位置信息(0 个 `data-sp`)。
- 要加一个 rehype 插件,放在 Streamdown 默认插件之后(净化之后),给每个元素写 `data-sp="起-止"`(源文字偏移)。放在净化之前会被清掉。
- Streamdown 自带的链接组件会丢掉 `data-*`。Cycle 自己的 `components` 要用 `node.position` 补回去(实测补回后正常)。同理,别的自己重建元素的组件(代码块、表格)也要转发。
- 对齐算法:每个 DOM 文本节点对应源文字里的一段;文本在"相邻带标记子元素之间的空隙"里按顺序逐字匹配,带标记的子元素在自己的范围里递归。找不到源字符的字符(硬换行后的换行)跳过,不推进游标。整块顺序匹配不行:链接地址里有同样的字符时会错位。
- 20 个用例全部正确:跨加粗、跨链接、行内代码、转义 `\*`、实体 `&amp;`、表格单元格、表格里的 `\|`、嵌套列表、有序列表、引用、`_斜体_`、带反引号的行内代码、硬换行、代码块、同一段里重复三次的 `apple`(取第几次都对)、链接文字 `b` 后紧跟的 `a` 而地址里也有 `a`。跨两个块的选区也能得到跨块的源范围(`实体。\n\n- 列表一`)。
- 未验证:Selection 在 Shiki 代码块里(高亮把文字拆成很多 span)、有 CRLF 的文档、`remark-gfm` 的脚注和任务列表、图片(`[image not loaded]` 是 Cycle 生成的文字,没有源字符,会落在"找不到"一支)。

**3. 回合结束的写回挂得上,但要改三处。**

- 挂接点:`daemon.ts` 的 `#onTurnEnd(session, ended)`,`ended.stopReason` 是 `end_turn`/`cancelled`/`error`。ACP v2 里 `session/prompt` 的应答在回合开始就回(假 agent 如此),回合的结束是 `state_update` idle 加 `stopReason`,所以不能在 prompt 的应答上挂。
- 最终消息:回合内的 `agent_message_chunk` 带 `messageId`,实测一个回合里出现 `m1`、工具调用、`m2`。取"最后一个 `messageId` 的所有 chunk 拼起来"。
- 三处要改:
  1. `_meta["cycle/doc"]` **不会**转给 agent(实测 `promptMetas = [null]`,`#send` 只转 `promptSuggestions`)。这对我们是好事,daemon 自己持有这份任务,不放进 agent 的 prompt。
  2. 排队的 prompt 会**丢掉 `_meta`**:`QueueEntry` 只有 `queueId`、`prompt`、`hold`(实测队列条目里只剩 `prompt`)。要给 `QueueEntry` 加一个可选字段(例如 `doc`),它会写进 `_cycle/queue_update`,所以是协议的加字段,旧读者忽略它。
  3. 空闲会话的 prompt 和排队后才发的 prompt 是两条路(`facing/prompts.ts` 的直接 `core.send` 与 `#dispatchNext`),任务要在两处都挂到 `session` 上,在 `#onTurnEnd` 里取走。
- 取消和出错的回合同样会留下已说出的 chunk(实测 `cancelled`、`error` 的记录里 `m1`、`m2` 都在)。这两种回合不能把半截文字当回答写回,只写一条失败标记,批注保持"待处理"可重试(spec R 条目)。
- daemon 在回合中途重启:任务只在内存里,重启后丢失;批注停在待处理,人重试。这对第一版够用,Plan 要写进去。
- 备选"客户端驱动写回"没有动用。

## Alternatives considered

- 文档视图单独用一个更简单的渲染(原型那样):前提 2 成立,所以没有采用。代价是样式要和会话里的 Markdown 手动保持一致,而这一点现在可以避免。
- 整块顺序匹配做对齐:实测在链接地址含相同字符时错位,所以改成按带标记子元素分段。

## Consequences

- CYC-604 的 Design 可以按 spec §6 写,不用换方案。
- `Markdown` 组件要么加一个文档用的变体(静态加位置标记),要么另起一个组件复用它的 `components` 和插件列表。这是 Design 要选的,这篇笔记不替它选。
- 协议要加字段:`QueueEntry` 的可选 `doc` 字段、`_cycle/doc/*` 方法、能力 `docs`。仍然先改 `docs/protocol.md`。
- 证据脚本不在仓库里:假 agent 测试(`session/prompt` 的 `_meta`、队列条目、三种回合结束的记录序列)、`@mrsf/cli` 编译加往返、浏览器里的对齐 20 用例。CYC-604 的 Plan 要把它们变成正式测试。
- 一个已知的局限:这些结果来自假 agent 和 Chromium,没有用真实 agent(Claude、Codex、agy)的最终消息形态验证。各 agent 的 `messageId` 行为是否一致要在 CYC-604 的测试里单独看。

## Related

- [docs/spec-artifacts.md](../../docs/spec-artifacts.md) §6、§8
- [docs/intent-artifacts.md](../../docs/intent-artifacts.md)
