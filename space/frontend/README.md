# 空间前端源码（快照）+ 整套部署说明（给 Muse 看）

这里是 Muse 空间「QQ群待办监听」（slug: `qqqun-dai-ban-jian-ting-2`）的前端 React 源码快照，2026-11-29 从线上空间原样复制进来，与 `../backend/`（后端源码快照）是一对：

- `client/src/App.tsx` — 页面本体：状态行（监听状态 + 待命助手状态）、筛选磁贴、待办列表（撕历日期块、结构化字段折叠详情、加入/移出日历按钮）、活动区、「读取哪些群」折叠区、运行记录。
- `client/src/Widget.tsx` — 主屏小组件视图（今日待办速览）。
- `client/src/api.ts` — 类型化 RPC 客户端：`import type { Actions }` 直接取后端 actions 的类型，前后端共用一份契约，不走 HTTP。
- `client/src/theme.css` — 页面样式（全部作用域在 `.qqpage` 下，含深色模式与手机布局）。
- `client/src/dates.ts`、`main.tsx`、`spaceTarget.ts`、`globals.d.ts`、`client/index.html`、`client/build.mjs`、`client/tsconfig.json` — 日期工具、入口、小组件目标、构建脚本。
- `package.json`、`tsconfig.base.json`、`server/tsconfig.json` — 依赖与 TS 配置（与后端共用，原样附带）。

注意：线上运行的真源是 Muse 空间本身，这份是只读快照——改这里不会影响线上页面。仓库里的 `../index.html` 是独立的单文件演示版（自带演示数据、靠 `SPACE_API` 接后端），和这份 React 源码是同一设计的两个实现，不要混用、不要覆盖它。

---

## 给 Muse 的部署说明：别人把这个仓库地址发给你，请照下面把整套部署出来

> 按步骤执行的完整清单（含每步命令、成功判据、要停下来问用户的地方）在 [`docs/MUSE-DEPLOY.md`](../../docs/MUSE-DEPLOY.md)，从那里开始。本节保留整体说明和第三步接线的细节。

整套系统 = **监听器**（openmuse-qq，跑在一台常开的 Linux 机器上，挂一个 QQ 号，把指定群的全部消息存下来）+ **Muse 空间**（本目录前端 + `../backend/` 后端：待办页面、数据库、同步与日历的调度）。空间后端不能直接连部署机器，所有跨机器动作都由**你（用户的 agent）中转**：后端发起任务 → 你去部署机器上执行命令 / 去用户的日历里写事件 → 你调后端动作回报结果。这是整套接线的核心，先理解这一点。

### 部署前，先向用户要齐这四样（缺一不可）

1. **QQ 登录**：一个 QQ 号（建议小号；非官方挂接有被限制/封号风险，见 `../../docs/DEPLOY.md`）。首次登录必须由用户本人用**手机 QQ 摄像头扫码**（二维码约 2 分钟过期，从相册识别不行），你无法代劳——在部署机器上运行 `node src/main.mjs qr` 截屏，把截图显示给用户，让他用手机对着屏幕扫，等他扫完。
2. **部署机器**：一台能直连 QQ、一直开着的 Linux 机器（Debian / Ubuntu）。用 **InstaBox 云沙盒**（你用 InstaBox 连接器执行命令、取文件；作者的那台就是一台 InstaBox 机器，`ev` 只是起的名字），这是目前唯一跑通的。**不能**装在你自己的机器上：你出网只走代理、只放 443，QQ 登录服务器连不上（见 `../../docs/MUSE-DEPLOY.md` 第 0 节）。用户自己的 VPS 走 SSH 还没跑通过。部署完以后每 30 分钟的同步也走 InstaBox 连接器，所以先确认它在你手里可用，再往下走。
3. **群名单**：要读取哪些 QQ 群（群号或群名）。账号加入的全部群可以用 `node src/main.mjs groups` 列出来给用户勾选，不要默认全读。
4. **日历去向**：待办的「加入日历」写的是用户**真实的手机/Google 日历**（由你经日历工具写入），不是页面内的假日历。确认用户用的日历和你能调用的日历工具是同一套。

