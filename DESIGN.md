# DESIGN.md

Cycle 界面的设计系统：**这个应用长什么样、为什么**，作为界面实现的**单一事实源**。给人和 coding agent 读。

> **结构说明（2026-11-19 v2 升级）**：本文按五层设计工程体系组织：**1. 色彩体系 → 2. 样式与材质体系 → 3. 组件体系 → 4. 设计范式 → 5. 语义决策体系**，后附状态画廊、代码配色、i18n 与实现追踪。本轮参考 Rare UI 的设计语言升级了纯净中性灰表面、国际安全橙单点强调、`Open Runde + Inter + Geist Mono` 本地三字体排版、同心圆润圆角与 Apple 硬件微高光材质，并补齐了 Tailwind v4 `@theme inline` 映射以无缝兼容 Rare UI / shadcn 组件。
>
> - 执行流程、检查清单与自检脚本见 [`.claude/skills/cycle-design-taste`](.claude/skills/cycle-design-taste/SKILL.md)。
> - 控件工程边界与无障碍底线见 [`packages/ui/AGENTS.md`](packages/ui/AGENTS.md)。
> - 核心交互的背景取舍见 `.agents/notes/` 与 `docs/decisions/`。

## 定位与原则

**安静而精密的工具。** 一个人每天开几个小时：盯着 agent 干活、批准它的操作、回看它做了什么。用户的注意力应该在 agent 正在做的事上；界面本身退后却有质感——一旦需要操作或出现问题，立刻以清晰克制的信号抓住视线。

- 纯净中性灰打底，**一个国际安全橙强调色**（`#FC4C01` / `#CF3D00`），只用来表示“这里可以操作”和“正在发生”。
- 状态用**形状 + 颜色 + 文字**，不单独依赖颜色。
- 层次靠**留白、纯净明度差、微高光硬件描边（`--cycle-edge-hardware`）与克制投影**，浮层与主输入框带精细层次阴影。
- **圆润亲和的同心圆角**：内圆角 = 外圆角 − 内边距，胶囊与大圆角容器消解暗黑界面的冷硬感，同时保持桌面工具的信息密度。
- 没有冗余渐变（应用图标除外）、大面积毛玻璃、霓虹发光或装饰图案；仅允许 1px 顶部受光硬件微高光增强触感。
- 对话是主角：内容列居中、限制行宽；侧栏与头部退后。
- 参照感觉：Rare UI 的精致亲和与工业橙焦点、Apple 硬件的受光边缘、Linear 的克制、Zed 的密度。

### 复杂留给系统，不留给用户

做任何新界面、改任何交互，都按下面八条自查。这是判断原则，不是视觉规范；与具体令牌冲突时以第 1–2 层为准。

1. **系统能判断的，不留给用户。** 能从状态、连接、配置推出来的，不弹选择、不让人填（例如没有 daemon 连接时，不显示依赖它的控件，而是说明原因与下一步）。
2. **此刻没用的，就不出现。** 不可用的动作要么隐藏，要么禁用并说明原因，不放一排灰掉的入口。
3. **能替人做的，就直接做。** 默认值、自动聚焦、自动恢复上次位置；用户只在真有分歧时做决定。
4. **同一件事，处处一样。** 同一动作在侧栏、菜单、命令面板、快捷键里叫同一个名字、走同一条路径。
5. **按下去有回应，再按能收回。** 每次操作立刻有可见反馈；非破坏性的操作可撤销或可再次切换；不可逆的才确认（见 §4.5）。
6. **不打断人手上的事。** 能就地提示的不用弹窗，能后台完成的不抢焦点（见 §5.1）。
7. **常用的好做，会丢东西的难误碰。** 高频操作一步到位并有快捷键；删除、免确认模式等放远一点、标警示。
8. **界面自己说明自己。** 状态靠形状、颜色与文字自述，出错写清发生了什么与下一步，不依赖文档或悬停才懂。

---

## 第 1 层：色彩体系（Color Tokens）

全部颜色用 `light-dark()`。默认跟随系统深浅色；设置页的 Theme 可以指定浅色或深色（CYCL-79），做法是主进程设 `nativeTheme.themeSource`，样式里仍然只有 `light-dark()` 和 `prefers-color-scheme`，不为主题另写一套选择器。组件只引用语义名（`--cycle-*` 与重映射后的 `--ui-*`），不写散落十六进制值。

### 1.1 中性表面、边框与文字（纯净中性灰）

参考 Rare UI 与 Apple 硬件中性灰体系重调。暗色整体是深灰而不是近黑（2026-11-28 负责人定：原来的 `#0a0a0a` 主区配 `#f5f5f7` 正文约 18:1，长回复读久了刺眼；整条表面阶梯抬高一档，正文对主区约 17:1，各档之间的明度差不变），在浅色下以纯白画布配 Apple 标志性冷浅灰 `#F5F5F7` 侧栏。`base.css`（`packages/ui/src/styles/`，由 `app.css` 导入）将 ui-sdk 与 Tailwind v4 `@theme inline` 的语义令牌统一映射到它们。

| 令牌                        | 用途                                                     | 浅色      | 深色      |
| --------------------------- | -------------------------------------------------------- | --------- | --------- |
| `--cycle-surface-workspace` | 对话和主区底色                                           | `#ffffff` | `#141415` |
| `--cycle-surface-sidebar`   | 侧栏和窗口底色                                           | `#f5f5f7` | `#0e0e0f` |
| `--cycle-surface-raised`    | 浮层与卡片底色（菜单、权限卡、代码卡片、输入框、对话框） | `#ffffff` | `#1c1c1d` |
| `--cycle-surface-message`   | 用户气泡、行内代码、表头色带与下沉填充块（`--ui-muted`） | `#f2f2f4` | `#222224` |
| `--cycle-surface-hover`     | 行和控件的悬停                                           | `#ececef` | `#29292b` |
| `--cycle-surface-selected`  | 选中和按下（选中的会话行等）                             | `#e4e4e8` | `#303033` |
| `--cycle-border-subtle`     | 列表、卡片内部行与行的轻分隔                             | `#ededf0` | `#252528` |
| `--cycle-border-default`    | 卡片、浮层、分隔线（`--ui-border`）                      | `#e2e2e6` | `#323237` |
| `--cycle-ink`               | 正文、标题                                               | `#141414` | `#f5f5f7` |
| `--cycle-ink-secondary`     | 标签、侧栏平时行、图标、工具行                           | `#505055` | `#a8a8ae` |
| `--cycle-ink-muted`         | 元信息、时间、路径、占位（`--ui-muted-foreground`）      | `#636369` | `#9c9ca3` |
| `--cycle-ink-disabled`      | 仅用于禁用控件，不承载关键信息                           | `#8a8a92` | `#6e6e75` |
| `--cycle-ink-code`          | 回复里的行内代码文字（链接里的代码随链接色）             | `#b4371f` | `#fb8b73` |
| `--cycle-link`              | 回复里的链接，浅下划线，悬停加深                         | `#1d4ed8` | `#60a5fa` |

对比度底线：

- **四档文字**：浅色下对 workspace 为 `18.4 / 8.0 / 6.0 / 3.4:1`；深色下为 `16.9 / 7.8 / 6.8 / 3.6:1`。
- **`ink-secondary` 与正文拉开一档**（CYCL-139，负责人参照对方产品定）：正文对次要文字约 `2.2–2.3:1`（原来深色只有 1.55，次要文字几乎和正文一样亮），让工具行、引用、思考退到回复之后；次要色在选中行上仍 ≥ 5.5:1。
- **`ink-muted` 在所有表面上 ≥ 4.5:1**（包括选中行：浅色 4.71、深色 4.82）。
- **控件边框不用 `border-default`**：`border-default` 只做轻分隔；输入控件边界用 `--cycle-input-border`（未聚焦时深浅色下均 ≥ 3.3:1）。两处例外：会话底部的消息输入框用 `border-default`（浅色下约 1.3:1），负责人 2026-11-27 定；描边按钮的边用 `--cycle-button-border`（见 §1.2），负责人 2026-11-28 定。

### 1.2 强调色与功能色

| 令牌                        | 用途                                         | 浅色      | 深色      | 对比度（对画布 / 字对底）                                                                                                         |
| --------------------------- | -------------------------------------------- | --------- | --------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `--cycle-accent`            | 主要操作、选中焦点、正在工作                 | `#c93b00` | `#fc4c01` | 5.11（浅）/ 5.41（深）（对侧栏 4.69；深色作文字时在主区、侧栏、卡片、下沉块上 ≥ 4.6，悬停与选中底上 4.27 / 3.87，那里只作标记用） |
| `--cycle-accent-foreground` | 强调色底上的文字与图标                       | `#ffffff` | `#ffffff` | 5.11（浅）/ 3.40（深，600 字重+高光边）                                                                                           |
| `--cycle-attention`         | 等待批准（Needs you）、警告、高风险提示      | `#8a5a00` | `#f5b82e` | 5.93（悬停 5.03）/ 10.33                                                                                                          |
| `--cycle-success`           | 已连接、完成、diff 新增                      | `#1a7f37` | `#30d158` | 5.08 / 9.11                                                                                                                       |
| `--ui-destructive`          | 失败、断线、不可逆删除、diff 删除            | `#c4343b` | `#e87872` | 5.38 / 6.45                                                                                                                       |
| `--cycle-attention-soft`    | 警示提示行的底（同琥珀色相，浅色淡、深色沉） | `#fdf4dc` | `#2a200c` | 字 16.8 / 14.72；图标 5.40 / 8.99                                                                                                 |
| `--cycle-destructive-soft`  | 出错提示行的底（同珊瑚红色相）               | `#fcecec` | `#311818` | 字 16.1 / 15.13；图标 4.70 / 5.78                                                                                                 |
| `--cycle-input-border`      | 输入框等需要可识别边界的控件边框             | `#8b8b93` | `#696970` | 3.34 / 3.38（均 ≥ 3:1）                                                                                                           |
| `--cycle-button-border`     | 描边按钮（`outline`）的边                    | `#8b8b93` | `#4a4a50` | 3.34 / 2.09（对卡片底 1.94）                                                                                                      |
| `--cycle-focus-ring`        | 键盘焦点环（中性银灰，不抢安全橙主操作）     | `#6b6b75` | `#94949e` | 4.16–5.27 / 4.38–6.42                                                                                                             |

约束：

- **描边按钮的边在深色下比输入框的边低一档**（2026-11-28，负责人）：按钮靠文字、底色和硬件微高光就认得出，不靠边线；原来与输入框同用 `--cycle-input-border`，在深色卡片上比卡片自己的边亮一倍多，`Stop`、`Continue in new session` 这类次要动作成了全屏最显眼的东西。输入框、勾选框等只有边线可认的控件仍用 `--cycle-input-border`（≥ 3:1）。系统要求更高对比度（`prefers-contrast: more`）时按钮的边回到 `--cycle-input-border`。浅色下两者同值。
- **色相清晰分离**：主强调色为 Rare UI 标志性**国际安全橙**（暗色 `#FC4C01`，浅色按 AA 对比度微调为 `#C93B00`，确保在 `#F5F5F7` 侧栏上仍 ≥ 4.5:1）；警示色 `--cycle-attention` 采用**琥珀金黄**（`#8A5A00` / `#F5B82E`），避免与安全橙冲突；成功采用 Apple HIG 翡翠绿，错误在暗色下采用低饱和柔和珊瑚红 `#E87872`（避免纯红在黑底产生色散晕光与视觉压迫）。**不新增色相**。
- **功能色柔化填充**：出错块（如回合失败 `turn-end`）采用 `8%` 功能色底 + `40%` 功能色描边（`color-mix`），文本选中态 `::selection` 使用 `22%` 强调色柔化底。
- **克制的中性焦点环**：统一采用中性银灰 `1.5px solid var(--cycle-focus-ring)`（深浅色在所有表面上均 ≥ 4.1:1），避免高亮橙色线框抢走主操作焦点或造成割裂感；输入框将焦点环贴边（`outline-offset: -1px`）并叠柔化外光晕 `--cycle-focus-halo` 消除双层边框空隙；主输入框例外：只加深边框并托起一点阴影（`--cycle-focus-composer`），没有焦点环、光晕或第二层边框；侧栏列表行已选中态是浮起的卡片（`--cycle-surface-raised` + `--cycle-edge-hardware` + 1px 近阴影），不另画焦点环；未选中行键盘聚焦时使用内贴 `1.5px` `--cycle-focus-ring`。ui-sdk 默认的 `--ui-ring`（浅色下仅 1.29:1）禁止用于焦点指示。

