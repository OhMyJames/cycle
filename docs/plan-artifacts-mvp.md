# Plan:文档批注 MVP(CYC-604)

状态:草稿,待评审。日期:2026-11-30。
依据:[Design](design-artifacts-mvp.md)(节号引用都指它)、[Spec](spec-artifacts.md)。
1 单 = 1 分支 = 1 个 PR,下面是 Loop 内部的任务图,每个节点在同一分支上做完打一个 checkpoint commit。

## 开工前的约定

- 协议先行:节点 1 先改 `docs/protocol.md`,再改 schema 和实现(AGENTS.md)。
- 每个节点自带测试和它负责的文档;埋点在节点 7,和功能同一次 PR。
- **不动**:`_cycle/fs/*` 的行为、`Markdown` 组件的外部行为(节点 5 抽零件后,现有 `markdown.browser.tsx` 必须原样通过)。
- 不引入除 `@mrsf/cli` 以外的新依赖。门禁(knip、边界)过不去时,按 Design §4.1 的退路:只借字段设计、自己读写 YAML,在节点 2 内处理,不另开单。
- 节点 3 要碰 `daemon.ts` 的 `#onTurnEnd`、`#dispatchNext` 和 `facing/prompts.ts`,是风险最高的一块,先看 CYC-603 的决定笔记。

## 节点

| id            | 做什么                                                                                                                              | 依赖                       | 覆盖                         |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------- | ---------------------------- |
| `protocol`    | `docs` 能力、`_cycle/doc/read`、`comment`、`changed` 的 schema 和固定错误词、`QueueEntry.doc`,`docs/protocol.md` 新小节             | —                          | Design §3                    |
| `doc-store`   | `docs.ts`:安全读、`writeInside`、`DocStore`(MRSF 实现)、版本、锁、冲突标记、重新对位;`_cycle/doc/read` 的 daemon 实现               | `protocol`                 | R17、R18、R22、R23、R29、R30 |
| `doc-turn`    | `core.submitPrompt` 抽取;`_cycle/doc/comment`;任务挂接(空闲和排队两条路径);回答收集;`#onTurnEnd` 写回;取消和出错处理;`changed` 通知 | `doc-store`                | R13、R14、R27(部分)          |
| `ui-pure`     | `packages/ui/src/doc/`:`positions`、`align`、`selection`、`sort`、阶段映射(含 CYC-603 的 20 个对齐用例)                             | `protocol`                 | R10、R17、R19                |
| `ui-markdown` | `markdownProps` 抽取(`Markdown` 行为不变),`doc-markdown.tsx`(静态模式、位置标记、链接补 `data-sp`)                                  | `ui-pure`                  | R28                          |
| `ui-bridge`   | client 的 `docRead`、`docComment`,能力,桌面端 actions,store,`changed` 通知,fake-bridge                                              | `protocol`                 | Design §6.4                  |
| `ui-doc-view` | `Place "doc"`、`DocView`(纸张、批注栏、工具条、输入、卡片)、Files 的"批注"按钮、动效令牌、埋点三件事、`docs/analytics.md`           | `ui-markdown`、`ui-bridge` | R3、R10–R14、R19、R20        |
| `wrap-up`     | 集成套件新增一条、`docs/desktop.md`、`docs/daemon.md` 补文档、画廊场景、整单检查                                                    | `doc-turn`、`ui-doc-view`  | Design §9                    |

## 执行图