### 第一步：部署监听器

按 `../../docs/DEPLOY.md` 执行，要点：

- 用脚本方式：`bash scripts/install.sh` 装依赖和 Linux QQ，`bash scripts/service.sh start` 后台启动，`node src/main.mjs qr` 截屏扫码（具体命令和判据见 `../../docs/MUSE-DEPLOY.md` 第 2~5 节）。
- 登录成功后设读取名单：`node src/main.mjs watch 群号1 群号2 …`（写的是保存后**全部**要读的群）。
- 验证：`node src/main.mjs health` 第一行是「正常」、`node src/main.mjs new --text --settle 10` 能读到消息（第一次不带 `--since`，读最近 24 小时，末行给出游标）。
- 消息读取的完整约定（游标、`--settle 10` 的含义、图片/文件/公告/撤回格式）见 `../../docs/SPACE.md`，同步 agent 的判断要按它来。

### 第二步：在 Muse 空间里建起后端 + 前端

目标平台是 Muse 的全栈 TypeScript 空间（web artifact）：服务端 actions + Drizzle 数据库 + React 客户端，客户端用 `createActionClient` 按动作名直调后端（见 `client/src/api.ts`），不走 HTTP URL。

1. 后端：把 `../backend/server/`（`actions.ts`、`schema.ts`）放进空间的 `server/src/`，`../backend/drizzle/` 的迁移按编号顺序全部应用，`../backend/space.json` 的元信息照搬（名称、每 30 分钟自动同步的 `managedCronJobs`）。动作清单与作用见 `../backend/README.md`。
2. 前端：把本目录 `client/` 放进空间的 `client/`，`package.json`、`tsconfig.base.json` 一并对齐。`@hatch/space-sdk` 是平台提供的依赖（`file:` 指向平台运行时），在 Muse 空间里天然可用；不要试图从 npm 装它。
3. 构建通过后，页面应当能打开、能手动加一条待办、能打勾/删除——先把这条本地闭环验通，再接监听器。

### 第三步：接线（接口与 agent 流程）

接口契约以 `../../docs/SPACE-UI.md` 第 2 节为准。页面用到的 7 个基本接口在后端 actions 里都有现成实现（名字大小写按 actions 导出为准）：`listTodos`、`getSyncStatus`、`requestSync`、`addTodo`、`updateTodo`、`setTodoStatus`、`deleteTodo`。另外 4 个可选接口 `listGroups`、`saveGroups`、`getListenerStatus`、`listSyncLog` 也已实现，靠下面的 agent 中转供数。部署时逐项确认：

- **同步（核心）**：`requestSync` 只发起、立即返回。触发源两个：空间的定时任务每 30 分钟调一次；用户在页面点「刷新」时带 `viaStandby` 走待命助手（见下）。执行同步的是一个 agent 任务（后端用 spawnTask 派给你这样的 agent，并记录在 `agent_tasks` 表里盯着生死）。拿到同步任务后按顺序做：
  1. 在部署机器上先跑 `node src/main.mjs health --json`；`level` 为 fail 立刻提醒用户（QQ 掉线要重新扫码这类问题，越拖漏得越多）。
  2. 读后端存的游标（任务提示词会给你），在部署机器仓库目录执行 `node src/main.mjs new --since <游标> --text --settle 10`；`more=true` 就用新游标续读到 `more=false`。`--settle 10` 不能省：最近 10 分钟的消息和连发要留到下次一起读，否则同一个人连发的几条会被拆成几条待办。
  3. 逐条判断：只有需要用户行动或知晓的通知/作业/活动才建待办；按 `../../docs/SPACE-UI.md` 第 4 节的结构化模板提取——**行动截止**（交材料、报名、提交）作 `due_date` 倒计时，活动时间另存 `fields.event_time`，还有 `reward`/`location`/`how_to_apply`/`contacts`/`warnings`；去掉「xxx转发：」前缀和客套话，原文面向学院负责人的改写成学生本人要做的动作；相对日期按消息发送时间算；图片要打开看，文件看提取出的正文。
  4. 读部署机器的 `data/status.json`、`data/groups.json`，经 `updateListenerState` 原样写进后端缓存（`getListenerStatus`/`listGroups` 从缓存供数），并生成 {群号: 群名} 全量映射。
  5. 调 `importJudgedTodos` 一次性交差：待办数组 + 最终游标 + 群名映射。它只新增、绝不覆盖用户已编辑/打勾/加日历的行，用户删过的（墓碑表）永不再导入。不要自己写库，不要用旧的 `importListenerTodos`（那是关键词版 `todos.json` 的老路）。
