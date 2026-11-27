# 待办页面接入说明

> 给要接这个页面的人或 AI：Muse 空间，或者别的个人 AI。页面只依赖下面定义的 14 个后端操作，跟具体平台无关。
> 页面代码：[`space/index.html`](../space/index.html)。消息从哪来、怎么读，见 [SPACE.md](SPACE.md)。

## 1. 前端代码

`space/index.html` 是完整的单文件：HTML、CSS、JS 都在里面，没有构建步骤、没有 npm 依赖、不请求任何外部资源（字体用系统自带的）。

脚本分三段，从上往下：

| 位置 | 内容 | 接入时要不要改 |
| --- | --- | --- |
| `SPACE_API` 和 `call(op, params)` | 页面和后端的唯一通道 | 要：指向你的后端，或改成你平台调用服务端函数的方式 |
| `fromSpace(record)` | 后端返回的记录 → 页面用的字段（第 3 节） | 字段名和第 3 节不一样时要 |
| `DEMO` 和 `demoCall()` | 内置演示后端，`SPACE_API` 为空时用 | 不用；接上后端后就不会走到这里 |
| 其余（渲染、按钮、状态） | 界面本身 | 不用 |

时区固定按北京时间显示（脚本里的 `TZ = 'Asia/Shanghai'`）。

## 2. 后端接口清单

约定：每个操作是一次 `POST <SPACE_API>/<操作名>`，请求体和响应体都是 JSON；失败时返回非 2xx 状态码，或者返回 `{ "error": "给人看的原因" }`，页面会把原因显示出来，并撤回刚才在界面上做的改动。时间一律是带时区偏移的 ISO 8601 字符串，例如 `"2026-12-07T23:59:00+08:00"`。`Todo`、`Group` 等结构见第 3 节。

**沿用的 7 个**（页面发出的参数和期望的返回如下。我没有见过这几个接口现在的参数格式；如果和下表不一样，最省事的做法是在 `call()` 里按操作名转换一下，页面其他部分不用动）：

| 操作 | 参数 | 返回 |
| --- | --- | --- |
| `listtodos` | `{}` | `{ "todos": Todo[] }`：所有没删除的待办和活动（`kind` 区分），页面自己分组、筛选 |
| `getsyncstatus` | `{}` | `{ "syncing": false, "lastSyncAt": "…", "added": 3, "error": null }`：`added` 是最近一次同步新增的条数，`error` 是最近一次同步的失败原因（没有就是 `null`） |
| `requestsync` | `{}` | `{ "started": true }`：只负责发起，马上返回；页面接着每 1.5 秒调一次 `getsyncstatus`，直到 `syncing` 变成 `false`（最多等 90 秒），再调 `listtodos` |
| `addtodo` | `{ "title": "买实验器材", "due": "…" 或 null }` | `{ "todo": Todo }`：新建的那条，`origin: "manual"`，`source: null` |
| `updatetodo` | `{ "id": "t1", "title": "…", "due": "…" 或 null }` | `{ "todo": Todo }`：改完的那条；后端顺带设 `userEdited: true` |
| `settodostatus` | `{ "id": "t1", "status": "done" }`，`status` 是 `"open"` 或 `"done"`（撤销时可能把旧数据里的 `"expired"` 原样送回） | `{ "todo": Todo }` |
| `deletetodo` | `{ "id": "t1" }` | `{ "ok": true }`：**软删除**（记 `deletedAt`），`listtodos` 不再返回它，但导入去重仍要算上它（第 4 节） |

`importlistenertodos` 不是页面调用的，是同步流程里用的（第 4 节）。`seedtodos`、`summarizeexistingtodos`、`repairSyncDuplicates` 页面不用。

**新增的 7 个**：

