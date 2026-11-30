# 待办页面接入说明

> 给要接入待办页面的人或 AI 助手（Muse 或其他个人 AI）看。页面代码是 [`space/index.html`](../space/index.html)；消息怎么读取见 [SPACE.md](SPACE.md)。
> 页面只要求后端有 7 个基本接口，另外 4 个是可选接口。字段名以 Muse 空间现有的表为准。

## 1. 页面代码

`space/index.html` 是完整的单个文件，HTML、CSS、JS 都在里面：不用构建，没有 npm 依赖，不请求任何外部资源（字体用系统自带的）。

脚本从上往下分为：

| 部分 | 内容 | 接入时是否要改 |
| --- | --- | --- |
| `SPACE_API` 和 `call(op, params)` | 页面和后端之间唯一的通道 | 要：指向你的后端，或改成你的平台调用服务端函数的方式 |
| `fromSpace(record)` 等读取函数 | 把后端返回的记录转换成页面内部的结构，能识别第 3 节列出的别名 | 字段名不在第 3 节的别名里时，在这里加一个 |
| `DEMO` 和 `demoCall()` | 内置的演示后端，`SPACE_API` 为空时使用；数据格式与第 3 节相同 | 不用改 |
| 其余部分（渲染、按钮、状态） | 界面本身 | 不用改 |

时间一律按北京时间显示（脚本里的 `TZ = 'Asia/Shanghai'`）。

### 页面行为（用户定）

以下界面习惯是用户定的，改页面时不要改掉（以当前实际页面为准，2026-11-29 核实；之前这里写的「全部 ▾」下拉和标题上方「来自：群名」在页面和仓库里都没有实现，已按实际页面改回）：

- 页面只留状态、数字和待办本身，不写说明文字。
- 筛选行是五块并排磁贴，从左到右为「待处理、已加日历、已完成、已过期、全部」，每块带数字；默认选中「待处理」；没有下拉。
- 每条待办标题下方 meta 行显示群名芯片和发送时间；无群名时显示「自己加的」。
- 卡片上的日历按钮文案是「已在日历 / 加入日历」。
- 日历报错红字占满卡片宽度正常换行（不要挤成窄条）。
- 卡片只显示 3–4 行：标题、截止倒计时、一句话待办、活动时间一行；奖励、地点、报名方式、联系人、注意事项收进折叠的「详情」里，点开再看；联系人默认折叠。
- 日历操作是乐观更新：点下立刻显示目标状态并标同步中，失败回滚并提示原因，重复点击排队。
- 打开页面时先预热一个待命助手：状态栏最前面显示「助手启动中 / 助手已就位」，待命约 3 分钟，页面开着时轮次结束自动再唤一个；这期间点加入/移出日历直接由它执行，不用再等冷启动。

## 2. 后端接口

约定：每个接口是一次 `POST <SPACE_API>/<接口名>`，请求体和响应体都是 JSON。出错时返回非 2xx 状态码，或返回 `{ "error": "给人看的原因" }`，页面会显示原因并撤回刚才在界面上的改动。接口不存在时返回 404（405、501 也算），页面据此隐藏可选功能。

### 基本接口（7 个，Muse 空间已有）