---

## 第 2 层：样式与材质体系（Style & Surface Tokens）

### 2.1 排版（Typography）

直接采用 **Rare UI 同款三套开源字体（SIL OFL-1.1）**，通过 `@fontsource/*` 纯本地 WOFF2 打包并由 `packages/ui/scripts/build-css.ts` 同步输出至样式旁 `fonts/` 目录，**零外网请求**，完全遵守 Electron CSP（`font-src 'self' data:`）：

- **展示与交互触点字体 `--cycle-font-display`（`Open Runde`）**：带圆角的几何无衬线（`400 / 500 / 600 / 700`），通过显式字重区间映射使 `--cycle-weight: 420` 准确命中 Regular；用于按钮、触发器、会话头部标题、弹窗标题、空状态标题、权限卡标题与空白页引导。侧栏（工作区切换器、分组标签、会话行）统一用正文字体，靠字重与颜色分层，不靠换字体。标题配紧字距 `--cycle-tracking-display`（`-0.015em`）。
- **正文与密集信息字体 `--ui-font-sans`（`Inter Variable`）**：可变无衬线（开启 `cv02, cv03, cv04, cv11` 光学字形特性与抗锯齿渲染），用于对话正文、Markdown、输入框、会话列表与工具说明，保证长时间阅读清晰舒适。
- **等宽字体 `--ui-font-mono`（`Geist Mono Variable`）**：仅用于代码、命令、路径、diff、id、系统错误原话。
- **中文 PingFang 字重映射**：PingFang SC 为固定字重档，`420` 会落到 Medium 导致中文全粗。`base.css` 保留 `Cycle PingFang`（4 个 `@font-face` + `local()`）把 Light/Regular/Medium/Semibold 映射到 1–349 / 350–449 / 450–549 / 550+，排在 `PingFang SC` 前面。
- **字阶（四档，外加一档只给页面主标题的 `display`，根字号 16px）**：

| 档位      | 大小令牌               | 行高令牌                  | 真实值              | 用在                                               |
| --------- | ---------------------- | ------------------------- | ------------------- | -------------------------------------------------- |
| `meta`    | `--cycle-text-meta`    | `--cycle-leading-meta`    | 12px / 1.5 (18px)   | 状态文字、用量、按键提示、路径、时间               |
| `ui`      | `--cycle-text-ui`      | `--cycle-leading-ui`      | 13px / 1.46 (19px)  | 按钮、侧栏、表单、工具行（ui-sdk 基准）            |
| `body`    | `--cycle-text-body`    | `--cycle-leading-body`    | 14px / 1.5 (21px)   | 对话正文、输入框正文                               |
| `title`   | `--cycle-text-title`   | `--cycle-leading-title`   | 16px / 1.4 (22.4px) | 对话框标题、空状态标题、大区块标题                 |
| `display` | `--cycle-text-display` | `--cycle-leading-display` | 24px / 1.25 (30px)  | 新会话页的引导语（CYCL-220），一页至多一处，不另用 |

- **字重与数字**：常规字重为 `--cycle-weight`（浅色 `420`，深色 `400`，避免浅字在深底显粗）；其余仅用 `500` 和 `600`（`600` 用于标题、实心主按钮、`Needs you` / `Unread` 加重）。灰字保持常规字重。数字（用量、百分比、版本、价格）用 `tabular-nums`。

### 2.2 间距、尺度与同心圆角

- **间距**：4px 网格（`--ui-spacing`），常规布局间距取 1、2、3、4、6、8 倍（为满足同心圆角嵌套 `内圆角 = 外圆角 − 内边距`，容器内边距允许使用 `6px / 10px / 14px` 半档）；基本间距 `--cycle-gap` 为 `0.75rem`（12px），turn 之间 `--cycle-gap-turn` 为 `2rem`（32px）。
- **内容列**：对话、权限区、输入框、空白页条件区共用同一条居中列宽：`--cycle-measure`（`48rem`，约 72 字符），水平内边距由 `--cycle-column-pad` 算出，至少 `24px`（旁边开着右侧面板、视图变窄时也不贴边）。列的左边缘就是输入框的外框：对话、新会话页的引导语和选择行、输入框下的工具行都从这条线起；无边框的 chip 让文字和图标落在线上，悬停或展开时才画的底色按自己的内边距伸出线外（CYCL-220）。对话只纵向滚动，从不横向滚动：更宽的内容（代码块、表格）各自横向滚动。
- **圆角（同心阶梯，内圆角 = 外圆角 − 内边距；CYCL-75 起主输入框与卡片同为 16px，气泡 14px）**：
  - `--cycle-radius-sm`（`6px`）：徽标、计划勾框、行内代码、按键胶囊、缩略图
  - `--ui-radius`（`10px`）：控件、按钮、侧栏行、菜单项、输入框控件、工具展开块
  - `--cycle-radius-card`（`16px`）：菜单与候选列表（`padding: 6px` 内嵌 `10px` 项）、工具/代码/表格/连接器卡片、权限卡
  - `--cycle-radius-message`（`14px`）：用户消息气泡（一行高时是圆角矩形，不是胶囊）
  - `--cycle-radius-composer`（`16px`）：主输入框外框，单行 42px 高（含边框）时是圆角矩形而不是胶囊；`padding: 6px` 内嵌 28px 的圆形按钮（CYCL-75，负责人：胶囊不精致；CYCL-214 按钮由 32px 缩到 28px）
  - `--cycle-radius-pill`（`9999px`）：全圆胶囊（`Send` / `Stop`、`Queue`、`SettingChip`、`Earlier`、`option-tag`）

### 2.3 硬件微高光、阴影、遮罩与动效令牌

- **硬件微高光描边（参考 Rare UI 的 border-apple）**：
  - `--cycle-edge-composer`：主输入框专用，只保留 1px 顶部受光，不叠全周内描边，免得与边框成两条线；`--cycle-focus-composer`：主输入框聚焦时比平时稍深的托起阴影，配合加深的边框，代替光晕和外圈线（负责人：只加深边框和一点阴影，不要两层边框）；高对比模式下边框用全强度 `input-border`（CYCL-75，负责人要求更精致）。
  - `--cycle-edge-hardware`：1px 顶部受光内高光 + 极淡全周内描边（暗色下叠加底部暗边），赋予卡片、浮层、输入框与描边按钮阳极氧化铝般的立体触感。
  - `--cycle-edge-accent`：安全橙实心按钮的顶部微高光与底部压边（`inset 0 1px 0 rgb(255 255 255 / 28%)`），让主操作自带按压实体感。
- **阴影与遮罩**：`--cycle-shadow-composer`（主输入框轻量托起）、`--cycle-shadow-popover`（菜单、权限卡、候选列表）、`--cycle-shadow-dialog`（对话框、搜索面板）、`--cycle-scrim`（模态遮罩）、`--cycle-scrim-lightbox`（图片放大查看的遮罩，深浅色下都是 92% 黑：灯箱要深，图片的颜色才看得准，浅色的 12% 会透出底下的对话）。深色模式下阴影更深，配合 `--cycle-edge-hardware` 与更亮一档的 `surface-raised` 区分层次。
- **长文末尾淡出**：`--cycle-fade-end`（末尾 `1.5rem` 线性透明遮罩），通过滚动驱动动画只在实际溢出时触发，`prefers-reduced-motion` 下仍保持静态显示。
- **对话区上下边缘淡出**（CYCL-211）：对话滚动区自身一层只有透明度的遮罩，顶部 `16px`、底部 `32px` 淡出，不画颜色，深浅色一致；遮罩不随内容滚动，两端落在内边距里（上 `16px`、下 `64px`），滚到头时第一条和最后一条消息不被遮；滚入视野的目标（折叠按钮、焦点、查找）也停在淡出区外（`scroll-padding`）；空会话和加载中仍居中。滚动条两端跟着淡出。`Back to bottom` 放在底部淡出区之上（距视口底 `36px`）。头部和输入框不加遮罩，输入框不浮起。
- **动效（三档时长 + 统一曲线）**：
  - 曲线：`--cycle-ease`（`cubic-bezier(0.2, 0.8, 0.2, 1)`）
  - `--cycle-motion-state`（`100ms`）：悬停底色、按钮/操作显隐
  - `--cycle-motion-disclosure`（`160ms`）：展开/收起箭头旋转与面板过渡
  - `--cycle-motion-enter`（`200ms`）：浮层、横幅、对话框进入
  - `--cycle-motion-drawer`（`280ms`）：抽屉（Drawer）滑入与滑出、遮罩淡入与淡出。
  - **抽屉展开与收起任何时候都需要清晰完整的动效，不要克制使用动效（CYC-506，负责人明确要求）。** 不要因为“克制动效”而省略抽屉的收起动效，也不要把滑动缩成轻微位移：展开时面板从边缘完整滑入（`translateX(100%)` → `0`）、遮罩同步淡入；收起时先进入退出态（`data-state="closing"`），面板完整滑出、遮罩淡出，**播完再卸载**，不得条件卸载造成瞬间消失。连续切换或中途打断要自然衔接：退出中点开另一项立即切到新项的展开态，不卡死、不闪烁；退出中的抽屉不再接收点击和焦点。只动 `transform` 与 `opacity`，用 `--cycle-ease`；减少动效下不播动画、立即卸载。
  - `prefers-reduced-motion: reduce` 下所有过渡与动画静止（除 `--cycle-fade-end`）。

### 2.4 材质样式整合（Surface Styles）

所有界面容器必须归属于以下材质预设之一，不再在局部各自组合边框与阴影：

| 材质名             | 底色                                  | 边框与边缘高光                                                                                                                                                                | 圆角                             | 阴影                      | 适用对象                                                |
| ------------------ | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | ------------------------- | ------------------------------------------------------- |
| `Surface/Base`     | `workspace` / `sidebar`               | 无                                                                                                                                                                            | 0                                | 无                        | 主区、侧栏背景                                          |
| `Surface/Ghost`    | 透明（悬停 `hover`，选中 `selected`） | 无                                                                                                                                                                            | 10px (`--ui-radius`) 或 `pill`   | 无                        | 侧栏行、动作行、工具单行/折叠头、设置芯片               |
| `Surface/Sunken`   | `surface-message`                     | 用户气泡用 `border-default` + `--cycle-edge-hardware`，内嵌无边                                                                                                               | 6 / 10 / 14px                    | 无                        | 用户消息气泡、工具输入输出、行内代码、按键胶囊          |
| `Surface/Card`     | `surface-raised`                      | `1px border-default` + `--cycle-edge-hardware`                                                                                                                                | 16px (`--cycle-radius-card`)     | 无                        | 代码块卡片、连接器列表                                  |
| `Surface/Popover`  | `surface-raised`                      | `1px border-default` + `--cycle-edge-hardware`（权限卡顶边 3px `attention`）                                                                                                  | 16px (`--cycle-radius-card`)     | `--cycle-shadow-popover`  | 下拉菜单、`Select` 列表、`PickerMenu`、`PermissionCard` |
| `Surface/Dialog`   | `surface-raised`                      | `1px border-default` + `--cycle-edge-hardware`                                                                                                                                | 16px (`--cycle-radius-card`)     | `--cycle-shadow-dialog`   | 模态对话框、确认框、`⌘K` 搜索面板                       |
| `Surface/Composer` | `surface-raised`                      | `1px border-default` + `--cycle-edge-composer`（只有顶部微光，无内描边）；聚焦时边框加深一档（`input-border` 60%），再托起一点阴影 `--cycle-focus-composer`；始终只有一层边框 | 16px (`--cycle-radius-composer`) | `--cycle-shadow-composer` | 主输入框整块                                            |