| 操作 | 参数 | 返回 | 说明 |
| --- | --- | --- | --- |
| `restoretodo` | `{ "id": "t1" }` | `{ "todo": Todo }` | 删除后点「撤销」：去掉 `deletedAt` |
| `addtodotocalendar` | `{ "id": "t1", "at": "…" }` | `{ "todo": Todo }` | 把这条待办放进日历，时间是 `at`（有截止时间就是截止时间，没有就是用户选的时间）；返回的 `calendar: true`、`calendarAt: at`。具体放进哪个日历由后端决定 |
| `removetodofromcalendar` | `{ "id": "t1" }` | `{ "todo": Todo }` | 从日历拿掉；返回的 `calendar: false`、`calendarAt: null` |
| `listgroups` | `{}` | `{ "groups": Group[] }` | 这个 QQ 号加入的群和在不在读。就是部署机器上 `data/groups.json` 里的 `groups` 数组，原样转发 |
| `savegroups` | `{ "watch": ["123456789", "987654321"] }` | `{ "watching": 2 }` | 保存后**所有**在读的群号。后端在部署机器上执行 `node src/main.mjs watch 123456789 987654321`（Docker 前面加 `docker compose exec -T openmuse-qq`），正在运行的程序马上换名单，不重启 QQ |
| `getlistenerstatus` | `{}` | `ListenerStatus` | 收消息程序的状态，用于顶部「在听 · QQ 号 · N 个群」。读部署机器上的 `data/status.json`，再补上 `groups`（在读的群数）和 `host` |
| `listsynclog` | `{ "limit": 20 }` | `{ "entries": LogEntry[] }`，新的在前 | 「运行记录」折叠区。可选：失败或为空时页面直接隐藏这一块 |

`getlistenerstatus`、`listsynclog` 失败不影响其他功能；`listtodos` 失败时页面显示「读不到待办」和「重试」按钮。

## 3. 数据字段

### Todo（待办和活动共用）

| 字段 | 类型 / 格式 | 必填 | 含义 |
| --- | --- | --- | --- |
| `id` | string | 是 | 后端主键 |
| `kind` | `"todo"` \| `"activity"` | 是 | `todo` 进待办列表（能打勾、加日历）；`activity` 进「活动与第二课堂」 |
| `title` | string | 是 | 一句话标题，例如「第三次作业完成」 |
| `detail` | string | 否 | 说明：原话或摘要，例如「第3次作业已发布，截止12月7日23点59分。」 |
| `due` | ISO 时间 \| null | 是 | 待办：截止时间；活动：开始时间。没有就是 `null` |
| `dueText` | string \| null | 否 | 消息里描述时间的原话（「周五前」）；`due` 为空时页面显示它 |
| `place` | string \| null | 否 | 活动地点 |
| `status` | `"open"` \| `"done"` | 是 | 打没打勾。**过期不单独存**：`open` 且 `due` 已过，页面就显示为已过期（旧数据里的 `"expired"` 也认） |
| `tags` | string[] | 否 | 标签，例如 `["作业"]` |
| `badges` | `{ "text": "已报名", "tone": "ok" \| "warn" \| "info" }[]` | 否 | 活动上的彩色标记（已报名、有第二课堂分、注意预警线） |
| `calendar` | boolean | 是 | 在不在日历里 |
| `calendarAt` | ISO 时间 \| null | 否 | 放进日历的时间 |
| `source` | object \| null | 否 | 从哪条群消息来的；自己加的为 `null`。见下 |
| `source.groupId` / `source.groupName` | string | | 群号、群名 |
| `source.sender` | string | | 发消息的人（群名片或昵称） |
| `source.sentAt` | ISO 时间 | | 消息发送时间 |
| `source.messageIds` | string[] | | 来源消息的 id，**去重和撤回都靠它**（B 路是 `"群号:消息号"`，A 路是 listener 的 `message_id` 转成字符串） |
| `origin` | `"listener"` \| `"manual"` | 否 | 从群消息导入的，还是用户自己加的 |
| `recalledAt` | ISO 时间 \| null | 否 | 来源消息被撤回的时间；页面显示「原消息已撤回」，不自动删除 |
| `userEdited` | boolean | 否 | 用户用「编辑」改过 |
| `createdAt` / `updatedAt` | ISO 时间 | 否 | 页面不用，建议保留 |
| `deletedAt` | ISO 时间 | — | 软删除标记，`listtodos` 不返回带它的记录 |

