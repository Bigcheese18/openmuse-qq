# 空间接入说明

> 待办只在 Muse 的空间里看（Space，slug `qqqun-dai-ban-jian-ting-2`）。仓库里没有任何查看界面。
> 空间本身是 Muse 的全栈应用（前端 + 数据库 + 服务端接口），导不出单文件；改部署只改 OpenQQ 和监听器这两头，空间那头不用动。

## 链路总览

两条路写出**同样格式**的 `todos.json`，导入空间的方式完全一样：

- **A 路**：OpenQQ → listener 写 `listener/data/todos.json` → Muse 读到 → 调空间接口导进去。
- **B 路**：精简版写 `data/todos.json`（Docker 是 `docker-data/data/todos.json`）→ 同上。

B 路另外还有全量消息 `data/messages/*.jsonl`（含群公告和撤回）、在收群的图片 `data/images/`、群列表 `data/groups.json`、运行状态 `data/status.json`。

### B 路需要 Muse 配合的两件事

1. **撤回**：B 路的待办可能带 `recalled_at`（原消息被撤回的时间，UTC）。`todos.json` 只追加，这一条是唯一会被改的字段。导入时：还没进空间的直接跳过；已经在空间里的，用 `updatetodo` 标「已撤回」或 `deletetodo`，按你想要的效果选。`importlistenertodos` 现在只新增不覆盖，这一步要额外处理。
2. **图片里的通知**：截图、海报这类通知，文字规则读不懂。B 路把在收群的照片（不含表情包和 20 KB 以下的小图）存到 `data/images/YYYY-MM-DD/`，消息记录里的 `images` 是相对路径。Muse 能看图的话：同步时看一下新图片，认出是通知就用 `addtodo` 加进空间（`message_id` 用那条消息的 `id`，避免重复加）。

## todos.json

每条待办（两条路都由 `src/todo-rules.mjs` 的 `todoFrom` 生成）：

```json
{
  "message_id": 12,
  "title": "第3次作业已发布，截止12月7日23点59分。",
  "group_id": 123456789,
  "group_name": "25电气2模电群",
  "sender": "张三",
  "due": "2026-12-07",
  "due_label": "12月7日",
  "created_at": "2026-11-23T13:22:05.000Z"
}
```

- `message_id`：A 路是数字；B 路是 `"群号:消息号"`；合并转发里的第 n 条通知是 `"群号:消息号#n"`；群公告是 `"群号:notice:公告编号"`。
- `title` 是原文前 100 字（空白压成一个空格）。
- `sender`：群名片 / 昵称；转发里的通知是原作者；群公告是 `群公告`。
- `due` 是抽到的截止日期 `YYYY-MM-DD`，可能带 ` 24:00`（今晚 12 点前）或 ` 晚`（今晚）；抽不到为 `null`。按北京时间算，跨年的「1月5日」算到下一年。
- `group_name`：白名单（`groups.json`）里写了名字就用它，否则用 QQ 的群名。
- `created_at` 是消息发送时间（UTC）；转发里的通知用原消息的发送时间，所以「明天」按老师原本发通知那天算。
- `recalled_at`（只有 B 路，可能没有）：原消息被撤回的时间。
- 文件是一个数组，只追加（除了补 `recalled_at`）；同一条消息只会有一条待办。打勾、编辑、删除都在空间里做，不回写这个文件。

关键词表和截止时间算法见 [`src/todo-rules.mjs`](../src/todo-rules.mjs)。

Muse 按部署位置读文件：

- Muse 本机：直接读文件；
- InstaBox：通过 InstaBox API（exec）在机器上读文件；
- Altare / VPS：通过 SSH 读文件。

导入（空间接口）：

1. `requestsync`：发起一次刷新；
2. `importlistenertodos`：真正导入——先把群消息原文总结成标题 + 说明 + 标签，再按标题相似度 + 截止日期去重，**只新增、不覆盖**，不动页面上已有的打勾、编辑和日历标记；已过期的直接进已过期；
3. `getsyncstatus`：查同步状态（有没有在更新、上次更新时间、新增了几条）。

触发方式两种：用户在页面上点“更新”，或每 30 分钟自动刷新。

## 格式对照与要注意的地方