### 2.5 Tailwind 令牌桥接（Tailwind v4 `@theme inline`）

`packages/ui/src/styles/base.css` 在 `@theme inline` 里只桥接有人在用的 Tailwind 语义变量（我们自己的标记和 Streamdown 的），让它们跟随 Cycle 的深浅色；新的工具类用到哪个令牌再加哪个，不预先铺满 shadcn 全套：

- **色彩**：`bg-background` / `text-foreground` / `bg-muted` / `text-muted-foreground` / `bg-primary`、`text-primary-foreground`（安全橙 `--cycle-accent`）/ `bg-sidebar`、`border-sidebar` / `border-border`。
- **字体**：`font-display`（Open Runde）、`font-mono`（Geist Mono Variable）。
- **圆角**：`rounded-md`（`--ui-radius`）、`rounded-lg` 与 `rounded-xl`（都是 16px 的 `--cycle-radius-card`）。

后续引入任何 Rare UI 组件时，只需清理其中的硬编码色值（改为引用上述语义类），即可自动跟随 Cycle 的系统明暗主题与无障碍对比度。

---

## 第 3 层：组件体系（Components & Variants）

基础控件优先使用 `@ui-sdk/react` 并映射为 Cycle 样式；业务通用件收口在 `packages/ui/src/react/`。**注意 ui-sdk 坑点**：`Collapsible`、`Command` 等会覆盖传给它的 `data-slot`，写样式优先用 `data-kind` 或 `data-palette`。

| 组件                     | 来源                                                                                | 允许变体 / 状态                                                                                             | 映射材质与规则                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------ | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Button`                 | `@ui-sdk/react/button`                                                              | `solid`、`destructive`、`outline`、`ghost`、`data-kind="round"`、`data-kind="queue"`                        | `solid` 用 `--cycle-accent`；破坏性操作用 `destructive`（`--ui-destructive`）；`outline` 为默认描边按钮（边用 `--cycle-button-border`）；`ghost` 无底无边（`Surface/Ghost`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `Menu`                   | `@ui-sdk/react/menu`                                                                | 普通项、`destructive`、勾选项、单选组（`MenuRadioGroup`）、分组标题、分隔线                                 | 全应用一种菜单（CYCL-65）：`Surface/Popover`，行高 28px、`ui` 字号，悬停与键盘高亮直接着色、不做滑动；勾选与单选的对勾一律放在行尾、用 `accent`；分组标题 `meta` 字号淡色；选项可带名字、标签与一行说明（`OptionLabel`）。出现 200ms、收起 100ms。键盘、焦点归还、点外关闭都用 SDK 的，不自己写 `role="menu"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `Popover`                | `@ui-sdk/react/popover`                                                             | 只读详情（`initialFocus="content"`）、含表单                                                                | 与 `Menu` 同一 `Surface/Popover`；用 `aria-labelledby` 指向弹层里的标题。首个用户是 context 环的详情（`context-details.tsx`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `Tip`                    | 自建（`tip.tsx`，包 `@ui-sdk/react/tooltip`）                                       | 带或不带快捷键（`shortcut="mod+b"`）                                                                        | 只有图标的控件用 `Tip` 命名：它同时是读屏的名字，控件本身不再写 `aria-label` 或 `title`；用 `render` 包任何触发器（按钮、菜单或弹层的），不改其行为。小号 `Surface/Popover`、`meta` 字号，100ms 淡入，在一排按钮间移动时即时跟随。截断文字的全称仍用 `title`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `SplitLayout`            | 自建（`split-layout.tsx`，包 `@ui-sdk/react/resizable`）                            | 两栏（侧栏 + 对话区）、三栏（加右侧面板）                                                                   | 窗口的三栏同在一个分栏组：侧栏 200–360px（默认 256）、对话区最小 400px、右侧面板最小 280px（默认 400）。两条分隔条行为相同（拖动、方向键、Home/End、Enter 与双击折叠再恢复）。窗口变窄时，面板开着的话对话区先保持 480px，面板先压到最小，再自动折叠侧栏（变宽后恢复），最后才把对话区压到 400px；没有面板时只在对话区不足 400px 时折叠侧栏。面板从不覆盖对话区。依据见 `.agents/notes/2026-11-21-right-panel-layout.md`。用按钮或快捷键打开、关闭面板时和侧栏收起同一套动效：栏宽度滑动，对话区跟着变（CYCL-222）；滑动中面板内容保持打开时的宽度，被栏裁掉而不被挤压；切换会话时直接出现或消失；换标签时内容淡入（见 cycle-design-taste 的 `motion.md`）。会话头部右侧的动作按钮一律 28px、间距 4px，读作一组；面板在这里只有一个开关按钮（开着时为选中底），面板显示什么在面板自己的标签条里选                                                                                                                                 |
| `AppShell`               | 自建（`shell.tsx`，CYC-530）                                                        | 地方：会话、Loop、设置、Connectors（`app-pages.ts` 的 `Place`）                                             | 窗口的外壳（§4.7）：侧栏顶行与折叠按钮、侧栏底部（应用通知、账号菜单）、主区标题栏（42px，红绿灯避让，可拖动，侧栏收起时最左是展开按钮）和标题栏下提示的顺序都由它画；地方只用 `ShellSidebar` / `ShellTitle` / `ShellTools` / `ShellNotices` 说自己的部分，再给出正文。新的地方加在 `Place` 里，不另画标题栏或侧栏顶部                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `PageLayout`             | 自建（`page-layout.tsx`，包 `@ui-sdk/react/tabs` 竖排）                             | 分区选中、悬停、键盘焦点；`PageGroup` / `PageRows` / `PageRow`                                              | 页面（设置、Connectors）在外壳里的框架（§4.7）：导航在侧栏里（`surface-sidebar`），分区内容在 `Surface/Base`，成组的行是一张 `Surface/Card`；方向键切换分区，只挂载当前分区                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `PanelTabs`              | 自建（`panel-tabs.tsx`，包 `@ui-sdk/react/tabs`）                                   | 选中、悬停、键盘焦点、可关闭、终端已结束（变淡）                                                            | 面板的标签条：高 42px 与对话区头部对齐，`ui` 字号，选中为 `surface-selected` 底；每个标签是 14px 图标 + 名字 + 关闭叉（叉只在选中或悬停时显示，键盘用 Delete）；方向键切换；只挂载当前标签的内容。会话的视图（Overview、Files、Diff）默认都在条里，关掉的从末尾 `+` 菜单（Open a tab）加回，菜单里还有 New terminal；关掉最后一个标签等于收起面板。标签下面是每个标签共用的**工具条** `PanelBar`（`panel-parts.tsx`）：高 40px、吸顶、下方一条细线，左边说现在看的是什么，右边是 28px 的图标动作 `PanelAction`（开关型的用 `aria-pressed`，按下为选中底）；内容铺满面板宽度，不再套卡片。路径一律用 `PathLabel`：目录淡、文件名正文色，放不下时从目录开头截断，文件名保留                                                                                                                                                                                                                                                         |
| `Files`                  | 自建（`files.tsx`）                                                                 | 文件树、按名称查找、文件查看、加载、出错（带原话与 Retry）、工作位置未连接、daemon 太旧                     | 右侧面板的 Files 标签（CYCL-92）：工具条写所在位置（树：根目录名；文件：返回按钮 + 可点的路径，点某一级目录回到树并展开它，放不下时从开头截断）和"重新读取"；树一次读一层，行高 28px、按所在文件夹缩进 1rem，被 git 忽略的和打不开的条目变淡不隐藏；daemon 能比较时，改过的文件行尾带 git 状态字母和 `+a −d`，含改动的文件夹带一个淡色圆点；树上方的查找框（`SearchField`）用 daemon 的文件搜索（和 @ 提及同一个），结果是一行一个 `PathLabel`，替换文件树；点文件时查看器替换文件树（树只隐藏，返回时原样）：代码走对话的 Markdown 高亮但去掉卡片、语言头和折叠，带行号、整个文件、不折行、横向滚动（过大的纯文本不上色），Markdown 渲染，图片按宽度缩放，其他类型明说没有预览；文本分块读，末尾给"Show more"。对话里读过或改过的文件（工具行展开后的"Show in Files"）和 @ 提及的文件（可点的提及片）都能打开到这里                                                                                                              |
| `Diff`                   | 自建（`diff.tsx`）                                                                  | 本会话 / 工作区两个视图、空、加载、出错（带原话与 Retry）、不在 git 仓库、仓库未被信任、提交前              | 右侧面板的 Diff 标签（CYCL-95）：工具条左边是 `SegmentedControl`（本会话、工作区；daemon 不能比较时只写"This session"）和这个视图的合计 `+a −d`（面板很窄时让出），右边是"全部展开/折叠"（一次最多展开 100 个文件）、"长行换行"（默认不换行、横向滚动；按窗口记）和工作区视图的"重新读取"。本会话按轮次分节，最近的在前，节头是那一轮的提问（末尾淡出）与 `+a −d`。文件行是 `PathLabel` + 状态 + `+a −d`：状态用 git 的字母（A 新增、U 未跟踪为绿，D 删除为红；modified 不显示字母，只读给读屏），没有对应字母的（held for review、binary）用词；行高 32px，展开后吸在工具条下面，改动铺满面板宽度、不套卡片，两段之间写"N unchanged lines"，下面是"Show in conversation"/"Show in Files"。工作区的文件展开时才向 daemon 要补丁。每个视图在列表末尾用一行淡色说明自己的范围（本会话只含 agent 用文件工具做的编辑，不含命令造成的改动；工作区对比最近一次提交）。没有可比较的原因写清并指出下一步                                  |
| `StateBlock`             | 自建（`state-block.tsx`）                                                           | `empty` / `loading` / `error` / `away`；`page`（整块区域，居中或靠左）/ `inline`（列表、面板、对话框里）    | 内容所在处的空、加载、出错、断线一律用它（CYCL-67）：只有有意义时才带图标（加载转圈、出错红圈、断线注意色三角），一行标题、可选一行说明、系统原话单独成等宽可选块（不拼进句子）、至多一个 `outline` 动作。出错是 `alert`，加载与断线是 `status` 并标 `aria-busy`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `Banner`                 | 自建（`app.tsx`，设置与连接器页的出错条）                                           | `data-severity="info" \| "warning" \| "error"`                                                              | 全宽底栏 + `3px` 左侧语义竖条 + 16px 图标 + 单句事实 + 至多 1 个操作按钮 + `Dismiss`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `NoticeLine`             | 自建（`notice-line.tsx`）                                                           | `data-tone="info" \| "warning" \| "error"`、`data-busy`                                                     | 会话级提示，放在当前页面标题栏**下面**（不在其上）：整行用 `--cycle-attention-soft` / `--cycle-destructive-soft` 着底，上下一条同色相细线；图标在标题起点、用语义色，文字用正文色、只占一行，放不下的在末尾渐隐（`--cycle-fade-end`，全文在悬停标题里，可选中复制）；行高固定 36px，行尾至多一个动词按钮加关闭；进行中（重连、连接中）图标旋转、不给按钮。警示（工作位置重连、未连接）用琥珀，失败（刚做的操作出错）用红；只是值得知道的事（建议、这一页从哪里打开）用 `info`：不带色相，底为 `--cycle-surface-message`、图标 `ink-secondary`，排在警示和失败之后（范式见 §4.4「会话提示栏」）。应用级的事（应用更新、daemon 版本）不放这里。                                                                                                                                                                                                                                                                                     |
| `AppNotice`              | 自建（`app-notice.tsx`、`app-notices.tsx`）                                         | `data-tone="info" \| "warning" \| "error"`、`data-busy`；容器 `data-at="sidebar" \| "top"`                  | 应用级提示（账号、各工作位置 daemon 不兼容或可升级、应用更新、统计告知），按这个顺序叠在侧栏底部、页脚之上：`Surface/Card` 材质（`surface-raised` + `border-default` + `--cycle-edge-hardware`，无投影），图标用语义色、文字至多四行（全文在悬停标题），需手动运行的命令整段可选，动作按钮靠右、最后一个是去做的那个；可推迟的给关闭（更新的叫 Later）。窗口太矮时卡片区先让出并滚动，页脚不被挤走。侧栏收起时改为标题栏下、会话提示之上的平铺行（图标、文字、动作、关闭）。会话的事不放这里。                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `StatusDot` & `Badge`    | 自建（`status.tsx` / `workspace-switcher.tsx`）                                     | 点：`solid`、`pulse`、`square`、`ring`、`cross`；角标：`needs-you` / `running` / `background` / `unread`    | 颜色 + 形状双通道：Working=accent 脉动圆点，Needs you=attention 实心方块，Background=accent 空心环，Unread=accent 实心圆点，Connected=success 圆点，Reconnecting=attention 空心环，Not connected=danger 叉                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `SettingChip`            | 自建（`setting-chips.tsx`，交互受 Rare UI `Model Picker` 启发）                     | 正常、`data-unset`（`Not set`）、危险权限态（盾牌警示色）                                                   | 位于输入区下方无边框工具栏：左侧权限模式带盾牌图标（高危态用 `--cycle-attention`），右侧依次是 Model 芯片（正文色）和 Effort 芯片（淡色，`default` 时写 Default effort），各开各的菜单。每个芯片就是一个 `Menu`（单选组，见下行），不另写弹出层：列表一眼可读，不带过滤；芯片上按 ↓/↑ 或 Enter 打开并落在首项，鼠标打开时方向键从首项开始；对勾标出会话已有的值（请求在途时标出最后一次的选择），芯片本身只显示会话已有的值。菜单不是模态的：开着一个时点另一个芯片，直接换成那个。Model 与 Effort 菜单只列名字（说明在悬停标题里）；Effort 只列该模型支持的档位，`default` 不单列：写在 Medium 后面（Medium (default)），Model 菜单里写在它指向的型号后面（如 Opus 5.5 (default)），模型不支持 effort 时没有 Effort 芯片                                                                                                                                                                                                         |
| `StepLine`               | 自建（`inline-ai-status.tsx` + `turn.tsx`，视觉受 Rare UI `Inline AI Status` 启发） | `thinking` / `working` / `replying` / `approval`；工具在跑时 `quiet`                                        | 单行实时状态，固定 28px 高：移植自 Cycle v2 的 `MorphLoader`（`react/loader/`；一串点，每个状态一种动画，状态之间变形过渡、可打断，`--cycle-accent`；`approval` 慢游动、琥珀金）+ 文字 + live region 外的 `tabular-nums` 整轮耗时（≥ 1s 显现，`approval` 时不显示）；进来与换字同一拍淡入，离开立即；文字不呼吸；`prefers-reduced-motion` 下 loader 静止                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `PlanList`               | 自建（`plan.tsx`，移植自 Rare UI `Task list`，保留版权与出处）                      | `pending`（虚线环）/ `in_progress`（橙色虚线环缓转）/ `completed`（橙色实心圆打勾、划线、移到未完成的下面） | 按 Cycle 的密度画：不用卡片，一行一条，在输入框托盘里与上方那行同字号（`meta`）；agent 标记完成时依次打勾、划线，再下移（各 ≤200ms，去掉原组件的弹跳与抖动）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `ToolRow` & `WorkCard`   | 自建（`tool.tsx` / `turn.tsx`）                                                     | `pending` / `in_progress` / `completed` / `failed` / `cancelled`                                            | 单次调用为 `ToolRow`；连续两次以上聚合为 `WorkCard`（垂直细线串联子行）；**任何时候都不画图标**（没有类型图标、圆点、转圈、红叉、展开箭头），纯文字，颜色 `--cycle-ink-secondary`，悬停加深到正文色；在跑靠动词时态和计时说，失败靠红字和 `failed` 说，能展开靠悬停底色和 `aria-expanded`（CYCL-139，决定笔记 [`2026-11-23-tool-rows-are-text-only`](.agents/notes/2026-11-23-tool-rows-are-text-only.md)）；工作卡展开后子行缩进 1.5rem（与行展开内容同一级），左边一条细竖线；失败行整行红色并写明 `failed`，和别的行一样默认收起，失败到达时也不自己展开（决定笔记 [`2026-11-24-failed-tool-calls-stay-closed`](.agents/notes/2026-11-24-failed-tool-calls-stay-closed.md)）；展开区的命令 / 输出 / 错误各为一块 `Surface/Sunken`，带小标题与 `Copy`，结束状态、`Show in Files`、diff 标题也只用文字                                                                                                                           |
| `Plan` & `PlanStrip`     | 自建（`plan.tsx`）                                                                  | `pending` / `in_progress` / `completed`                                                                     | 列表画法见 `PlanList`；对话里是一行 `Plan · 1 of 3 done`（排成工具行，点开是列表）；有未完成项时输入框上方一条 `Surface/Card` 细条 `1/3 + 正在做的那项`，全部完成即消失                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `FormCard`               | 自建（`form.tsx`）                                                                  | `disabled`、必填未填、含画不了的必填字段                                                                    | 与 `PermissionCard` 同位同材质，**顶边 3px 用 `accent`**（是提问，不是警示）；问题：大写淡色小标题 + 加粗问题 + 整行可点的选项（圆点单选 / 方框多选，选中为 accent 边 + 8% 底）+ 一行 `Other`；问题区卡内滚动，`Answer`（`solid`）/ `Skip`（`outline`）/ `Dismiss`（`ghost`）固定在底                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `PermissionCard`         | 自建（`permission.tsx`）                                                            | `disabled`                                                                                                  | `Surface/Popover` + 3px 顶部 `attention` 边条；标题 + 可滚动等宽命令区（最多 8 行）+ `Allow once`（`solid`，标出快捷键）+ 其他 `outline` + 最右 `ghost` `Dismiss`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `Dialog` / `AlertDialog` | `@ui-sdk/react` + `dialogs.tsx`                                                     | 表单弹窗 / 信息弹窗 / 破坏性确认弹窗                                                                        | `Surface/Dialog` + `--cycle-scrim`；非破坏性支持 Esc 关闭并将焦点还回触发源                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `Lightbox`               | 自建（`lightbox.tsx`，基于 ui-sdk `Dialog`）                                        | 一张 / 一条消息里多张、放大缩小、拖动、Copy / Download 的完成与失败                                         | 对话里的图片点开放大（CYCL-212）：盖住整个窗口（含标题栏，非拖动区），深浅色下都是深色遮罩 `--cycle-scrim-lightbox`，内容区透明、图片不装进卡片；控件用 `color-scheme: dark` 画成深色。右上一组圆形图标按钮 Copy / Download / Close（`Tip` 命名，红绿灯在左上，那里不放东西），底部居中胶囊 `− 百分比 +`。初始适应窗口、小图不放大超过 100%，缩放 10%–800%：按钮、`+` `−` `0`、ctrl/cmd 加滚轮与触控板捏合；放大后拖动或滚动看其余部分。Esc、点遮罩或 Close 关闭，焦点还回缩略图；同一条消息的多张图用 ←/→ 或两侧按钮切换。输入框里已添加的图片（CYCL-221）点缩略图同样在这里打开，几张之间可切换，关闭后焦点回到输入框接着写；缩略图本身是按钮，角上的移除按钮与它分开，点移除不会打开。Copy 经 main 写系统剪贴板（GIF/WebP 先在页面转成 PNG），Download 经 main 弹系统保存框、只写到人选的路径；按下后图标变勾、名字变 `Copied` / `Saved` 约 1.5 秒，读屏同时被告知。出现 `--cycle-motion-enter` 淡入加轻微放大，减少动效时静止 |
| `Icons`                  | `icons.tsx`（iconmcp 线性 16 单位网格）                                             | `size` 16（控件内）/ 20（空状态），`1.5px` 描边，`currentColor`                                             | 集中维护，禁止内联 SVG；仅图标按钮必须用 `Tip` 命名（见上）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