### Group（= openmuse-qq 的 `data/groups.json` 每一项）

`{ "id": "123456789", "name": "25电气2模电群", "memberCount": 96, "watched": true, "lastMessageAt": "…" }`；`memberCount`、`lastMessageAt` 可以是 `null`。

### ListenerStatus（= openmuse-qq 的 `data/status.json` 加两项）

`{ "state": "online", "qq": "2123862754", "groups": 41, "host": "InstaBox · ev", "lastMessageAt": "…" }`。`state`：`starting`、`waiting_login`、`online`、`offline`（被踢下线，要人重新登录）、`stopped`、`failed`；页面分别显示启动中、等登录、在听、已掉线、已停止、出错了。

### LogEntry

`{ "at": "…", "text": "新增监听群…", "internal": false }`；`internal: true` 的显示「运维」标记。

### 新旧字段对照

**A 路 listener 的 `todos.json` → Todo**（这两边的字段我都确定）：

| `todos.json` | Todo | 转换 |
| --- | --- | --- |
| `message_id`（数字） | `source.messageIds` | `[String(message_id)]` |
| `title`（原文前 100 字） | `detail`；`title` 由导入时总结 | 原文放 `detail`，总结出的一句话放 `title` |
| `group_id`（数字） | `source.groupId` | 转字符串 |
| `group_name` | `source.groupName` | 原样 |
| `sender` | `source.sender` | 原样 |
| `due`：`"2026-12-07"`、`"2026-12-07 24:00"`、`"2026-12-07 晚"` 或 `null` | `due` | 只有日期、`24:00`、`晚` 都转成当天 `23:59:00+08:00`；`null` 保持 `null` |
| `due_label` | `dueText` | 原样 |
| `created_at` | `source.sentAt` | 原样（UTC 的 ISO 也可以，页面会换算） |
| `recalled_at`（B 路才有） | `recalledAt` | 原样 |

**B 路 `new` 读到的消息 → Todo**：由 Muse 判断后生成。`id` 放进 `source.messageIds`，`group` → `source.groupId` / `groupName`，`sender.name` → `source.sender`，`time` → `source.sentAt`；看到「撤回了〔id〕」就给 `messageIds` 含这个 id 的待办写 `recalledAt`。

**空间现有字段 → Todo**：我没看到空间现在的表结构，下面右列是按常见命名和旧界面上显示的内容推测的，**需要对照实际字段核对**。页面的 `fromSpace()` 已经能认这些备选名，核对后只改那一处就行：

| Todo | 空间里可能的旧名（待核对） |
| --- | --- |
| `due` | `dueDate`、`dueAt`、`deadline` |
| `detail` | `description`、`summary`、`note` |
| `status` | `status`，或布尔的 `done` |
| `calendar` | `calendarSet`、`inCalendar` |
| `source.groupName` / `source.groupId` | `group_name` / `group_id`、`groupName` / `groupId` |
| `source.sentAt` | `created_at`、`sentAt` |
| `dueText` | `due_label`、`dueLabel` |
| `recalledAt` | `recalled_at` |

活动（「活动与第二课堂」）如果在空间里是单独的表，`listtodos` 把它们按 Todo 的格式、`kind: "activity"` 一起返回就行。

## 4. 同步和导入

```
定时（每 30 分钟）或页面「刷新」→ requestsync
  → 后端从部署机器取新内容：
      B 路：node src/main.mjs new --since <上次的游标> --text   （游标存在后端）
      A 路：listener/data/todos.json 里上次之后新增的条目
  → 逐条判断是不是待办 / 活动，总结成 title + detail + tags
  → importlistenertodos：去重后只新增
  → 更新 getsyncstatus 的 lastSyncAt / added / error，写一条 listsynclog
```

**去重**（候选条目满足任意一条就跳过）：