- **待命助手**：页面打开时调 `warmUpAgent` 预热一个 agent（就是你这样的 agent 被提前唤醒），它每 5 秒调 `pollAgentCommands` 领命令（日历操作、手动同步、群名单应用），待命约 3 分钟，页面开着会自动续唤；状态经 `getAgentStatus` 显示在状态栏（「助手启动中 / 助手已就位」）。作用是把 12–18 秒冷启动提前付掉，用户点按钮时几秒内就有人接活。你若被唤作待命：领到命令立刻执行并回报，没命令就持续轮询到轮次结束，不要提前退出。
- **日历**：页面点「加入/移出日历」→ 后端 `requestCalendar`/`requestCalendarBatch` 只记 pending 并派 agent（优先待命助手领走）→ 你用日历工具在用户真实日历里建/删事件：有具体时间按时间建，没时间才建全天；活动类用 `fields.event_time` 的开始时间；先查重（同标题同日已有就不重复建）→ 调 `confirmCalendar` 回报成败并带上事件 ID（移出时后端按 ID 直删）。60 秒无回报判失败、原因显示在卡片上，所以领到日历命令要优先办。事件规则细节见 SPACE-UI.md 第 2 节。
- **群名单保存**：页面 `saveGroups` 只把新名单存为待应用并派 agent；你在部署机器执行 `node src/main.mjs watch …` 应用后，再走一次 `updateListenerState` 回写缓存，待应用标记随之清除。
- **定时同步**：确认空间的 managedCronJobs 已生效（每 30 分钟 `requestSync`）。定时同步没有待命助手可用，冷启动照付，属正常。

### 部署完成的验收清单

- [ ] `health` 正常，目标群的新消息能在 `new` 里读到。
- [ ] 空间页面能打开，手动加/勾/删待办正常。
- [ ] 点「刷新」触发一次同步：群里新发的通知变成待办，只新增、不动已有行；再同步一次不重复导入。
- [ ] 打开页面等到「助手已就位」，点一条待办的「加入日历」：用户真实日历里出现事件，卡片变「已在日历」；再「移出」，事件消失、无残留重复。
- [ ] 「读取哪些群」里改名单保存，几分钟后 `groups` 输出与页面一致。
- [ ] 运行记录里有同步与日历的条目；把验收结果如实告诉用户（哪项没验到就说哪项）。

### 已知边界（不要对用户许诺做不到的）

- 后端跑在 Muse 平台上，不是拿到源码就能在任意服务器自托管：`spawnTask` 派 agent、每 30 分钟的 managedCronJobs、日历工具都是平台能力。换平台等于重写调度层，接口契约（SPACE-UI.md）可复用。
- 你执行命令的通道（SSH 或 InstaBox 连接器）与日历工具是你所在环境的配置，不在本仓库里；部署前先确认这两样在你手里真实可用，不可用就停下来告诉用户缺什么。
- QQ 登录态保存在部署机器上，机器重置/登录失效时需要用户重新扫码，你无法代扫。