---

## 第 4 层：设计范式（Patterns）

新增功能或调整页面时，必须优先套用以下最小任务范式，不在局部另起交互逻辑：

### 4.1 窗口与侧栏导航范式

- **窗口尺寸**：默认 `1200×800`，最小 `720×480`。窗口是一个分栏组（`SplitLayout`）：侧栏、对话区（最小 400px），以及打开时的右侧面板（CYCL-89/90）。
- **macOS 标题栏**：`titleBarStyle: "hiddenInset"`，红绿灯位于侧栏左上角（`trafficLightPosition` `x: 17`：14px 的关闭按钮中心距左 24px，与侧栏图标列中心对齐）；侧栏折叠时主区头部自动留出左侧避让（`5.5rem`）且可拖动。
- **侧栏三段结构**（默认 `256px`，可拖动 `200–360px` 并记忆，`⌘B` 或按钮折叠）：
  - **网格**：侧栏左右内边距 `8px`，行内边距 `8px`。纵向只有两条起始线：前导边 `16px`（图标、会话的 agent logo、工作区切换器、分组标签），文字线 `40px`（16px 前导列 + 8px 间距；动作行标签、会话标题、`Show N more` / `Show archived`）。分隔线随行内缩，不贯穿全宽：一条在顶段动作与工作区切换器之间，一条在底段之上。分组标签用 `meta` 字号、常规字重、淡色。
  - **顶段（固定）**：`New`（`⌘N`）与 `Search`（`⌘K`）`ghost` 行（可访问名称仍是 New session / Search sessions）、`Connectors` 与 `Loop`（点开始终进跨项目 Overview，有待处理 Notice 时行尾带角标）入口；分隔线之下是当前工作区的 `WorkspaceSwitcher` + 工作位置 `"…"` 菜单；当本地 workspace 的 git remote 匹配到某个 Loop Project（按规范化 `owner/name`）时，在其下以细底边隔出 `Kanban` 与 `Timeline` 两项（见 §4.7）；如有断线/重连工作位置，在此展示两行状态块（状态点+名称+`Retry` / 最多三行原因）。
  - **中段（独立滚动，保底 `10rem`）**：当前选中 workspace 的会话列表，分组顺序固定为 **`Pinned` → `Needs you` → `Running` → `Today` → `Yesterday` → `Earlier`**（置顶的会话留在 `Pinned`，不管它在做什么，状态点照常；置顶只存在本机渲染进程的 `localStorage`，按工作位置+会话，删除会话时一并清掉，`pins.ts`）（本地日界线，按 `updatedAt` 排序）；每项目默认展示 20 条（有状态标记或当前打开的永远展示），底部附 `Show N more sessions`（切换 workspace/工作位置时重置）与 `Show archived`。窗口极矮时改为整栏滚动，确保底部不裁切。
  - **会话行**：左侧 16px 前导列放会话所属 agent 的 logo（`agent-logos.tsx`，取自 dashboardicons.com；工作位置只有一个 agent 时不显示，但仍留出这一列；会话头部标题前也放同一个 logo），标题常规字重、`ink-secondary`，等你 / 未读 / 当前打开的标题为 500 字重、`ink`，中间标题（放不下末尾淡出），行尾是状态点（等你、在跑、未读，有标记时替换掉时间），没有标记时是会话最后变化的相对时间（`updatedAt`，`session-time.tsx`）：`meta` 字号、淡色、等宽数字，按界面语言写，一列时间不逐行重复 "ago"（`now` / `5m` / `3h` / `1d` / `4d`，中文 `现在` / `5分钟` / `3小时` / `1天` / `4天`；不到一天写小时，一周内写天，再早写日期 `Nov 3` / `11月3日`，跨年带年份）；指针悬停在行上（或它的菜单开着）时，行尾的时间换成两个仅图标的按钮：置顶 / 取消置顶（`PinIcon` / `UnpinIcon`），和 `More actions` 菜单（置顶、重命名、归档/恢复、删除；删除走 `destructive` 确认）。两个按钮不占 Tab 停靠点，方向键仍只在行间走；键盘上同样的操作在会话头部的 `Session actions` 菜单里。全页共用一个每分钟走一次的时钟，只重画时间，不重画列表。旧 daemon 不给 `updatedAt` 时不显示。
  - **底段（固定）**：登录的账号（首字母头像 + 名字，整行是按钮）。点开向上弹出账号菜单：顶部是名字和邮箱，然后是 `Settings`（`⌘,`），`Check for updates` 一行（右侧右对齐显示当前版本号；有被推迟的更新、或开发版不能更新时，这一行改写为相应状态），最后是 `Sign out`（先确认）。登录离线或被服务端登出时，名字后带一个警示图标。