1. **消息 id**：候选的任一 `messageIds` 已经出现在现有记录里，**包括软删除的**。这条最可靠，用户改过标题也不受影响。
2. **标题加截止日期**：标题相似（去掉空格标点后相同，或相似度不低于 0.8）且截止在同一天（两边都没有截止也算同一天）。这是空间现在的规则，用来兜住同一条通知被不同的人转发、消息 id 不同的情况。
3. **游标**：每个来源记住读到哪里（B 路的 `cursor`，A 路已导入的最大 `message_id`），同一条消息不会读第二次。

**只新增、不覆盖**（硬性规定）：

- 导入流程**只创建新记录**。对已存在的记录，不调用 `updatetodo` / `settodostatus` / `deletetodo`，不改 `title`、`detail`、`due`、`status`、`calendar`、`tags`。用户打的勾、做的编辑、加的日历，导入永远不碰。
- 用户删掉的待办是软删除，它的 `messageIds` 还在，按第 1 条会被跳过，**不会被重新抽出来**。页面上删除确认框写的就是这句话。
- 过期不需要导入时处理：存 `status: "open"`，页面按 `due` 显示为已过期。
- **唯一的例外（可选）**：来源消息被撤回时，只给对应记录写 `recalledAt`，其他字段一个都不动。已经打勾或编辑过的也只加这个标记。

## 5. 每个按钮调哪个接口

下表是在浏览器里把每个控件都点一遍、记录实际调用得出的。

| 操作 | 调用 |
| --- | --- |
| 打开页面 | `listtodos`、`getlistenerstatus`、`getsyncstatus`、`listsynclog` |
| 每 5 分钟（后台） | `getlistenerstatus`、`getsyncstatus` |
| 筛选块：待处理 / 已加日历 / 已完成 / 已过期 / 全部 | 不调接口，页面本地筛选 |
| 过期提醒「去看看」 | 不调接口，切到「已过期」 |
| 打勾 / 取消打勾 | `settodostatus` |
| 打勾后的「撤销」 | `settodostatus`（改回原状态） |
| 加入日历（有截止时间） | `addtodotocalendar`（`at` = 截止时间） |
| 加入日历（没截止时间）→ 选时间 →「加入日历」 | `addtodotocalendar`（`at` = 选的时间） |
| 「已在日历」（移出） | `removetodofromcalendar` |
| 加入或移出日历后的「撤销」 | 相反的那个操作 |
| 编辑 → 保存 | `updatetodo` |
| 删除 → 确认删除 | `deletetodo` |
| 删除后的「撤销」 | `restoretodo` |
| ＋ 自己加一条待办 → 添加 | `addtodo` |
| 刷新 | `requestsync`，再轮询 `getsyncstatus`，然后 `listtodos`、`getlistenerstatus` |
| 展开「读取哪些群」（第一次） | `listgroups` |
| 群开关、搜索、全部 / 在读 / 不读、还原 | 不调接口，只改页面上的草稿 |
| 群名单「保存」 | `savegroups` |
| 展开「运行记录」、各种「取消」、读不到时的「重试」 | 前两个不调；「重试」调 `listtodos` |

每个改动都是先在页面上生效、同时发给后端；后端报错就撤回页面上的改动，并提示原因。

## 6. 怎么跑起来

- **看效果**：直接用浏览器打开 `space/index.html`。没有设 `SPACE_API` 时是演示模式，页面顶部会写明「演示模式」，所有按钮都能点，数据只在这个标签页里。
- **接自己的后端**：在页面脚本之前加一行，指向实现了第 2 节操作的地址（会带上 cookie）：

  ```html
  <script>window.SPACE_API = 'https://你的后端/api';</script>
  ```

  或者直接改文件里的 `SPACE_API` 常量。
- **Muse 空间**：把这个文件放进空间的前端。空间调用服务端函数的方式如果不是普通的 `POST /<操作名>`，就只改 `call()`：按操作名调用对应的空间函数，返回第 2 节的结构。
- **别的个人 AI**：用任何语言实现第 2 节的 14 个操作（数据存哪都行），按第 4 节导入，把 `SPACE_API` 指过去即可。