| 接口 | 参数 | 返回 | 说明 |
| --- | --- | --- | --- |
| `listtodos` | `{}` | `{ "todos": Todo[] }`，也接受直接返回数组 | 所有未删除的待办和活动，用 `kind` 区分；分组和筛选由页面完成 |
| `getsyncstatus` | `{}` | `{ "syncing": false, "lastSyncAt": …, "added": 3, "error": null }` | `added` 是最近一次同步新增的条数，`error` 是最近一次同步失败的原因。也认 `last_sync_at`、`added_count`、`last_error` |
| `requestsync` | `{}` | 任意 | 只负责发起，立即返回。页面随后每 1.5 秒调用一次 `getsyncstatus`，直到 `syncing` 为 `false`（最多等 90 秒），再调用 `listtodos` |
| `addtodo` | `{ "title": "买实验器材", "due_date": "2026-12-12" 或 null, "due_time": "18:00" 或 null }` | `{ "todo": Todo }` | 新建的记录。没有返回记录时，页面重新调用 `listtodos` |
| `updatetodo` | `{ "id": …, 只包含改动的字段 }` | `{ "todo": Todo }` | 可能出现的字段：`title`；`due_date` 和 `due_time`（总是一起出现）；`in_calendar`；`fields`（结构化字段对象）。没有传的字段不要动。日历的处理见下 |
| `settodostatus` | `{ "id": …, "status": "done" }` | `{ "todo": Todo }` | `status` 为 `"open"` 或 `"done"`；撤销时会把原来的值送回 |
| `deletetodo` | `{ "id": … }` | 任意 | 页面在 5 秒撤销时间过后才发出；用户在这之前关闭页面时立即发出。所以不需要「恢复」接口。删除后同一条消息不能再被导入，见第 4 节 |

- `id` 按 `listtodos` 返回的原样传回：数字仍然是数字。
- 写操作的返回值：`{ "todo": 记录 }` 或直接返回记录都可以；返回其他内容时，页面保留自己的改动。

**加入日历**通过 `updatetodo` 的 `in_calendar` 字段完成，不需要单独的接口：

- `in_calendar: true`：把这条待办放进日历，时间是 `due_date` + `due_time`；没有 `due_time` 时按全天处理。`false`：从日历中移除。
- 没有截止日期的待办，页面会先让用户选一个日期（时间可选），连同 `in_calendar: true` 一起发送，这个日期同时成为截止日期。
- 写日历如果要等 AI 下次运行才能完成，后端可以先保存 `in_calendar`，由 AI 在同步时补上。这时后端要能区分「已写进日历」和「等待写入」，例如另外保存日历事件的 id。
- 返回的记录里 `in_calendar` 必须是新的值，否则页面会提示「后端没有保存日历标记」并撤回改动。

**待命助手与超时（2026-11-29）**：

- 打开页面即预热一个待命助手（冷启动提前跑完），每 5 秒轮询后端有没有命令，待命约 3 分钟；页面开着时轮次结束自动再唤一个。状态栏最前面显示「助手启动中 / 助手已就位」。这期间的加入/移出日历不再新起任务，由待命助手几秒内接走执行（实测一条移出从点下到确认 26 秒，全程没付冷启动）。
- 日历操作挂起（pending）60 秒无回音就判失败：卡片回滚并显示原因（「等了 1 分钟没有回音（处理任务可能中途停了），请再试一次」），按钮可立即重试；`listsynclog` 记一条（待办标题 + 等了多少秒，不重复记）。超时后迟到的确认仍有效（翻成成功，日志标「迟到的回报」）；没有对应请求的确认忽略。
- 任务生死：任何后台任务中途死了，后端几秒内就能查到，卡片判失败、写明原因记进日志；任务压根没启动起来立刻报错，不再傻等。教训：之前 pending 最长 10 分钟才判失败且不记日志，2026-11-29「合唱团」（67）、「青春集市」（66）、「实验报告」（68）三次都卡在这。

**时区（硬规则）**：用户时区是中国北京时间（Asia/Shanghai，UTC+8）。建全天事件时，`start_time` 必须用截止日当天的 **UTC 零点**（例如截止 2026-12-02 → `2026-12-02T00:00:00Z`），绝不能用本地午夜换算——本地午夜 12月2日 00:00+08:00 是 12月1日 16:00 UTC，事件会落到前一天。真实教训：2026-11-29「消防法户外宣传活动」截止 12月2日，建日历时用了本地午夜换算，结果事件落在了 12月1日，与待办日期对不上，事后手动挪回 12月2日才修好。

日历事件的其余规则：