- **折叠恢复**：展开时 `SidebarIcon` 开关在侧栏顶行右端（与主区头部同高，Mac 上与红绿灯同行），不放进主区；折叠后它出现在主区头部，确保无需快捷键也能用鼠标打开侧栏。按钮与 `⌘B` 折叠/展开时侧栏宽度以 `--cycle-motion-disclosure` 滑动（拖动、窗口缩放时不动）。

### 4.2 会话切换与工作区范式

- **一次一个 workspace**：一个 workspace = `(locationId, cwd)`。Switcher 按工作位置分组（本机在前，仅一个工作位置时不显示分组头），远程工作位置带 `ServerIcon` 与可访问名称；同名目录在不同工作位置或同一工作位置多级重名时自动补全前缀/工作位置名区分。
- **跨区提醒**：Switcher 右侧淡色底方块角标（标记色数字 + 同色 14% 底，不用实心色块抢过工作区名）显示**其他 workspace** 中最紧急一类的计数（优先级：`needs-you > running > background > unread`），完整分布写入 `aria-label`。
- **断线态**：断线工作位置的会话列表灰显并附 tooltip 说明原因；已打开过有缓存的会话仍可阅读并编辑草稿（断线横幅提示“重连后恢复”），无法新开未读会话。

### 4.3 新建空白会话与文件夹信任范式

- **先写后建**：点击 `New session` 打开居中的 `BlankConversationView`，直到发出第一条消息才依次调用 `session/new` 与 `session/prompt`，未发出前不污染侧栏。
- **草稿保留**：空白页草稿使用独立持久键（`BLANK_KEY`），切换工作位置或目录时不丢失已输入文字；若创建 session 失败，消息退回空白框并保留焦点；若 session 已建好但发送失败，打开该 session 并把消息退回该 session 的草稿框。
- **文件夹信任前置**：发出首条消息前，若目标目录未做过信任决定且 daemon 支持 `trust` 能力，阻塞弹出 `Trust this folder?`（展示真实路径与风险说明），提供 `Back` / `Start without trusting` / `Trust and start`。

### 4.4 对话阅读、流式输出与输入范式

- **头部**：固定 `42px` 一行，无底线，左侧会话标题（`13px / 600`，`Open Runde`）；会话在 worktree 里时标题后跟 worktree 的文件夹名（等宽、淡色，如 `wt-ac88664c`，完整路径在悬停标题里），不在 worktree 里时不写路径：工作区已经写在侧栏的切换器上，标题栏不再重复（2026-11-28，负责人）。右侧 `"…"` 菜单（`Rename` / `Archive` / `Delete`）。
- **会话提示栏**（2026-11-28，负责人）：关于**这个会话**、但不属于某一条消息的话，都放在标题栏下面的提示栏里（`ShellNotices` 里的 `NoticeLine`，一事一行），不放在输入框上方的托盘里，也不另画一种条。出错用红、挡路用琥珀，只是建议或说明用不带色相的 `info`；顺序是失败 → 警示 → `info`。每行至多一个动词动作（`ghost`，不用 `outline` 或 `solid`：提示不该比对话抢眼）加一个关闭。现有两条 `info`：对话很长或闲置到缓存过期时建议 `Continue in new session`（CYC-279；会话空闲、且它起的后台任务都结束后才出现，后台的结果要回到这个会话）；从 Loop 时间轴打开的会话写明来处并给 `Back to Timeline`。以后同类的会话级提示（建议换模型、建议压缩之类）照此加一行。输入框上方的托盘只放与**正在写的这条消息**有关的东西（计划条、排队的消息、发不出去的原因、拖放、附件报错）。
- **就地重命名**：会话标题不开弹窗，就地变成输入框（`rename-field.tsx`）：点头部标题或菜单 `Rename`，侧栏的行双击或 `F2`（工作位置不在线的行不行）。打开时全选原标题；`Enter`（先问 `isComposing`，中文输入法确认词时不算）或离开输入框保存，`Esc` 放弃并恢复；空的或没改不发请求。保存后立即显示新标题，等列表跟上；失败时标题恢复原样，原因就地显示（头部在标题后，侧栏在行内标题下），几秒后消失。按键结束时焦点回到标题或行。
- **Turn 切块与对话内容规则（CYCL-14，详见 [docs/conversation-content.md](docs/conversation-content.md)）**：
  - 按 daemon 日志的 `stopReason` 切分 turn（`--cycle-gap-turn` 隔开问题起止）；思考是否显示由会话的展示模式决定（会话设置里的“展示模式”，按会话存在本机，默认“普通”）：普通不显示思考，输出中由 StepLine 写“思考中…”；详细则把思考原文直接显示在发生的位置，按 Markdown 引用的样式（左边线）、斜体、次要文字颜色，走与回复同一条清洗路径；思考框最多 8 行高，超出在框内滚动（不折叠，滚到头后滚轮继续带动对话），有更多内容的那一侧边缘淡出（滚动驱动的遮罩，左边引用线不淡），可滚动时键盘能聚焦，焦点环画在引用框上；写的时候跟着最新内容，读者往上翻了就停在原处（CYCL-132，负责人定）；没有文字的思考（旧会话里 Claude Code 没给思考原文）不显示；思考不打断连续工具流，有文字的思考显示时 StepLine 不再重复写“思考中”；未正常结束的 turn 拎出末尾失败工具并附原因块（`turn-end`）。
  - **工具行只有文字，不用任何图标**（CYCL-139）：状态靠文字（动词时态、计时、红色的 `failed`），次要文字色；一段调用展开后子行缩进，左边细竖线。
  - **有 `description` 优先展示**：Bash / Monitor / Agent 的单行短说明（≤ 160 字）用正文字体，**行上只有这句**，不再跟命令/路径（命令/路径的第一行在行的提示里，也给读屏；全文在展开后：命令块或输入；负责人定，CYCL-137），放不下时在末尾淡出；没有时用“动词 + 摘要”。StepLine 与进行中卡片同步遵循。
  - **`@` 提及不画两遍**：用户消息中带 `cycle/mention` 的 `resource_link` 当正文中仍含 `@path` 时不重复渲染；其余链接渲染为 `[名字]`。提及的是另一个 session（`cycle://session/`）时，正文里的 `@标题` 画成带对话图标的 `mention-chip`，正文已不含它时也单独画出 chip。
  - **文件工具（Edit / Write / Read / Glob / Grep）**：按 ACP `diff` 与 `_meta["cycle/toolResult"]`（协议 §9）渲染、不硬编码工具名——Edit 仅显示本次调用的增删计数（`+2 −1`，新建为 `Created +N`），展开显示带行号与浅绿/浅红底的 diff（省去首段 `@@`，段间 `⋯`，上限 400 行，不再重复输入 JSON，过大或空文件给出明确提示）；Read 写出行范围/总行数（含读取图片直接展示）；Glob/Grep 写出文件数与匹配数/行数（截断时带 `+`）；输入中仅含行上已显示的字段时展开不再重复。
  - **命令（Bash / Monitor）**：行上只在没照常跑完时多写一句（`interrupted`、`exited with code 2`、`ran past 2 min, now in the background`、`in the background`）；有退出码含义（`returnCodeInterpretation`）时显示模型看到的原文。展开为三块，与行的文字左对齐：命令（不再是输入 JSON）、输出、标准错误（另一块，标题 `Stderr`；来自 `_meta["cycle/stream"]: "stderr"`；调用失败时标题和内容为红，成功时多是警告或进度，不标红；Claude Code 自己追加的 `Shell cwd was reset to …` 不显示），各带 `Copy`（经 main 的 `copyText`，页面无剪贴板权限，失败不显示 `Copied`）。长输出只显示末 40 行，上方 `Show N earlier lines`；超过 20,000 字时保留末尾。
  - **子 agent 是一张自己的卡片（CYCL-217）**：`Surface/Card`，与代码审查卡同一材质，像"一个同事在干活"，不是又一行工具调用。卡头一行：状态标记（在跑是 `MorphLoader`，完成对勾、失败圆圈加竖杠、停止方块，形状加文字，不只靠颜色）、任务标题、agent 类型标签（后台的再加一个虚线边 `Background` 标签）、右侧淡色的 `Working · 12s · 4 steps` / `Done · 41 sec · 9 steps`，在跑且能停时最右是 `outline` 的 `Stop` 按钮（在卡头这个可展开的按钮之外）。默认收起（失败也不自己打开），卡头下一行写它正在做什么、失败原因，回来后是回答开头几行加渐隐。展开依次是：任务（三行，`Show the whole task` 展开全文）、`What it did`（紧凑时间线：细竖线加圆点，命令组折成一行，它自己的话小一档）、`Result`，各段之间一条细线。并行的子 agent 各一张卡，各自展开、各自停。对话里同时只有一个 loader（`loader-claim.ts`）：状态行在说话时归它，否则归最早开始、还在跑的子 agent 卡片，其余在跑的卡片是一个静止的空心环。
  - **压缩上下文是一行**（同 notice）：`Compacting the context…` → `Context compacted`。
  - **agent 的 Markdown（CYCL-53，决定笔记 [`2026-11-22-conversation-markdown-rules`](.agents/notes/2026-11-22-conversation-markdown-rules.md)）**：回复的块之间统一 12px（CYCL-125，对齐 old-cycle），块自身不再带外边距；标题落在四档字阶（h1/h2 为 `title`，其余为 `body`，均 600）；行内代码为 `ui` 字号、`--cycle-ink-code` 色、浅底；链接 `--cycle-link` 加浅下划线；代码块正文为 `ui` 字号，有语言时标题栏下一条轻分隔线；表格不画卡片，表头一条圆角色带（`surface-message`），行间 `border-subtle` 细线，过宽时在自身内横向滚动；分隔线为 `border-subtle`；有序、无序列表的标记都悬在文字外侧，任务列表以勾选框代替圆点；引用不用斜体，左侧 2px 线；表格单元格按词换行、最小 6rem，表头不换行；无语言的代码块不画标题栏，Copy 浮在右上角。代码块不设高度上限：超过 30 行且第一次画出来就完整的块只显示前 12 行，末尾淡出，下方是 `Show all N lines`；在屏幕上流着写出来的块保持完整。流式时一条回复不换树（始终 streaming 模式），从开头看着写的回复新字逐字淡入（160ms，积压不超过 200ms，减少动态效果时不淡入，CYCL-126），半截表格和末尾孤立的标记先不显示；跟随底部时，内容晚到的长高也跟着。外部链接点击后先确认，确认框显示完整地址；相对链接只显示文字。
  - **计划**：见第 3 层 `Plan & PlanStrip`；agent 自己的事务（ACP `kind` 为 `think`：改计划的 TodoWrite、TaskCreate、TaskUpdate，SDK 查可用工具的 ToolSearch）不成行，进行中也不，失败的照常；只读计划的（TaskGet、TaskList）照常成行。提出的计划（输入有 `plan`，如 ExitPlanMode）动词为 `Proposed a plan`，展开为 Markdown 正文；提问（输入有 `questions`）动词为 `Asked`，摘要为问题。均按输入的形状判断，不看工具名。
  - **Web、MCP 与其余工具**：WebFetch 写状态码与大小（`404 · 1.5 kB`，4xx/5xx 为红字）；WebSearch 展开为模型的话加结果列表（标题是强调色链接，只放行 http/https/mailto，由主进程交给系统浏览器打开；后跟淡色站点名；长标题换行）。MCP 工具用 agent 给的 `title`（`server · tool`），页面不解析工具名；页面不认识的工具，摘要取输入里第一行短文字（≤ 120 字、单行）。
  - **工具折叠状态保持**：连续工具调用从 1 个变为 2 个以上时保留用户已手动展开的状态；展开态下的长输入/输出与代理消息支持快捷复制。
  - **消息的 Copy**：人发的消息和已结束回合的回复下方各有一个仅图标的 Copy（`Tip` 命名，悬停或焦点在内时显出，`--cycle-motion-state` 淡入；位置始终留着，显隐不挪动内容）。回复的 Copy 只在回合最后一条有文字的 agent 消息下出现一次，复制这一回合 agent 写的全部文字（Markdown 原文，段间空行）；回合进行中不出现。代码块的 Copy 也是我们自己画的、经 main 的 `copyText`（Streamdown 自带的写页面剪贴板，页面没有这个权限）。按下后图标变勾、名字变 `Copied` 约 1.5 秒，读屏同时被告知，不弹 toast。
  - **失败后重新发送（CYCL-48）**：三种失败三种反馈。**turn 失败**（`stopReason: "error"`：API 报错、额度、认证、agent 退出、daemon 停止）在回合尾的红色原因后给两个小按钮，只在最后一个 turn、这一 turn 里有人说过话、之后没有新内容时出现：`Try again`（outline）把这一 turn 的消息（文字、图片、`@` 提及，插话也在内，合成一条）原样作为新的 `session/prompt` 一键发出；`Edit message`（ghost，次要）不直接发，而是把消息放回输入框最前面、输入框取得焦点，由人核对、可改，再像普通消息一样发出。两条路都照常重新询问权限，不沿用之前的批准。`Try again` 在断线或 agent 正在工作时禁用，并在按钮下方用 meta 字号写明原因（`Connect to the location to try again.` / `The agent is working. Try again once it stops.`），按钮用 `aria-describedby` 指向它；发不出去时消息退回输入框，不丢。这一 turn 里已经开始过会改东西的工具（ACP `kind` 为 `execute`/`edit`/`delete`/`move`，没离开 `pending` 的不算）时，两个按钮都先弹确认说明用过哪些、再发可能再做一遍，焦点在 `Cancel`，主按钮与触发它的按钮同名（`Try again` / `Put the message back`），用 `solid` 而非 `destructive`（再发不是删除）。**工具本身失败**留在工具行。**agent 自己重试请求**（`notice` 带 `_meta["cycle/retry"]`）不成行，只在它是进行中 turn 的最后一项时让 StepLine 写 `The request failed, trying again (2 of 10)…`，turn 有了新内容就消失；不给任何按钮。
  - **提问是表单**：agent 的提问（`AskUserQuestion`、MCP 的 elicitation）以 `FormCard` 出现在权限区；只发回填了的字段（main 再按 schema 的字段过滤）；什么都没填、`required` 字段未填、数字不合 schema（非整数、超出 `minimum`/`maximum`）时 `Send answers` 不可点；一个字段都画不了或必填字段画不了时写明只能跳过。
  - **StepLine**：turn 进行中时在末尾一直有这一行（等待批准 / 思考中 / 工作中 / 写回复中），固定 28px 高，出现和换内容都不挪动别的东西，防止“静默卡死感”（CYCL-215，规则取自 Cycle v2 的 StatusBar，决定笔记 [`2026-11-23-status-line-morph-loader`](.agents/notes/2026-11-23-status-line-morph-loader.md)）。**工具在跑时它安静**：保留行高，不画 loader 也不画计时，只给读屏一句文字；那次调用的工具行（或合起来的工作卡那一行）自己有计时，所以对话里同时只有一个“在跑”的信号、一个计时。文字防闪烁（CYCL-129，规则取自 old-cycle）：换一个步骤至少等 150ms，正在显示的至少停 650ms，一闪而过的工具不会让它说话；连续的工具调用是同一段安静；等待批准和 turn 结束立即生效；loader 自己的状态另有 600ms 的停留（`hold.ts`）。计时是整轮的：从页面第一次看到这一轮算起，按 `会话:turn:N` 记住，审批、工具、行重新画出来都接着计；单个工具的用时只在工具行上（满 1 秒才出现）。**轮与轮之间、后台还有东西在跑时**（后台子 agent、后台命令、Monitor 等，不含定时调用）：同一位置换成一条安静的后台行，`后台 N 个在运行 · 名称、名称`，次要文字色；在跑的全是后台子 agent、且它们的卡片都在屏幕上时只写数量，不写名称（卡片自己写着名字和状态，同一屏不说两遍；卡片滚走后名称回来；`in-view.ts`）；标记用侧栏同款强调色空心圆，3.2s 慢呼吸（减少动效时静止），不用 loader、不计时、不抢 loader、不是 live region，只在 daemon 也说后台有东西在跑（`cycle/background` > 0）时出现，告诉人会话还活着、但 agent 不在干活、可以输入。整行是按钮，点开会话的概览面板；新一轮开始时让位给正常状态行，最后一个结束时立即消失。决定笔记 [`2026-11-24-background-alive`](.agents/notes/2026-11-24-background-alive.md)。
  - **消息时间**：用户消息写发送时间，turn 结束时最后一条回复写完成时间（各自日志记录的 `cycle/ts`，协议 §5）。`meta` 字号、muted 色的相对时间（`3 minutes ago` / `3分钟前`，一周后写日期），和 Copy 同在消息下方那一行（用户消息的在 Copy 左边，回复的在右边），随这一行在指针移到这一块上或键盘焦点到它时显出（`--cycle-motion-state`）；回复的时间只在 turn 结束后出现，`Tip` 给完整的本地日期时间。时间未知（旧 daemon）时什么都不画，不拿收到的时刻代替。
