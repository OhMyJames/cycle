# Design:文档批注 MVP(CYC-604)

状态:草稿,待评审。日期:2026-11-30。
上游:[Intent](intent-artifacts.md)、[Spec](spec-artifacts.md)、[CYC-603 决定笔记](../.agents/notes/2026-11-30-doc-annotation-three-premises.md)。
本文回答"CYC-604 怎么做",覆盖 Spec 的 R3、R10–R14、R17、R28–R30 和 §5 数据格式。凡标"**待你定**"的需要负责人拍板。

## 1. 做什么、不做什么

**做**:在会话右侧面板的 Files 里打开 Markdown,点"批注"进入占主区的文档视图;选中文字,选"问"或"改",写一句话;当前会话里的 agent 回复,或改文档并把批注标为已解决;批注存在文档旁的 `.review.yaml`。

**MVP 里刻意收窄的几处**(都留给后面的工单,不是遗漏):

| 收窄                                                | 原因                                     | 去哪                   |
| --------------------------------------------------- | ---------------------------------------- | ---------------------- |
| 方法按**会话**定位文件,不按"根目录"                 | 入口是当前会话的 Files,回复也送给它      | CYC-606 引入按根目录读 |
| 没有 `reply`、`resolve` 方法                        | 多轮追问、人手动解决是 CYC-605           | CYC-605                |
| "问"回合里改了文档不核对(R26)                       | 同上                                     | CYC-605                |
| 文档被别处改动,只在回合结束和手动刷新时更新(不轮询) | 先让主路径跑通                           | CYC-605                |
| 代码块里选中文字不出工具条                          | Shiki 把文字拆成很多 span,CYC-603 没验证 | 以后                   |
| 跨块选区不出工具条,提示只能在同一段内               | Intent 已定                              | 二期                   |

## 2. 总体结构

```
 Files 预览 ──点"批注"──▶ Place "doc"(主区)
                              │  选中 → 问/改 → 输入
                              ▼
 UI store ──bridge──▶ client ──▶ daemon  _cycle/doc/comment
                                   │ 写人的批注到 .review.yaml(按文件串行)
                                   │ 把任务挂在会话上,发 prompt(空闲直接发,忙则排队)
                                   ▼
                                agent 回合……
                                   │ #onTurnEnd:取最后一条消息
                                   ▼
                    写 agent 的回复(改则同时标已解决并重新对位)
                                   │
                    _cycle/doc/changed ──▶ 客户端重读,卡片显示回答
```

## 3. 协议(先改 `docs/protocol.md`,再改实现)

加法,不改版本号。能力 `docs: true`(`packages/protocol/src/meta.ts` 的 `CapabilitiesSchema`,`facing/connection.ts` 里声明)。新文件 `packages/protocol/src/doc.ts`。

| 方法                       | 参数                                                                               | 返回                       |
| -------------------------- | ---------------------------------------------------------------------------------- | -------------------------- |
| `_cycle/doc/read`          | `{sessionId, path}`                                                                | `{text, version, threads}` |
| `_cycle/doc/comment`       | `{sessionId, path, version, anchor, intent, text}`                                 | `{commentId}`              |
| `_cycle/doc/changed`(通知) | `{sessionId, path, version, comment?}`,`comment` 是刚完成的 `{commentId, outcome}` | —                          |

- `path` 是相对会话 `cwd` 的路径,规则和 `_cycle/fs/read` 相同(`RelativePath`);只接受 `.md`。
- `version`:文档内容的 SHA-256 十六进制。`threads` 是线程数组(根评论加回复),字段见 §5,**不暴露 MRSF 的类型**。
- `anchor`:`{startLine, startColumn, endLine, endColumn, quote}`。行从 1 起、列从 0 起、结束列不含(MRSF 的约定);`quote` 是人选中的渲染后文字。
- `intent`:`"ask" | "edit"`。`text` 上限 4,000 字符。
- 错误原因的固定词(`data.reason`):`outside`、`invalid_path`、`not_markdown`、`too_large`(超过 1 MiB)、`stale`、`conflict_markers`、`no_session`、`busy_limit`(队列已满,沿用 `queueFull`)。
- `comment` 的应答在人的批注**已写入**之后立刻返回,不等 agent。agent 的回答稍后经 `changed` 通知到达。
- `QueueEntry`(`packages/protocol/src/queue.ts`)加可选字段 `doc`,即任务(见 §4.3)。它会写进 `_cycle/queue_update`,是加字段;旧读者忽略它。