- **日期从 `due_date` 字符串取**（`"2026-12-02"` → 年、月、日），不要从任何时间戳换算，这样就不会差一天。
- **全天事件的结束**：需要填结束时间时，用**第二天**的 UTC 零点（截止 2026-12-02 → `2026-12-03T00:00:00Z`），或者时长填一天。不要填和开始相同的时间，也不要填当天 23:59。
- **定时事件**：`due_time` 是北京时间，换成 UTC 要减 8 小时（`2026-12-07` `18:00` → `2026-12-07T10:00:00Z`）；`24:00` 按 `23:59` 处理。时长随意（例如 30 分钟），不设提前提醒。
- **活动按活动时间**：活动（`kind` 为 `activity`，或消息里写了活动时间）有开始时间时，`due_time` 写活动开始时间，建日历用定时事件，不建全天。例：2026-11-29「消防法户外宣传活动」活动时间 12月2日 09:00–12:00、13:30–18:30，`due_time` 记 `09:00`，事件建为 09:00–18:30。活动时间跨多个时段时，事件从最早的开始时间到最晚的结束时间。
- **只建正日子**：日历只在截止日当天建一个事件，不提前建提醒事件；也不设提前提醒。
- **改了日期**：`updatetodo` 带着 `due_date` / `due_time` 来、而这条待办 `in_calendar` 为 `true` 时，用存下的事件 id 把事件挪到新时间（或者删掉旧的、按新时间重建，再存新 id）。待办和日历必须始终是同一天。
- **删除待办**：已经在日历里的待办被删除（`deletetodo`）时，用存下的事件 id 把事件一起删掉。页面的 5 秒撤销在 `deletetodo` 发出之前，所以收到 `deletetodo` 时用户已经确认删除。
- **打勾不动日历**：`settodostatus` 只改状态，事件保留。
- **事件已经不在了**（用户在手机日历里删了）：移出、挪动、删除时找不到事件，当作已经完成，不要报错；挪动时按新时间重建。

`importlistenertodos`、`seedtodos`、`summarizeexistingtodos`、`repairSyncDuplicates` 是 Muse 空间里的其他接口，页面不调用；其中 `importlistenertodos` 用在同步流程里（第 4 节）。

### 同步 agent 用的接口（页面不调用）

空间后端连不上部署机器时，4 个可选接口要靠同步 agent 中转（见第 7 节）。agent 用下面这个接口把部署机器的状态写进后端缓存：

| 接口 | 参数 | 返回 | 说明 |
| --- | --- | --- | --- |
| `updatelistenerstate` | `{ "status": ListenerStatus, "groups": Group[] }` | 任意 | 同步 agent 把部署机器上 `data/status.json` 和 `data/groups.json` 的内容写进后端缓存，供 `getlistenerstatus` 和 `listgroups` 读取。`status` 里 `host` 是部署机器的名字（如 `ev`）。`groups` 的每一项就是 `data/groups.json` 里的格式（第 3 节）。 |

`savegroups` 的待应用名单也存在后端里：收到新名单后，`savegroups` 先保存为待应用（例如一个 `pending_watch` 字段），并触发一次 agent 同步任务；agent 在部署机器上执行 `node src/main.mjs watch …` 应用，应用完调 `updatelistenerstate` 更新缓存并清掉待应用。`savegroups` 返回时可以带 `{ "pending": true }`，页面下次读 `listgroups` 时看到的就是新名单。

### 可选接口（4 个）