- **`message_id` 类型不同**：A 路是 OpenQQ 给的数字（`12`）；B 路是字符串 `"群号:消息号"`（`"123456789:7301234567890123456"`），因为 QQ 原始消息号超过 JS 能精确表示的整数范围。**请 Muse 确认 `importlistenertodos` 收到字符串 `message_id` 不会出错**（比如存进数字列、或按数字比较）。去重本身按标题相似度 + 截止日期，不看这个字段。
- **截止时间修过一次**（2026-11-27）：之前北京时间 0–8 点发的「今晚/明天」会差一天，跨年日期会进「已过期」。空间里已经导入的旧待办不会自动更正；需要的话用 `summarizeexistingtodos` / `updatetodo` 处理。
- **两条路不要同时往同一个空间导同一批消息**：同一个号也不能同时跑两条路，正常情况下不会发生；主号切换验证（[DEPLOY.md 第 5 节](DEPLOY.md#5-主号切换验证-b-路)）那段时间只导入 B 路那份。
- B 路的标题里 @ 显示的是名字（`@张三`），A 路是 QQ 号（`@123456`）；空间导入时会重新总结标题，影响不大。

## B 路的其他文件

### `messages/YYYY-MM-DD.jsonl`

每天一个文件（按 `timezone` 的本地日期），每行一条，收到就追加；超过 `keepDays`（默认 30）天的文件和 `images/` 下同日期的目录会被删。普通消息：

```json
{"id":"123456789:7301234567890123456","time":"2026-11-23T21:22:05+08:00","group":{"id":"123456789","name":"25电气2模电群"},"sender":{"id":"20002","name":"张三"},"text":"@全体成员 第3次作业已发布，截止12月7日23点59分。","atMe":false,"atAll":true}
```

- `id` 和 B 路待办的 `message_id` 是同一个值，可以从待办找回原消息。
- `text` 是转好的纯文本：图片、文件、语音等变成 `[图片]`、`[文件:周报.docx]`、`[语音:转写文字]`，引用回复变成 `[回复:被引用的话]`，卡片变成 `[卡片:标题]`。
- `atMe`：@了挂着的这个号；`atAll`：@全体成员。
- `forwarded`（合并转发才有）：展开后的每条 `{ sender, time, text }`，嵌套转发展开一层，最多 100 条。
- `images`（在收群的照片才有）：`["images/2026-11-23/123456789_7301234567890123456_1.jpg"]`，相对数据目录。

群公告（每 30 分钟拉一次在收群的公告，按发布日期进对应的文件；超过 14 天的旧公告不记）：

```json
{"kind":"notice","id":"123456789:notice:a1b2c3","time":"2026-11-23T09:00:00+08:00","group":{"id":"123456789","name":"25电气2模电群"},"sender":{"id":"20002","name":"群公告"},"text":"下周一交实验报告","imageCount":1}
```

撤回（只记在收群、程序运行期间发生的撤回）：

```json
{"kind":"recall","id":"123456789:7301234567890123456","time":"2026-11-23T21:30:00+08:00","group":{"id":"123456789","name":"25电气2模电群"}}
```

### `groups.json`

这个号加入的群（QQ 登录后推送的群列表）和收到过消息的群：

```json
{ "updatedAt": "…", "groups": [ { "id": "123456789", "name": "25电气2模电群", "memberCount": 120, "watched": true, "messages": 211, "lastMessageAt": "2026-11-27T18:44:10+08:00" } ] }
```

### `status.json`

```json
{ "state": "online", "qq": "2123862754", "since": "…", "lastMessageAt": "…", "savedSinceStart": 211, "todosSinceStart": 3, "watching": ["123456789"], "updatedAt": "…" }
```

`state`：`starting` → `waiting_login`（QQ 已启动，等扫码 / 点登录）→ `online`；停下来时是 `stopped`、`offline`（被踢下线，要人重新登录）或 `failed`。

### 可选 Webhook

在 `.env` 里设 `OPENMUSE_WEBHOOK_URL`，每个群攒一小批（群里安静 90 秒、最多等 10 分钟或满 40 条）就 POST 一次，`messages` 里是和 jsonl 同样的行（包括群公告和撤回）：

```json
{ "type": "qq.group_messages", "group": { "id": "123456789", "name": "25电气2模电群" }, "messages": [ /* 和 jsonl 每行同样的结构 */ ], "source": "openmuse-qq", "sentAt": "…" }
```

- 设了 `OPENMUSE_WEBHOOK_TOKEN`：带 `Authorization: Bearer <token>`。
- 设了 `OPENMUSE_WEBHOOK_SECRET`：带 `X-Signature: sha256=<对原始 body 的 HMAC-SHA256>`。
- 5xx、超时会重试 3 次；失败只记日志，消息已经先写进文件。

## 空间接口一览（给 Muse 看的）

`requestsync`、`importlistenertodos`、`getsyncstatus`、`listtodos`、`addtodo`、`updatetodo`、`deletetodo`、`settodostatus`、`seedtodos`、`summarizeexistingtodos`、`repairSyncDuplicates`（共 11 个）。