- **长会话虚拟化与滚动锚定（CYC-464）**：
  - 仅挂载可视区域及其上下约 800px 范围内的块，视口外未挂载区域由等高占位 spacer 撑起，取消原有的 60 块截断窗口与 `Show earlier` 按钮；块高通过 `ResizeObserver` 实测并随时修正，含已展开卡片（`aria-expanded="true"`）的块保持固定挂载；页面内存中记住最近 50 个会话的阅读位置、实测块高与固定块；离末尾超过 240px 时，视口底部（输入框正上方）浮出圆形 `Back to bottom`（向下箭头，`Tip` 命名；sticky、零高度占位，出现与消失都不挪动内容；`--cycle-motion-enter` 淡入）；离开期间末尾来了新内容时右上角加强调色圆点，名字随之说明；点击平滑滚回末尾（减少动效时直接跳），途中又有内容到达则滚动结束后补到真正的末尾，焦点留在对话里。
- **Composer 三段式与排队/插话**：
  - **上方拓展区（`composer-extensions`）**：无内容时不占高度；有内容时作为略内缩的衔接托盘停靠于输入区顶边，每类拓展严格占一行并由细线分隔（活跃 `PlanStrip`、排队消息 `queued`、离线/阻塞状态、拖拽提示、附件报错）。
  - **中间输入区（`composer-box`）**：克制微边（`--cycle-border-default`）+ 顶部硬件高光；聚焦时只把边框向 `--cycle-input-border` 加深一档、托起一点阴影（`--cycle-focus-composer`），不叠光晕、不画外圈线和内描边（CYCL-75：输入框一天里大部分时间都有焦点，焦点只是提示）；高对比模式下用 `--cycle-input-border`，强制色模式下用系统 `Highlight` 轮廓。圆角统一用 `--cycle-radius-composer`（16px）：一行（42px，含边框）和展开后都是同一个圆角矩形，两种状态之间不跳变。默认单行（左 `+` 添加附件[仅声明 `image` 能力时显示]、中 Lexical Markdown 输入框、右侧动作：空闲时一个圆形发送按钮，空态中性柔灰、有内容亮安全橙；运行时 Queue / Send now / Stop 并排在同一行，不因按钮多而变高）；只有输入超出一行、出现换行或添加附件时才展开为三行布局（附件卡片在上、2 行内容区、底部动作栏），且不闪烁回弹。框内按钮（`+`、Send、Stop、Queue）画成 28px 高，点击区靠透明伪元素外扩到 32px；`+` 默认就有与 Queue 相同的浅底（`surface-hover`），悬停深一档（`surface-selected`），禁用时保留底色、符号变 `ink-disabled`，高对比模式下 `+` 与 Queue 加 `input-border` 边（CYCL-214）。按钮离框边一行和多行时都是 6px，展开时 `+` 和 Send 不挪位；正文离框内沿 16px（多行，以及没有 `+` 的单行），附件行与正文左对齐。`/` 与 `@` 的候选菜单以整个输入框为宽（不是输入格），长文件名末尾省略，目录提示最多占 40%；`@` 后文件夹里什么都没有时明说。
  - **下方工具区（`composer-tools`）**：框外无边框紧凑一行（芯片与用量环 24px 高、`meta` 字号与行高、图标 12–14px，点击区上下各外扩 4px 到 32px，CYCL-214）；左侧放置权限模式芯片（带盾牌图标；完整会话设置收进头部 `"…"` 菜单），右侧放置 Model 芯片、Effort 芯片与 Fluid UI 风格弹性 `ContextMeter` 用量环（欠阻尼弹簧同步弧线与百分比，满额轻膨；它是按钮，点开一个 `Popover`，与模型、权限的菜单同一种 `Surface/Popover`（`context-details.tsx`），像 `/context` 一样直接列数字：总量与比例、分段条、每部分一行（强调色由深到浅的单一色相，压缩预留用墨色，剩余留空），再列自动压缩点、费用与压缩次数，全部 `meta` 字号、等宽数字，不写说明；只有无数据、压缩中、压缩前三种状态写一行字；订阅账号时底部再列 Plan usage（每个限额一行比例与重置时间加细条，平时墨色，快到用注意色，到了用危险色）；压缩后未更新时底圈改虚线、弧线变淡）。
  - **发送与草稿**：文本草稿持久化到 `localStorage`（按工作位置+会话键隔离），图片、附加的文件与 `@` 链接保持在内存；附加的文本文件和 PDF（agent 声明 `embeddedContext` 时）在输入框里是带文件名、大小和移除按钮的小片，发出后在对话里只是带文件名的小片，内容从不渲染；发送失败或被退回时自动放回输入框前端，不丢内容。
  - **命令与提及**：行首 `/` 触发 agent 命令候选；`@` 触发工作区文件搜索，发送时附带 `resource_link`；daemon 支持时同一菜单另有 Sessions 一组（同一工作位置的其他 session，最近在前），两组时各带小标题。