| 接口 | 参数 | 返回 | 后端怎么实现 | 没有这个接口时 |
| --- | --- | --- | --- | --- |
| `listgroups` | `{}` | `{ "groups": Group[] }` | 把部署机器上 `data/groups.json` 的内容原样返回 | 「读取哪些群」显示说明，名单只能在部署机器上用 `watch` 修改 |
| `savegroups` | `{ "watch": ["123456789", "987654321"] }` | 任意 | `watch` 是保存后**全部**要读取的群号。在部署机器上执行 `node src/main.mjs watch 123456789 987654321`（Docker 方式在前面加 `docker compose exec -T openmuse-qq`），程序运行中立即切换名单，不重启 QQ | 保存时提示失败（有 `listgroups` 才会出现保存按钮） |
| `getlistenerstatus` | `{}` | `ListenerStatus` | 返回同步时在部署机器上运行 `node src/main.mjs health --json` 的结果（它包含 `status.json` 的 `state`、`qq`、`watching`），可以再加上 `host`。`state` 换成 `health` 的判断更准：`running` 为 `false` 时按 `stopped` 返回 | 顶部只显示同步状态，不显示「在听 · QQ 号 · N 个群」 |
| `listsynclog` | `{ "limit": 20 }` | `{ "entries": LogEntry[] }`，新的在前 | 后端自己记录的同步和运维日志 | 不显示「运行记录」 |

## 3. 数据字段

### Todo（待办和活动共用）

Muse 空间已确认的字段：`due_date`、`due_time`、`due_text`、`in_calendar`，发送时间是数字时间戳。其余字段名是建议，页面同时识别「也认」一列里的写法。

| 字段 | 类型 / 格式 | 页面用来 | 也认 |
| --- | --- | --- | --- |
| `id` | string 或 number | 主键，调用时原样传回 | `_id` |
| `kind` | `"todo"` 或 `"activity"` | `todo` 进待办列表（能打勾、加日历）；`activity` 进「活动与第二课堂」。缺省为 `todo` | |
| `title` | string | 一句话标题，例如「第三次作业完成」 | |
| `detail` | string | 一句话待办：要做什么、交给谁；结构化信息进 `fields` | `description`、`summary`、`note` |
| `due_date` | `"YYYY-MM-DD"` 或 null | 行动截止日期（交材料/报名/提交截止）；活动开始时间不进这里，进 `fields.event_time` | `dueDate`。没有 `due_date` 时也认 `due` / `due_at` / `deadline`，可以是完整时间，或 `todos.json` 的 `"2026-12-07 晚"` 写法 |
| `fields` | object | 结构化字段（没有就空字符串）：`event_time`（活动时间）、`reward`（奖励/学分）、`location`（地点）、`how_to_apply`（报名方式/平台）、`contacts`（联系人/QQ 群）、`warnings`（禁止/注意事项） | 后端一个 `fields` JSON 列存这 6 个子字段；`listtodos` 原样返回，`updatetodo` / `importJudgedTodos` 接受 |
| `due_time` | `"HH:MM"` 或 null | 截止时间。为空表示当天内截止，页面显示「当天截止」，过了当天才算过期 | `dueTime` |
| `due_text` | string 或 null | 消息里描述时间的原话（「周五前」）；没有 `due_date` 时页面显示它 | `dueText`、`due_label` |
| `place` | string 或 null | 活动地点 | `location` |
| `status` | `"open"` 或 `"done"` | 是否打勾。**过期不单独保存**：`open` 且已过截止时间，页面就显示为已过期 | 也认 `"expired"`、`"completed"`，以及布尔或 0/1 的 `done` |
| `tags` | string[] | 标签，例如 `["作业"]` | |
| `badges` | `{ "text": "已报名", "tone": "ok" \| "warn" \| "info" }[]` | 活动上的彩色标记 | |
| `in_calendar` | boolean | 是否在日历里 | `inCalendar`、`calendar`；也认 0/1 |
| `group_name` | string | 来源群名；为空表示用户自己加的 | `groupName`、`source.groupName` |
| `sent_at` | 毫秒时间戳 | 来源消息的发送时间 | 秒级时间戳、ISO 时间；`sentAt`、`message_time`、`created_at` |
| `recalled_at` | 时间戳或 ISO 时间 | 来源消息已被撤回：页面显示「原消息已撤回」，不自动删除 | `recalledAt` |

后端自己用、页面不读的字段（导入和去重需要）：