```json
{
  "nodes": [
    {
      "id": "protocol",
      "title": "协议:docs 能力、_cycle/doc/*、QueueEntry.doc",
      "goal": "先改 docs/protocol.md,再在 packages/protocol 里加 doc.ts(read、comment、changed 的 zod schema 与固定错误词)、能力 docs、QueueEntry 的可选 doc 字段,并在 daemon 的 initialize 声明 docs: true。不实现方法本身。",
      "dependsOn": [],
      "filesHint": [
        "docs/protocol.md",
        "packages/protocol/src/doc.ts",
        "packages/protocol/src/index.ts",
        "packages/protocol/src/meta.ts",
        "packages/protocol/src/queue.ts",
        "apps/daemon/src/facing/connection.ts"
      ],
      "verify": ["bun test ./packages/protocol", "bun test ./apps/daemon/test/capabilities.test.ts"]
    },
    {
      "id": "doc-store",
      "title": "daemon:安全读写、批注存储、重新对位、_cycle/doc/read",
      "goal": "新增 apps/daemon/src/docs.ts 和 facing/doc.ts 里的 read 处理:用 withFileInside 读 .md 并校验 UTF-8 与 1 MiB 上限;新增 writeInside(只写 .md 旁的 .review.yaml,拒绝链接和出根);DocStore 接口加 MrsfDocStore 实现(外面不出现 MRSF 类型);按批注文件串行;冲突标记报 conflict_markers 且不写;读时按版本重新对位。若 @mrsf/cli 过不了门禁,改为自己读写 YAML,接口不变。",
      "dependsOn": ["protocol"],
      "filesHint": [
        "apps/daemon/src/docs.ts",
        "apps/daemon/src/fs.ts",
        "apps/daemon/src/facing/doc.ts",
        "apps/daemon/src/facing/index.ts",
        "apps/daemon/package.json",
        "apps/daemon/test/doc-store.test.ts",
        "apps/daemon/test/doc-method.test.ts"
      ],
      "verify": [
        "bun test ./apps/daemon/test/doc-store.test.ts",
        "bun test ./apps/daemon/test/doc-method.test.ts"
      ]
    },
    {
      "id": "doc-turn",
      "title": "daemon:批注发给会话,回合结束写回",
      "goal": "把 facing/prompts.ts 里 session/prompt 的主体抽成 core.submitPrompt(session, prompt, {doc?});实现 _cycle/doc/comment(先写人的批注再发 prompt,应答不等 agent);任务在 prompt 发出时挂到 session.turnDoc,排队的存在 QueueEntry.doc 里并在 #dispatchNext 取出;#observe 里按 messageId 累积批注回合的 agent_message_chunk;#onTurnEnd 对 end_turn 写 agent 回复(edit 同时标已解决并重新对位),对 cancelled 和 error 只写说明原因的回复且线程保持待处理;发 _cycle/doc/changed。既有 session/prompt 的行为和 queue.test.ts 必须原样通过。",
      "dependsOn": ["doc-store"],
      "filesHint": [
        "apps/daemon/src/daemon.ts",
        "apps/daemon/src/session.ts",
        "apps/daemon/src/facing/prompts.ts",
        "apps/daemon/src/facing/doc.ts",
        "apps/daemon/src/docs.ts",
        "apps/daemon/test/doc-turn.test.ts"
      ],
      "verify": [
        "bun test ./apps/daemon/test/doc-turn.test.ts",
        "bun test ./apps/daemon/test/queue.test.ts",
        "bun test ./apps/daemon/test/interrupted.test.ts"
      ]
    },
    {
      "id": "ui-pure",
      "title": "界面纯函数:位置标记、对齐、选区转锚点、排序、阶段映射",
      "goal": "在 packages/ui/src/doc/ 新增 positions.ts(rehype 插件)、align.ts(alignAll,按带标记子元素分段对齐,没有源字符的字符跳过)、selection.ts(DOM 选区转 anchor,跨块、含代码块、空选区返回不可批注及原因)、sort.ts、stage.ts(工具调用到阶段文字,读不到只给‘正在处理’)。align 和 selection 的测试要包含 CYC-603 决定笔记里的 20 个对齐用例和跨块用例(跨加粗、跨链接、表格、表格里的 \\|、嵌套和有序列表、引用、带反引号的行内代码、硬换行、同段重复三次的文字、链接地址含相同字符)。",
      "dependsOn": ["protocol"],
      "filesHint": [
        "packages/ui/src/doc/positions.ts",
        "packages/ui/src/doc/align.ts",
        "packages/ui/src/doc/selection.ts",
        "packages/ui/src/doc/sort.ts",
        "packages/ui/src/doc/stage.ts",
        "packages/ui/test/doc-sort.test.ts",
        "packages/ui/test/doc-stage.test.ts",
        "packages/ui/test/browser/doc-align.browser.tsx"
      ],
      "verify": [
        "bun test ./packages/ui/test/doc-sort.test.ts",
        "bun test ./packages/ui/test/doc-stage.test.ts",
        "bun run test:browser"
      ]
    },
    {
      "id": "ui-markdown",
      "title": "文档渲染组件,复用 Markdown 的样式零件",
      "goal": "在 markdown.tsx 里抽出并导出 markdownProps(theme),Markdown 改用它且外部行为不变;新增 doc-markdown.tsx:Streamdown 静态模式,用 markdownProps,docPositions 放在默认插件之后,自定义链接组件补 data-sp。现有 markdown.browser.tsx 必须原样通过。",
      "dependsOn": ["ui-pure"],
      "filesHint": [
        "packages/ui/src/react/markdown.tsx",
        "packages/ui/src/react/doc-markdown.tsx",
        "packages/ui/test/browser/markdown.browser.tsx",
        "packages/ui/test/browser/doc-markdown.browser.tsx"
      ],
      "verify": ["bun run test:browser"]
    },
    {
      "id": "ui-bridge",
      "title": "客户端、桥接、store:docRead、docComment 和 changed 通知",
      "goal": "packages/client 加 docRead、docComment(能力 docs 才可用);packages/ui/src/api.ts 加能力和桥方法;apps/desktop/src/main/actions.ts 实现;store 暴露方法并把 _cycle/doc/changed 送到视图状态;fake-bridge 同步。manager.test.ts 里的桥方法清单要补。",
      "dependsOn": ["protocol"],
      "filesHint": [
        "packages/client/src/client.ts",
        "packages/ui/src/api.ts",
        "apps/desktop/src/main/actions.ts",
        "packages/ui/src/store/sessions.ts",
        "packages/ui/src/store/store.ts",
        "packages/ui/test/fake-bridge.ts",
        "apps/desktop/test/manager.test.ts"
      ],
      "verify": ["bun test ./packages/client", "bun test ./apps/desktop/test/manager.test.ts"]
    },
    {
      "id": "ui-doc-view",
      "title": "文档视图:选中、问和改、批注栏、Files 里的入口、埋点",
      "goal": "app-pages.ts 的 Place 加 doc,usePlaces 加 openDoc,app.tsx 加 <Place id=\"doc\"> 并核对所有按 place.id 判断的地方;DocView(纸张、批注栏按位置排序、落定 250ms 才出的工具条、选区旁输入、发送后原地变卡片、进度文字来自真实工具调用);Files 的 Preview 顶部加‘批注’按钮(Markdown、scope 非 artifact、capabilities.docs);批注文字用 Markdown 渲染;动效用令牌并尊重减少动态效果;doc_opened、doc_comment_sent、doc_comment_done 三个埋点(EVENTS、UI_EVENTS、docs/analytics.md、页面测试断言且不带路径和文字)。",
      "dependsOn": ["ui-markdown", "ui-bridge"],
      "filesHint": [
        "packages/ui/src/react/app-pages.ts",
        "packages/ui/src/react/app.tsx",
        "packages/ui/src/react/doc-view.tsx",
        "packages/ui/src/react/files.tsx",
        "packages/ui/src/tokens",
        "packages/analytics/src/events.ts",
        "docs/analytics.md",
        "packages/ui/test/browser/doc-view.browser.tsx"
      ],
      "verify": ["bun run test:browser", "bun run check"]
    },
    {
      "id": "wrap-up",
      "title": "集成测试、文档和整单检查",
      "goal": "在 scripts/integration-suites.ts 的整个后端套件里加一条:打开文档、提问、假 agent 回复、批注文件内容正确;补 docs/daemon.md、docs/desktop.md;画廊里加文档视图场景;跑整单检查。",
      "dependsOn": ["doc-turn", "ui-doc-view"],
      "filesHint": [
        "scripts/integration-suites.ts",
        "docs/daemon.md",
        "docs/desktop.md",
        "apps/daemon/test/integration"
      ],
      "verify": ["bun run check", "bun run test:browser", "bun run test:integration backend"]
    }
  ]
}
```