### 4.5 表单弹窗与破坏性确认范式

- **表单弹窗（添加/编辑工作位置、添加连接器、Agent 默认设置）**：
  - 必须包裹 `<form onSubmit>`，支持在输入框内按 `Enter` 提交；
  - 打开时自动聚焦首个有效输入字段；
  - 底部操作行右对齐，**取消在左，主确认按钮在右**；提交中禁用按钮并就地展示失败原因。
- **破坏性确认弹窗（删除会话、移除连接器、移除远端工作位置、升级应用/Daemon 中断提示）**：
  - 必须经由 `AlertDialog` 确认；
  - 不可逆删除/移除操作的主确认按钮必须使用 `destructive` 语义样式（禁止使用 `solid` 强调色主按钮），且按钮文案采用“动词 + 对象”（如 `Delete session`、`Remove location`）；
  - 打开时默认焦点落在 `Cancel` 上，防止连续两次回车误删。

### 4.6 空、加载、断线与错误反馈范式

- 每一块界面必须完整覆盖 **空、加载、出错、断线/重连、超长内容、超多数量** 六态。
- **错误三要素**：发生了什么 + 原样等宽可选择的系统/远端原因 + 下一步操作按钮（`Connect again` / `Try again` / 编辑配置 / 重读）。用 `StateBlock`，不再手搭。错误发生就地展示，不依赖会自动消失的 toast。
- **空状态有出口**：任何空状态（无会话、无工作位置、无可用 agent）都不能只有一句静态描述，必须写明原因/下一步并就地提供直接动作按钮（如 `New session` 或连接/排查指引）。

### 4.7 窗口外壳与页面范式（外壳 CYC-530、设置页 CYCL-56、Connectors 页 CYCL-82、Loop CYC-500）

- **什么时候用**：属于应用、不属于某个会话的一组设置或管理界面（Settings、Connectors）。单个对象的增改仍用表单弹窗（§4.5），开在页面上面。
- **外壳**（`AppShell`，`shell.tsx`，CYC-530）：会话、Loop、设置、Connectors 是同一个外壳里的不同地方（`app-pages.ts` 的 `Place`，同一时间只显示一个），在它们之间切换时侧栏边界、顶行和标题栏不动（CYCL-219）。外壳画所有地方都一样的部分：侧栏顶行（与标题栏同高，折叠按钮在右端，Mac 上与红绿灯同行）、侧栏底部（应用通知、账号菜单）、主区标题栏（42px，macOS 上可拖动窗口；侧栏收起时最左是展开按钮，并为红绿灯让出 `5.5rem`），以及标题栏下提示的顺序：侧栏收起时下移的应用通知 → 全局错误条（会话不用它，在会话提示里说）→ 地方自己的提示。地方只说自己的部分：侧栏里顶行之下的内容（`ShellSidebar`）、标题（`ShellTitle`）、标题栏右侧的动作（`ShellTools`）、提示（`ShellNotices`）和正文。会话与 Loop 共用同一条侧栏（顶部全局动作 `New` / `Search` / `Connectors` / `Loop` + 下方当前工作区及其项目视图与会话列表），切换视图时焦点不丢。会话一直挂载，切到别处时只是隐藏（`hidden` 加 `inert`）；从 Loop 打开的页面下 Loop 也保持挂载。依据见 `.agents/notes/2026-11-27-one-window-shell-for-every-place.md`。
- **版式**（`PageLayout`）：设置和 Connectors 是外壳里的页面。侧栏仍是窗口自己的侧栏，宽度、拖动和折叠（`⌘B`、按钮、窗口变窄时自动收起）与会话里相同；顶行下是返回行（`Back to sessions`，从 Loop 打开时是 `Back to Loop`，行尾写 `Esc`），其下是页名（`meta` 淡色）和分区导航；分区是侧栏行的样子（28px 高，选中为 `surface-selected`），侧栏收起时分区导航随侧栏收起，从标题栏的展开按钮找回。标题栏写分区名（会话标题的字号字重），全局错误条在它下面；再下面是只有它滚动的正文，与对话同一条居中列宽（`--cycle-measure`）。
- **Loop 入口与工作区工作台**（CYC-533、CYC-534）：侧栏顶部全局操作区并列 `New` / `Search` / `Connectors` / `Loop`，点 `Loop` 在主区打开跨项目的 Overview（带待处理 Notice 计数角标，选中态用 `surface-selected`）；下方由工作区切换器选择当前项目，当本地工作区的 git remote（归一化为 `owner/name`）匹配到 Loop 项目时，在工作区切换器下方、会话列表上方展示 `Kanban` 与 `Timeline` 两个项目视图入口（选中为 `surface-selected`；Loop 服务离线时置灰并写 `Offline`），下方以轻分隔线衔接普通会话列表；未接入 Loop 的普通目录不显示这两项。Loop 自动创建的会话（通过 `_meta["cycle/origin"]` 与项目时间轴已知会话集合识别）默认从侧栏会话列表、工作区未读角标与全局搜索中抽离，集中在项目 `Timeline` 页按时间轴（Today / Yesterday / Earlier）展示 Plan 轮次与 Dev / Research 工单各步进展；支持状态与类型筛选、工单搜索、分页加载，点击步骤直接打开对应会话并在顶部提供一键 `Back to Timeline` 返回原项目时间轴。主区标题栏写 `Overview` 或 `<项目> / Kanban`、`<项目> / Timeline`、`<项目> / <工单号>`，右侧会话面板在 Loop 视图下不显示。点任意会话、新建会话、搜索选中或工单抽屉里的「和这张工单对话」都切回会话，原草稿与滚动位置保持不变；`⌘B` 可折叠侧栏；`Esc` 只关闭工单抽屉或清除批量选择，不退出 Loop。
- **Loop 看板：执行看板、需求池与 Epic 进度三段分离**。看板放不进居中列宽（`--cycle-measure`）：正文区撑满并填满视口高度（720px 最小窗口也无根页面横向滚动条）。顶部一行工具栏左侧用 `SegmentedControl` 在 **`Board`（执行看板）**、**`Backlog`（需求池）** 与 **`Epics`（Epic 进度，无父单时不出现）** 之间切换，后跟搜索与优先级筛选，右侧在 `Backlog` / `Epics` 下提供分组全部展开/收起及刷新；紧急 `Needs you` 提示条（不含运营建议）与工具栏同宽对齐，非工单项目提醒纯文字呈现，行尾给 `Open Console` 出口。**`Board` 视图**展示非 Backlog 的执行流转列（从左到右：待办、进行中、评审、阻塞、完成、取消），每列各自独立纵向排列（列宽 `14.5rem–18.5rem`，靠左紧凑排布，不拉伸铺满超宽屏，**不提供手动列收起/展开**），不画跨列子网格；标准四阶段（主待办 `Todo`、主进行中 `In Progress`、评审 `In Review`、主完成 `Done`）常驻展开（空列安静提示「这里没有工单」，`Done` 直接展示两行紧凑已完成卡片），异常与归档列（`Paused`、`Blocked`、`Canceled`）仅在有卡片时出现；父单容器不作为列内卡片计数。**卡片采用信号优先（Signal-first）结构，不堆砌描述性长文或分割线**：顶行左侧是类型信号点/图标（Bug / Research / Design / Feature）与工单号，右侧是异常优先信号图标（有关联紧急 Notice 或未满足预检时亮琥珀/珊瑚红警示图标，正常就绪不标绿字，悬停读完整本地化原因）与三格优先级信号柱/紧急图标，鼠标悬停或键盘聚焦时原位切换为紧凑图标操作按钮（`退回 Backlog`、`放回 Todo`、`对话`，零高度跳变）；中段紧接最多两行完整标题；底行安静展示运行阶段呼吸圆点加短耗时、执行图进度环加 `passed/total`、弱化的 `↳ 父 Epic 标题`（不重复印父单号）及在列时长；Loop 正在做的卡片描边用 `accent`，列间移动带 `200ms` 位移过渡（只动 `transform` 与 `opacity`）。**`Backlog` 视图**在整宽列表（最大 `66rem`）内按「置顶待批准卡片（完整原因与常驻 `Approve`/`Return`）→ 各 Epic 折叠卡片组（左箭头专职折叠，点编号或标题直接打开父单抽屉而不误触收起）→ 其他散单」排布；单行列表工单号定宽对齐，行尾用绿点标已就绪、图标标类型与优先级，悬停或聚焦就地切换图标操作。**`Epics` 视图**按离开工远近列出全部父单 `Surface/Card`，展示完成进度、各列计数及名下全部子单当前所处列。点任意卡片或行从右侧滑入工单抽屉（看板容器 `overflow: clip` 配合 `preventScroll` 聚焦，滑入滑出零横向抖动，`Esc` 关闭）；工单不拖拽、无换列菜单，状态变更与批准均先确认。
- **Loop Console：左边一张列表，右边停靠工单**。也撑满内容区。左边顶上是一个分段筛选（`All`、`Needs you`、`Running`、`Up next`、`Done today`，后四项带数；`Needs you` 的数不为零时用 `attention` 色），下面依次是这几组；行是平的：没有卡片外框和分隔线，指针经过才有底色，正在右边显示的那一行用 `surface-selected`。一组为空时在 `All` 下不出现，单独选中它时写一句空状态。容器宽于 62rem 时，被选中的工单停靠在右边（就是看板的那个抽屉，没有遮罩，列表仍可操作），没选时右边写一句 `Choose a ticket to see it here.`；更窄时抽屉照旧盖在列表上。Overview 仍用居中列宽与 `PageGroup`/`PageRows` 卡片。
- **分区内容**：`PageGroup`（可选的小标题、一行说明、右上至多一个作用于整组的 `outline` 动作）里放 `PageRows`（一张 `Surface/Card`，行间细线）；每行 `PageRow` 左边是名字和一行 `meta` 说明，右边是控件（开关、选择器、按钮、行尾菜单），系统原话单独一块等宽放在行下。需要整块表单时用 `page-form`（最宽 `24rem`）。即时生效的设置用开关或选择器，不放保存按钮；要一起提交的表单才有一个 `solid` 的保存，成功后在按钮旁写一个词。
- **只读清单**：快捷键分区是行的列表，行尾是按键帽（`Surface/Sunken`，`meta` 字号，一键一帽），没有可操作的控件。
- **进出**：`⌘,` 或侧栏底部按钮进入，焦点落在当前分区的导航项上（侧栏收起时不移焦点）；`Esc`、返回行或再按 `⌘,` 离开，回到打开它的地方（会话，或 Loop），焦点回到打开它的按钮。页面上面开着弹窗或菜单时 `Esc` 只关它们。会话（以及从 Loop 打开时的 Loop）在页面下保持原样，不重新加载。没有前进后退的历史。再次进入回到上次的分区。Connectors 页由侧栏顶段的 `Connectors` 行进入（没有快捷键），离开的方式相同；同一时间只有一个页面，在它上面按 `⌘,` 换到设置页。
- **页面级的选择**：一个页面的各分区共用的选择（Connectors 页管理哪个工作位置）放在分区顶部单独一行 `PageRow`，只在有得选时出现；换分区不变。
- **状态**：全局错误条在页面标题栏下同样显示；分区自己的空、加载、出错、断线用 `StateBlock`（`inline`，靠左）。