## 4. daemon

### 4.1 文件读写(`apps/daemon/src/docs.ts`,新)

- **读**:`withFileInside(cwd, path, …)` 加 `readAt`(已导出)。它已经做 `realpath`、`O_NOFOLLOW`、不出根、读时核对 dev/ino,满足 R29。整份读入并校验 UTF-8,超过 1 MiB 报 `too_large`。
- **写**:`fs.ts` 里没有"安全写"。新增 `writeInside(cwd, path, bytes)`:先用同样的规则确认目标目录在根内、目标不是链接,再写同目录临时文件,`rename` 覆盖。只允许写 `.review.yaml`,且路径必须是某个已存在的 `.md` 的旁边文件。**这是安全边界的改动**,单独测试(链接逃逸、`..`、写 `.md` 本身被拒绝)。
- **`DocStore` 接口**(外面不出现 MRSF 类型):`load(file)`、`addThread`、`addReply`、`resolve`、`reanchor(file, mode)`。实现 `MrsfDocStore` 用 `@mrsf/cli` 当库(CYC-603 已在单文件里验证)。`@mrsf/cli` 只接受文件路径,所以实现里先 `realpath` 到安全路径,再交给库;写入仍走 `writeInside` 的规则,不让库直接写任意路径。
- **串行**:按 `.review.yaml` 的真实路径一把锁(promise 链),所有读改写都在锁内。
- **冲突标记**:读到非法 YAML 或含 `<<<<<<<` 时报 `conflict_markers`,不覆盖。
- **重新对位**:`read` 时若文档 `version` 与批注文件记录的不同,先 `reanchorFile`(`autoUpdate`、`noGit`、`updateText`)再返回;"改"回合结束后同样做一次。找不到原文的线程保留,标 `x_reanchor_status: lost`,(界面提示"原文已变动"在 CYC-605)。

### 4.2 发起 prompt

把 `facing/prompts.ts` 里 `session/prompt` 的主体(忙则排队、空闲则发、草稿失败交还队列)抽成 `core.submitPrompt(session, prompt, {doc?})`,原入口和 `_cycle/doc/comment` 共用,避免复制排队和失败处理。

prompt 内容由 daemon 生成:文档路径、选中文字和位置、"问不改文档 / 改只改这份文档且改动尽量小"、线程里已有往来(MVP 只有这一条)。原型的 `server.ts` 是起点。它作为一条普通的人的消息出现在会话里(R24 的"会话里能看到对应的 prompt")。**待你定**:这条消息很长,会话里是显示全文,还是折叠成"批注:《标题》第 N 行"。MVP 先显示全文,体验后再改。

### 4.3 回合结束写回

- **任务**:`DocJob = {path, commentId, intent}`。在 prompt **发给 agent 的那一刻**挂到会话:`session.turnDoc = job`。排队的 prompt 把任务存在 `QueueEntry.doc` 里,`#dispatchNext` 取出时挂上。空闲的 prompt 在 `core.send` 之前挂上。
- **收集回答**:`#observe` 里,当 `session.turnDoc` 存在时,按 `messageId` 累积 `agent_message_chunk` 的文字(只对批注回合,不读整份日志)。最终消息 = 最后一个 `messageId` 的拼接(CYC-603:一个回合里有 `m1`、工具调用、`m2`)。
- **写回**:`#onTurnEnd(session, ended)` 里取走 `session.turnDoc`:
  - `end_turn`:写 agent 的回复;`edit` 同时标已解决,并重新对位。
  - `cancelled`、`error`(CYC-603:这两种回合也会留下半截文字):**不写半截文字**,写一条说明原因的 agent 回复("没有完成:已取消/出错"),线程保持待处理。
  - 然后发 `_cycle/doc/changed`。