## 整单验收(对应工单验收标准,供 Loop 预检和 QA 用)

- 打开 Files 里的 `.md`,出现"批注"按钮;非 Markdown、agy 的 artifact 范围、daemon 不带 `docs` 能力时不出现。验证:`bun run test:browser`
- 选中同一段内的文字,点"问",文档文件按字节不变,批注文件里有人和 agent 各一条评论。验证:`bun test ./apps/daemon/test/doc-turn.test.ts`
- 选中文字点"改",文档里该处改变、其余不变,线程已解决,其他线程的位置仍对着原来的文字。验证:`bun test ./apps/daemon/test/doc-turn.test.ts`
- 取消或出错的回合不把半截文字写进批注,线程保持待处理。验证:`bun test ./apps/daemon/test/doc-turn.test.ts`
- 批注文件的写入只落在 `.md` 旁的 `.review.yaml`,链接逃逸和 `..` 被拒绝。验证:`bun test ./apps/daemon/test/doc-store.test.ts`
- 并发提交 20 条回复,批注文件里恰好 20 条,无重复 id。验证:`bun test ./apps/daemon/test/doc-store.test.ts`
- 既有排队行为不变。验证:`bun test ./apps/daemon/test/queue.test.ts`
- 门禁和界面测试全部通过。验证:`bun run check`

## 合并后由人验收

- 在 Files 里对一份真实文档问一次、改一次:选中是否稳、工具条出现的时机、动效、回答的显示。
- 长 prompt 在会话里的样子(Design §11 第 2 条)。
- 真实模型(Claude、Codex、agy)各跑一次"问"和"改",核对最终消息的 `messageId` 形态(`CYCLE_REAL_MODEL_TOKEN=... bun run test:real`)。

## 风险和留意

- `doc-turn` 对 `daemon.ts` 的改动在热点路径上,`queue.test.ts` 和 `interrupted.test.ts` 是它的回归网。
- `doc-store` 的 `writeInside` 是安全边界的新增,review 时要特别看。
- `ui-doc-view` 是最大的节点(视图、入口、埋点都在里面)。节点数已到上限 8,Loop 若觉得它过大,可以把 Files 的按钮和埋点挪到 `wrap-up`,不要新增节点。