| 字段 | 含义 |
| --- | --- |
| `message_ids` | 来源消息 id 的数组（`"群号:消息号"`），去重和撤回都靠它。只有一个来源时也可以存成单个 `message_id` |
| `group_id`、`sender` | 来源群号、发消息的人 |
| `created_at`、`updated_at` | 创建、修改时间 |
| `deleted_at` | 删除标记（采用软删除时），`listtodos` 不返回带这个字段的记录 |

### Group（`data/groups.json` 的每一项）

`{ "id": "123456789", "name": "模电课程群", "memberCount": 96, "watched": true, "lastMessageAt": "…" }`，`memberCount`、`lastMessageAt` 可以为 `null`。

### ListenerStatus（`data/status.json`）

`{ "state": "online", "qq": "10001", "watching": ["123456789"], "host": "VPS", … }`。页面用到：`state`、`qq`、群数（`groups` 数字；没有时取 `watching` 数组的长度）、`host`（显示在「运行记录」底部）。`state` 为 `starting`、`waiting_login`、`online`、`offline`（被踢下线，需要人重新登录）、`stopped`、`failed`，页面分别显示启动中、等登录、在听、已掉线、已停止、出错了。

### LogEntry

`{ "at": "…", "text": "同步完成：新增 2 条待办", "internal": false }`，`at` 可以是时间戳或 ISO 时间；`internal: true` 的条目带「运维」标记。

### 从消息生成记录