- **daemon 在回合中途重启**:任务只在内存里,丢失;批注停在待处理,没有回复。MVP 接受,CYC-605 的"失败重试"覆盖它。
- 日志只记事件和固定词,不记路径、批注文字(R30)。

## 5. 数据

沿用 Spec §5 的 MRSF 示例。`selected_text` 存**源文字**(用 `populateSelectedText` 按行列取),渲染后的文字存 `x_quote`。扩展字段:`x_intent`、`x_author_kind`、`x_quote`。作者:人取 git `user.name`,取不到用系统用户名;agent 取会话的 agent 名。`threads` 对外的形状:

```
{id, resolved, anchor: {…, lost: boolean}, comments: [{id, author, authorKind: "human"|"agent", intent?, text, timestamp}]}
```

## 6. 界面

### 6.1 渲染:另起文档组件,复用样式零件(方向 B)

`Markdown` 写死 `mode="streaming"`(文档切块,位置按块重来),且没有位置信息,也不该为批注改它的核心路径。所以:

- `markdown.tsx` 把 `components`、`rehypePlugins`、`remarkPlugins`、`CONTROLS` 和两个 Context 的包装抽成一个导出的 `markdownProps(theme)`,`Markdown` 自己也改用它,**行为不变**(现有 `markdown.browser.tsx` 守着)。两处共享,样式不会各走各的。
- 新增 `doc-markdown.tsx`:`<Streamdown mode="static">`,用 `markdownProps`,加位置标记插件 `docPositions`(放在默认插件**之后**,否则被净化步骤清掉),并把自定义的链接组件补上 `data-sp`(Streamdown 自带的会丢)。
- 位置标记 `data-sp="起-止"` 是源文字的字符偏移。

### 6.2 纯函数(`packages/ui/src/doc/`,各自测试)

| 文件           | 作用                                                                                                                                                             |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `positions.ts` | rehype 插件 `docPositions`                                                                                                                                       |
| `align.ts`     | `alignAll(root, source)`:每个 DOM 文本节点 → 每个字符的源偏移。算法见决定笔记:按带标记子元素分段,空隙里顺序匹配,没有源字符的字符(硬换行后的换行)跳过、不推进游标 |
| `selection.ts` | DOM 选区 → `anchor`(行列加 `quote`);规则:跨块、含代码块、空选区返回"不可批注"及原因                                                                              |
| `sort.ts`      | 线程按文档位置排序                                                                                                                                               |

CYC-603 的 20 个对齐用例要原样搬进 `positions`、`align` 的测试;证据脚本在 `/Users/clawdot/workspace/cycle-603-bundle/evidence/`(不在仓库里,Plan 的节点 4 负责重建为正式测试)。

### 6.3 视图

- `app-pages.ts` 的 `Place` 加 `{id: "doc"; locationId; sessionId; path}`;`usePlaces` 加 `openDoc`;返回回到 `sessions`(`go({id:"sessions"})`)。`app.tsx` 里加一个 `<Place id="doc">`,未激活时保持挂载,会话的滚动和草稿都在。`app.tsx` 里所有按 `place.id` 判断的地方逐一核对(`canFocus`、`elsewhere`、标题和返回文案、`selected`、点会话时的 `leaveLoop`、`panelHidden`、`sidebarActions`、`focusRequests`、`useMarkRead`),新增 `doc` 要和 settings 页行为一致。
- Files 的 `Preview` 顶部 `PanelBar` 的 `actions` 里加"批注"按钮,与刷新并列;条件:Markdown、`scope !== "artifact"`、`capabilities.docs`。
- `DocView`:纸张卡片(头部标题、待处理和已解决数)、右侧批注栏(按位置排序)、选区旁的工具条(落定 250 ms 后才出;拖选中不出)、选区旁的一行输入(Enter 发送、Esc 取消、Shift+Enter 换行、输入法组字中的 Enter 不算发送)、发送后原地变卡片。宽度 1000 以下批注栏落到文档下方。
- **进度说真话(R19)**:卡片阶段文字来自该回合会话里真实的工具调用事件;读不到就只写"正在处理"。MVP 的阶段只有:读文档、修改文档、回复;映射表是一个纯函数,单测。
- **安全(R28)**:批注文字用 `Markdown`(流式用变体不需要,回答已完整)渲染,沿用丢弃 HTML、链接只放行 http/https/mailto、图片不加载的规则。
- 动效用 DESIGN.md 的令牌;令牌里没有的(逐词显现、流光)先加令牌,不手写数值;尊重"减少动态效果"。回答是整段到达后逐词显示(不是真流式)。
- 首次提示(R21)放 CYC-606。