### 4.8 命令面板与全局搜索范式

- `⌘K` 打开跨工作位置、跨 workspace 的会话搜索（匹配标题、文件夹、agent、工作位置名，含已归档会话），底部附新建会话快捷入口；全文内容搜索预留在 daemon 侧扩展。

---

## 第 5 层：语义决策体系（Decision Trees & Do / Don't）

### 5.1 什么时候用什么组件 / 反馈层？

```text
需要打断用户或获得明确授权？
├─ 是，且为不可逆破坏或中断正在运行的任务 ──▶ AlertDialog（ConfirmDialog，destructive 主按钮，焦点落 Cancel）
├─ 是，agent 等待单次/永久工具权限批准   ──▶ PermissionCard（吸附在输入框上方，不遮挡最近对话）
├─ 是，agent 提出问题要人回答（表单）     ──▶ FormCard（同一位置，accent 顶边，可 Skip）
└─ 否，不阻断当前编辑：
   ├─ 属于全局/工作位置/应用级状态（断线、更新、版本过旧、全局错误） ──▶ 顶部 Banner（带左竖条，不自动消失）
   ├─ 属于当前会话的状态或建议（位置断线、操作失败、对话太长、从哪里打开） ──▶ 标题栏下的会话提示栏 NoticeLine（error / warning / info）
   ├─ 属于某个输入或列表项的校验/执行失败（附件超限、连接器报错） ──▶ 就地 inline alert / hint
   └─ 属于用户未注视的后台会话状态变化（Needs you / 完成 / 异常退出） ──▶ 系统桌面通知 + 侧栏/Switcher 角标
```

### 5.2 截断与溢出策略（区分文本语义）

| 内容类型                                              | 策略                                                                                         | 理由                                                           |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| **会话标题、工作位置名、连接器名、工具动词摘要**      | 单行，超长时末尾渐隐（`--cycle-fade-end`）+ `title` 悬停全称                                 | 最具辨识度的字词在开头                                         |
| **文件路径（头部 `session-where`、连接器地址/命令）** | 优先保留尾部目录/文件名（中间省略或左端截断）+ `title` 悬停完整路径                          | 路径最有区别度的仓库名和文件名在末尾，末尾淡出反而抹掉关键信息 |
| **代码块、表格、命令输入输出、错误原话**              | 代码块/表格独立横向滚动；错误原话与路径 `overflow-wrap: anywhere` 换行且 `user-select: text` | 绝不撑破 48rem 内容列或触发根页面横向滚动                      |

### 5.3 动作权重 Do / Don't

- **Do**：主工作区同一视图内至多保留一个 `solid` 主操作（`Send` 或 `Allow once`）；次要按钮用 `outline`；工具栏、行内、导航类用 `ghost`。
- **Do**：空状态允许提供一个明确的引导按钮（`outline` 或轻量主动作），让用户就地开始，而不必四处找入口。
- **Do**：模态确认弹窗的取消在左、主动作在右；不可逆删除用 `destructive`，常规确认/保存用 `solid`。
- **Don't**：不要把危险设置（如免确认权限模式）画成毫无区别的普通灰字；必须有明确的警示色标记。
- **Don't**：不要隐藏设置芯片的所有交互线索；保持无边框的安静感的同时，保留轻量悬停底色或极淡下拉指示。

### 5.4 键盘与焦点规范（Do / Don't）

| 按键                               | 动作与适用范围                                                                                                            | 边界条件                                                                                                           |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `⌘N` / `Ctrl+N`                    | 打开空白新会话                                                                                                            | 至少有一个已连接工作位置时可用                                                                                     |
| `⌘K` / `Ctrl+K`                    | 打开跨工作位置会话搜索                                                                                                    | 全局可用                                                                                                           |
| `⌘,` / `Ctrl+,`                    | 打开/关闭设置页                                                                                                           | 全局可用；有模态对话框时让位；整窗页面（设置页、Connectors 页）打开时其余全局快捷键里只有 `⌘N`、`⌘K` 生效          |
| `⌘B` / `Ctrl+B`                    | 展开/折叠侧栏                                                                                                             | 全局可用（主区头部同步提供可点击图标按钮）                                                                         |
| `⌘\` / `Ctrl+\`                    | 打开/关闭当前会话的右侧面板                                                                                               | 有打开的会话时可用（会话头部右侧同步提供图标按钮）；有模态对话框时让位                                             |
| `⌘L` / `Ctrl+L`                    | 聚焦主输入框                                                                                                              | 当前有打开会话或空白会话时可用                                                                                     |
| `⌘[` / `⌘]`                        | 上一个 / 下一个会话                                                                                                       | 严格按侧栏可见列表顺序，自动跳过断线且未加载的会话                                                                 |
| `⌘.` / `Ctrl+.`                    | 停止当前正在运行的回合                                                                                                    | 仅当前工作位置已连接且 `activity !== "idle"` 时                                                                    |
| `⌘Return`                          | 批准当前第一张权限卡的 `Allow once`                                                                                       | **即使焦点在输入框中也应生效**（输入框不使用 `⌘Return` 发送/换行），仅在存在模态对话框时让位                       |
| `Enter` / `⌘Enter` / `Shift+Enter` | 发送（运行中可插话时插话，否则排队） / 运行中排队、空闲时发送（权限待答时归权限卡的 Allow once） / 换行（`Alt+Enter` 同） | **必须先检查 `@ui-sdk/core` 的 `isComposing(event)`**，禁止用原生 `event.isComposing`，确保中文 IME 选词回车不误发 |
| `Esc`                              | 逐层关闭：候选菜单 → 模态对话框（焦点归还触发处）→ 整窗页面                                                               | 在纯输入状态且无弹窗/菜单时不清空草稿                                                                              |
| `↑` / `↓`                          | 光标在首/末块时召回历史发送消息；候选菜单打开时切换候选项                                                                 | 候选菜单优先消费上下键                                                                                             |

---

## 附录 A：状态画廊（Visual Regression）

```bash
bun packages/ui/gallery/shoot.ts                                  # 所有场景，浅色和深色，1200x800
bun packages/ui/gallery/shoot.ts permission --themes dark         # 指定场景和主题
bun packages/ui/gallery/shoot.ts --sizes 1200x800,720x480 --all   # 加拍最小窗口宽度 720，列出每张
bun packages/ui/gallery/shoot.ts permission --crop "[role=dialog]" --format webp --max-width 960   # 裁剪、webp、限宽(文件名带 .crop;webp 质量 100)
```

画廊在无界面的 Chromium 中运行（Playwright，每张图一个新的浏览器上下文，2 倍像素，不开窗口、不抢焦点），检查根页面溢出、控制台错误、焦点环与列表首项可见性。在浏览器中预览：`bun packages/ui/gallery/build.ts`，再 `bun scripts/serve-dir.ts packages/ui/gallery/dist`，打开它给出的地址（加 `?s=<场景>` 或 `?s=tokens`）；直接打开文件不行，模块脚本不从 file:// 加载。

核心场景（定义在 `packages/ui/gallery/scenarios.ts`）：`tokens`、`empty`、`empty-conversation`、`conversation`、`streaming`、`permission`、`permission-queue`、`turn-error`、`turn-error-changed`、`turn-error-resent`、`turn-retrying`、`parallel`、`reconnected`、`history-0.3.4`（CYCL-50 的对照样例：并行调用、断线续接、旧历史回放）、`host-down`、`host-reconnecting`、`session-reconnecting`、`notice-continue`（会话提示栏的 `info` 行与标题栏的 worktree 名）、`many-sessions`、`update-available`、`update-failed`、`daemon-old`、`new-session`、`dialog-add-host`、`dialog-agent-defaults`、`long`、`long-back`、`session-focus`、`turns`、`files`（文件工具的 diff 与计数）、`work`（命令输出与错误、子 agent、压缩、计划条）、`ask`（提问表单）、`web`（搜索结果链接、抓取失败、MCP 与未知工具）、`markdown` / `markdown-top` / `markdown-stream` / `markdown-streaming` / `markdown-link`（CYCL-53 的对照样例：长回答的版式与折叠、逐批流式时视图停在底部且块不重画、链接确认）等。

## 附录 B：代码配色（Shiki）

代码块由 `@streamdown/code`（Shiki JS 正则引擎，无需 WASM，CSP 不变）按需分包高亮。用户在设置页 `Appearance → Code colours` 中选择（即时生效，下方示例代码随之变化）：

| 选择                 | 浅色 / 深色主题                                            | 最低文字对比度（浅 / 深） | 低于 4.5:1 的文字色个数（浅 / 深） |
| -------------------- | ---------------------------------------------------------- | ------------------------- | ---------------------------------- |
| GitHub（默认）       | `github-light-default` / `github-dark-default`             | 4.55 / 6.44               | 0 / 0                              |
| GitHub high contrast | `github-light-high-contrast` / `github-dark-high-contrast` | 5.04 / 9.34               | 0 / 0                              |
| VS Code              | `light-plus` / `dark-plus`                                 | 3.54 / 3.65               | 1 / 1                              |
| One                  | `one-light` / `one-dark-pro`                               | 2.58 / 3.27               | 6 / 2                              |
| Catppuccin           | `catppuccin-latte` / `catppuccin-mocha`                    | 2.62 / 7.01               | 12 / 0                             |

默认两套主题全部文字色均通过 WCAG AA（4.5:1）。

## 附录 C：语言、文案与 i18n（decision 0012）

- **语言**：界面有 English 和简体中文（CYCL-79），在设置页 General 里选，默认跟随系统；每种语言用它自己的名字列出。中文目录是 `packages/ui/src/messages/zh-CN.ts`，键与 en-US 相同（类型检查缺漏），缺的键回退到 en-US。中文文案同样写事实、不用感叹号和空话；`agent`、`Cycle`、`MCP`、`OAuth`、`ssh` 和按键名不译。
- **源语言为 `en-US`**（句首大写，其余小写，不用 Title Case、感叹号、emoji、破折号或空话），新界面文字全部写入 `packages/ui/src/messages/en-US.ts`，组件使用 `t("key")`；门禁棘轮 `scan-copy.mjs --i18n` 只减不增。
- **整句与复数**：变化参数用 `{placeholder}`，数量用复数消息，数字/日期/单位用 `Intl`（`t.number` / `t.date`）。
- **术语统一**：session 在哪跑统一叫 location（选择器和设置分区写 "Work in"，中文"工作位置"；不用 `host`、`environment`）、`session`、`agent`、`turn`、`permission`。
- **不翻译的数据**：agent 输出、daemon/ssh 错误原话、命令、路径、版本号。
- **版式弹性**：预留约 40% 的翻译变长空间；将来支持 RTL 时需把 `padding-left` 等迁为逻辑属性（`padding-inline-start`）。

## 附录 D：桌面端通知规则

- 窗口不在前台时，主进程在每次读取会话列表后通过纯函数 `attentionOf(之前, 现在)` 对状态差发系统通知：_Waiting for your answer_（`requires_action`）、_Waiting for your next message_（从运行/等待变为 idle，或首次出现的未读已完成会话）、_The agent stopped unexpectedly_（运行/等待变为 stopped，静默释放的空闲会话不报）。
- 断线重连后只报 `requires_action`，不误报历史完成或释放。点击通知激活应用并聚焦对应会话；若工作位置已断开或会话已删除则静默忽略。

## 附录 E：当前实现状态与已知待办

这里不再维护清单：未完成的设计待办在追踪器(itsaplan)里按工单跟踪(原清单里未完成的见 CYC-519、CYC-522～529,全文搜索见 CYC-111);已完成的条目见 git 历史。