由 `new` 读到的消息（[SPACE.md](SPACE.md#读取全部新消息)）经 AI 判断后生成：

| 消息记录 | Todo |
| --- | --- |
| `id` | `message_ids`（合并转发里的某一条，用 `"群号:消息号#n"`，n 从 1 开始） |
| `group.id` / `group.name` | `group_id` / `group_name` |
| `sender.name` | `sender`（群公告为「群公告」） |
| `time`（ISO，带 `+08:00`） | `sent_at`：`Date.parse(time)` |
| `text`、`forwarded`、`images`、`files` | AI 阅读后得出 `kind`、`title`、`detail`（一句话待办）、`due_date`（行动截止）、`due_time`、`due_text`、`tags`，以及 `fields` 里的 `event_time` / `reward` / `location` / `how_to_apply` / `contacts` / `warnings`。规则见第 4 节「提取规则（2026-11-29）」。通知常常只在图片或文件里：「通知见图」要打开图片看，`[文件:…]` 要看下一行给出的内容（全文在 `.txt` 里） |
| `"kind": "recall"` 的记录 | 给 `message_ids` 含这个 id（或以 `id#` 开头）的记录写 `recalled_at` |

由 `todos.json` 导入时：

| `todos.json` | Todo |
| --- | --- |
| `message_id` | `message_ids: [message_id]` |
| `title`（原文前 100 字） | `detail`；`title` 由导入时总结 |
| `group_id`、`group_name`、`sender` | 同名字段 |
| `due`：`"2026-12-07"` | `due_date: "2026-12-07"`，`due_time: null` |
| `due`：`"2026-12-07 15:00"` | `due_date: "2026-12-07"`，`due_time: "15:00"` |
| `due`：`"2026-12-07 24:00"` | `due_date: "2026-12-07"`，`due_time: "23:59"` |
| `due`：`"2026-12-07 晚"` | `due_date: "2026-12-07"`，`due_time: null` |
| `due`：`null` | `due_date: null`，`due_time: null` |
| `due_label` | `due_text` |
| `created_at`（UTC 的 ISO 时间） | `sent_at`：`Date.parse(created_at)` |
| `recalled_at` | `recalled_at` |

## 4. 同步和导入

```
定时（例如每 30 分钟）或页面上点「刷新」→ requestsync
  → 先执行 node src/main.mjs health --json：结果存进 getlistenerstatus 的缓存；level 为 fail 时立刻提醒用户（推送），
    为 warn 且连续两次时提醒；同一个问题不要每 30 分钟提醒一次
  → 后端在部署机器上执行 node src/main.mjs new --since <上次的游标> --text --settle 10（游标保存在后端）
  → AI 逐条判断是不是待办或活动（图片打开看，文件看提取出的内容），总结成 title、detail、tags 和截止时间
  → 去重后只新增（Muse 空间里由 importlistenertodos 完成）
  → 保存新游标；更新 getsyncstatus 的 lastSyncAt、added、error；写一条运行记录
```

**建议的命令**：`node src/main.mjs new --since <游标> --text --settle 10`。`--settle 10` 把最近 10 分钟的消息，以及同一个人和它们相隔不到 10 分钟的连发，留到下一次同步再读，游标停在它们前面。这样一个人连发的几条（一个文件加一句说明、拆成两段的通知）会在同一次同步里读到，合成一条待办，不会因为同步正好落在中间被拆成两条。代价是新消息最多晚一个同步周期出现。一个人连续不停地发超过 30 分钟时，最早的部分会先被读走（最多往回留 3 个 settle 周期）。

**合并连发**：同一个人连发的几条合成一条待办时，这几条消息的 id **全部**放进 `message_ids`，不只第一条。去重（下面第 1 条）和撤回都靠它。

**撤回**：`new` 读到「撤回了〔id〕」（`"kind": "recall"`）时，找 `message_ids` 里有这个 id，或者有以 `id#` 开头的项（合并转发里的某一条）的记录，只给它写 `recalled_at`。规则见下面「只新增，不覆盖」的最后一条。

**提取规则（2026-11-29，结构化输出）**：

- **多个时间点拆开**：一条通知里有几个日期时分别输出。行动截止（交材料/报名/提交截止）当 `due_date`，倒计时只认它；活动日期写进 `fields.event_time`，不当截止。旧规则（优先取活动日期当截止）已废止，教训：2026-11-29「青春集市」卡片取了活动开始日 12/9，真正的行动节点是 12/3 前交材料。
- **固定字段输出**：每条待办按 `title` / `detail`（一句话待办：要做什么、交给谁）/ `due_date` / `due_time` / `due_text` / `tags` + `fields`（`event_time`、`reward`、`location`、`how_to_apply`、`contacts`、`warnings`）输出，不生成一整段文字。字段宁空不编，但报名平台、联系人、学分、禁止事项不许丢。
- **去噪**：去掉「xxx转发：」前缀、问候语、表情、「麻烦转发宣传」这类句子，只留关键信息。
- **受众**：原文面向二级学院负责人/老师时，改写成普通同学真正要做的动作（例如「组队并联系学院」），不要照抄面向负责人的原文。
- **例子**（青春集市·摊主招募）：`due_date` 2026-12-03（交材料）；`fields.event_time`「12月9日–12月11日 12:00–17:30」；`fields.reward`「初筛过 +0.5创新学分；联合评审过 +1分并获校赛资格」；`fields.how_to_apply`「大一大二→爱学记；大三大四→到梦空间（须先过初筛）」；`fields.contacts`「QQ群 306596190（过初筛后再加）」；`fields.warnings`「禁止三无、违禁、过期食品、易燃易爆」；`fields.location`「创客空间门口」。

**去重**：候选记录满足任意一条就跳过。

1. **消息 id**：候选的任一 `message_ids` 已经出现在现有记录里，**包括用户删掉的**。这条最可靠，用户改过标题也不受影响。
2. **标题和截止日期**：标题相似（去掉空格和标点后相同，或相似度不低于 0.8），并且截止在同一天（两边都没有截止日期也算同一天）。用来处理同一条通知被不同的人转发、消息 id 不同的情况。
3. **游标**：每次从上次的游标继续读，同一条消息不会读到第二次。

**每周抽查**：每周一次，把空间里全部记录（包括删掉的）的 `message_ids` 交给 `node src/main.mjs review --days 7 --known -`（从标准输入读），把输出的列表发给用户。列出的是关键词规则挑出、但空间里没有记录的消息：可能是漏判的通知，也可能是关键词误挑的闲聊。用户确认是漏掉的，按正常流程新增。见 [SPACE.md](SPACE.md#抽查可能漏掉的通知)。

**只新增，不覆盖**（必须遵守）：

- 导入**只创建新记录**。对已有的记录不调用 `updatetodo`、`settodostatus`、`deletetodo`，不改 `title`、`detail`、`due_date`、`due_time`、`status`、`in_calendar`、`tags`、`fields`。用户打的勾、做的编辑、加的日历，导入一律不碰。
- 用户删掉的待办不能再被导入，页面的删除确认框也是这么告诉用户的。做法二选一：删除时只写 `deleted_at`（软删除），或者另外记住已经导入过的消息 id。
- 过期不需要在导入时处理：存 `status: "open"`，页面会按截止时间显示为已过期。
- **唯一的例外**：来源消息被撤回时，只给对应记录写 `recalled_at`，其他字段一个都不动。已经打勾或编辑过的记录也只加这个标记。这一步可选。

## 5. 每个按钮调用的接口

下表是在浏览器里把每个控件点一遍，记录实际发出的请求得到的（后端实现了全部 11 个接口）。

| 操作 | 调用 |
| --- | --- |
| 打开页面 | `listtodos`、`getlistenerstatus`、`getsyncstatus`、`listsynclog`，并预热待命助手（状态栏显示「助手启动中 / 助手已就位」） |
| 每 5 分钟（后台） | `getlistenerstatus`、`getsyncstatus` |
| 筛选：待处理 / 已加日历 / 已完成 / 已过期 / 全部 | 不调用，页面本地筛选 |
| 过期提醒「去看看」 | 不调用，切换到「已过期」 |
| 打勾 / 取消打勾 | `settodostatus` |
| 打勾后的「撤销」 | `settodostatus`（送回原来的状态） |
| 加入日历（有截止日期） | `updatetodo { id, in_calendar: true }` |
| 加入日历（没有截止日期）→ 选日期 →「加入日历」 | `updatetodo { id, in_calendar: true, due_date, due_time }` |
| 「已在日历」（移出） | `updatetodo { id, in_calendar: false }` |
| 加入或移出日历后的「撤销」 | `updatetodo`，`in_calendar` 改回去 |
| 编辑 → 保存 | `updatetodo`，只带改动的字段（只改标题时只有 `title`） |
| 删除 → 确认删除 | 5 秒后 `deletetodo`（期间关闭页面则立即发出） |
| 删除后的「撤销」（5 秒内） | 不调用 |
| ＋ 自己加一条待办 → 添加 | `addtodo` |
| 刷新 | `requestsync`，然后轮询 `getsyncstatus`，再 `listtodos`、`getlistenerstatus`、`getsyncstatus` |
| 展开「读取哪些群」（第一次） | `listgroups` |
| 群开关、搜索、全部 / 在读 / 不读、还原 | 不调用，只改页面上的草稿 |
| 群名单「保存」 | `savegroups` |
| 展开「运行记录」、各种「取消」 | 不调用 |
| 读不到待办时的「重试」 | `listtodos` |

每个改动都先在页面上生效，同时发给后端；后端报错时撤回页面上的改动，并提示原因。

## 6. 运行和接入

- **看效果**：用浏览器直接打开 `space/index.html`。没有设置 `SPACE_API` 时是演示模式，页面顶部会注明，所有按钮都能点，数据只保存在当前标签页里。
- **接入自己的后端**：在页面脚本之前加一行，指向实现了第 2 节接口的地址（请求会带上 cookie）：

  ```html
  <script>window.SPACE_API = 'https://你的后端/api';</script>
  ```

  也可以直接修改文件里的 `SPACE_API` 常量。
- **平台调用服务端函数的方式不是 `POST /<接口名>` 时**：只改 `call()`，按接口名调用对应的函数，返回第 2 节的结构即可，页面其他部分不用动。
- **其他个人 AI**：用任何语言实现第 2 节的 7 个基本接口（可选接口按需实现），按第 4 节同步和导入，再把 `SPACE_API` 指过去。

### Muse 空间接入清单

1. 把 `space/index.html` 放进空间的前端，让 `call()` 调用空间的 7 个现有接口。
2. 确认 `updatetodo` 接受 `in_calendar`，以及成对出现的 `due_date` / `due_time`；只修改传来的字段；返回整条记录。
3. 确认 `in_calendar` 变化时日历会随之更新（立即写入，或由 Muse 在下次同步时写入）；改日期时事件跟着挪，删除待办时事件一起删（第 2 节日历规则）。
4. 确认用户删除的待办不会被再次导入（第 4 节）。
5. 同步用 `new --settle 10`；合并连发时 `message_ids` 存全部消息的 id；读到撤回时写 `recalled_at`（第 4 节）。
6. 每次同步先跑 `health --json`，不正常时提醒用户，结果作为 `getlistenerstatus` 的数据；每周跑一次 `review` 抽查（第 4 节）。
7. 可选：实现 `listgroups`、`savegroups`、`getlistenerstatus`、`listsynclog`，页面上对应的部分会自动出现。

## 7. 部署到 Muse 空间

> 想让 Muse 一次做完（InstaBox 云沙盒上的监听器 + 空间），把 [MUSE-DEPLOY.md](MUSE-DEPLOY.md) 交给它；那份清单的第 6、7 节就是下面这些步骤的具体做法（用 `space/backend/` + `space/frontend/` 重建线上同款空间）。

**强烈建议 Muse 直接部署这个页面。** Muse 空间（web_fullstack）自带后端和数据库，页面直接调用空间的服务端函数，不走 HTTP。缺的接口不用改页面，按下面第 4 步的 agent 中转方式在后端补上即可——接口定义都在第 2 节，需要的 agent 动作（`updatelistenerstate`）也在第 2 节，照着实现就能跑。部署步骤：

1. 把 `space/index.html` 放进空间的前端。做法是告诉你的 Muse：把仓库里的这个文件换到空间里，让页面里的 `call()` 调用空间的服务端函数，而不是发 HTTP 请求。
2. 空间后端实现第 2 节的 7 个基本接口（`listtodos`、`getsyncstatus`、`requestsync`、`addtodo`、`updatetodo`、`settodostatus`、`deletetodo`）。Muse 空间通常已经有这些接口；没有时按第 2 节补上。`updatetodo` 必须接受 `in_calendar` 和成对出现的 `due_date` / `due_time`，只改传来的字段，返回整条记录。
3. 同步流程（第 4 节）由 Muse 的定时任务驱动：每 30 分钟跑一次。`requestsync` 发起后，Muse 的 agent 在部署机器上执行 `node src/main.mjs new --since <游标> --text --settle 10`，AI 逐条判断后由 `importlistenertodos` 只新增导入。游标保存在后端。
4. 4 个可选接口（`listgroups`、`savegroups`、`getlistenerstatus`、`listsynclog`）按需实现。注意：**空间后端连不上部署机器**，不能直接读 `data/` 或执行 `watch`，要用 agent 中转：
   - `getlistenerstatus` / `listgroups`：读同步时缓存的数据。新增一个 `updatelistenerstate` 动作供同步时写入部署机器上 `data/status.json` 和 `data/groups.json` 的内容（`host` 显示部署机器的名字，如 `ev`）。缓存每 30 分钟随同步更新。
   - `savegroups`：收到新名单后先保存为待应用，并触发一次 agent 同步任务，由 agent 在部署机器上执行 `node src/main.mjs watch …` 应用，应用完更新缓存。不是立刻生效，一般几分钟内完成。
   - `listsynclog`：读后端自己记的同步和运维日志，同步完成、名单变更、登录状态变化时写一条，新的在前。
5. 没有实现可选接口时，页面会自动隐藏对应部分（「读取哪些群」只显示说明，「在听」只显示同步状态，不显示「运行记录」），7 个基本接口不受影响。