### 6.4 桥接

`packages/client` 加 `docRead`、`docComment`(`#canDoc()` 查 `capabilities.docs`);`packages/ui/src/api.ts` 的 `Capabilities` 和 `Bridge`;`apps/desktop/src/main/actions.ts`;`packages/ui/src/store/sessions.ts`;`packages/ui/test/fake-bridge.ts`。`_cycle/doc/changed` 走现有通知通道到 store。

## 7. 埋点(Spec §9 的子集,同一次提交)

`doc_opened`(`from: "files"`)、`doc_comment_sent`(`intent`、`round: "first"`)、`doc_comment_done`(`intent`、`outcome: answered|edited|failed|cancelled`)。三个都是页面知道的,进 `EVENTS` 和 `UI_EVENTS`,写 `docs/analytics.md` 字典表,页面测试断言 `track` 调用,并断言没有路径或文字被带出去。`doc_comment_resolved`、`doc_anchor_lost` 随 CYC-605。

## 8. 共享底座消费方清单

`QueueEntry` 加可选字段是唯一碰到共享结构的改动。消费方:daemon `session.ts` 的队列、`#restoreQueue` 读 `QueueUpdateSchema`、`facing/prompts.ts` 的入队和 `promptDequeue`、客户端和 UI 里显示队列的代码。结论:**兼容**(可选字段,不带它的旧条目照常;`promptDequeue` 返回的 `prompt` 不变;批注的排队条目被人从队列取走时任务一并丢弃,批注停在待处理)。开 PR 前要用代码搜索重核这份清单,尤其是 UI 显示队列和取回草稿的路径。

## 9. 测试

- 纯函数:`positions`、`align`(CYC-603 的 20 例)、`selection`、`sort`、阶段映射。
- daemon(假 agent):读写和串行(并发 20 条回复恰好 20 条、无重复 id)、链接逃逸、`writeInside` 拒绝写 `.md`、冲突标记不写回、重新对位(上方插三段仍对准;删句子标 lost)、问(文档字节不变、有 agent 回复)、改(文档变、线程已解决)、取消和出错(不写半截文字)、排队的批注带任务到回合结束、空闲和排队两条路径。
- 界面(真实 Chromium):选中到发送、拖选不出工具条、输入法组字、跨块提示、减少动态效果、深浅色、批注栏排序。
- 集成:`scripts/integration-suites.ts` 的整个后端套件里加一条:打开、提问、假 agent 回复、批注文件内容正确。
- 真实模型:按 AGENTS.md 显式开启,"问"和"改"各一次,**同时核对真实 agent 的 `messageId` 形态**(CYC-603 只用了假 agent)。这是"合并后由人验收"的一部分。

## 10. 合并后由人验收

选中是否稳、工具条出现的时机、动效、回答显示、长 prompt 在会话里的样子,测试验不出来,PR 停在 In Review,人亲手在 Files 里对一份真实文档问一次、改一次。

## 11. 待你定

1. **渲染方向 B**(另起文档组件,共享样式零件)。我的倾向,理由见 §6.1。
2. **批注的 prompt 在会话里显示全文还是折叠**(§4.2)。
3. **R11 一个入口还是"问"和"改"两个按钮**。Design 按两个写。
4. 以上与 CYC-601(Files 读不到另建 worktree 里的文件)无关:MVP 的文档都在会话 `cwd` 之内。
