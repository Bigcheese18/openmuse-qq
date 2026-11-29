# 用这个仓库部署 QQ 群待办（给 Muse 的指南）

> 目标：别人把这个仓库地址发给自己的 Muse，Muse 照着这篇能把整套东西部署出来：监听器 + 空间。
> 这篇是给 Muse 看的操作指南，不是给普通开发者的。接口和同步规则的权威约定在 [SPACE-UI.md](SPACE-UI.md) 和 [SPACE.md](SPACE.md)，这篇只讲部署顺序和接线。

## 0. 先说清楚：什么能做到，什么不能一键

能做到：仓库里有全部源码和接口约定，Muse 按下面顺序能把监听器和空间都搭起来。

不能一键的几件事（别把做不到的说成能做到）：

- **空间不能从仓库直接导入。** 目前没有“仓库地址 → 现成空间”的导入入口。Muse 要在自己的运行时里新建一个 web_fullstack 空间，再把 `space/backend/`、`space/frontend/` 的源码放进去重建（第 3 节）。空间的身份（slug、数据库、定时任务）存在 Muse 运行时里，不在仓库里。
- **监听器要一台真机器 + 人工扫码。** 部署机器必须是 Muse 能连到的 Linux 机器；QQ 登录要人用手机 QQ 摄像头对着屏幕扫码，二维码约 2 分钟过期，这一步没法自动化。
- **日历要用户自己的配对手机。** 加入/移出日历是写用户自己手机上的日历，部署的那个用户必须在 Muse 里配对了自己的手机，换一个人要重新配对。
- **同步 agent 要能连到部署机器。** 空间后端连不上部署机器，同步、群名单、运行状态都走 agent 中转（第 4 节）。部署的 Muse 必须有办法在部署机器上执行命令，否则同步跑不起来。

部署完得到的是：监听器常驻读群消息，空间页面看待办，每 30 分钟自动同步一次，打开页面有待命助手，点加入日历能写进手机日历。

## 1. 部署前需要用户提供什么

先问用户要这几样，缺一个都部署不下去：

- **一台 Linux 机器**：Debian / Ubuntu（脚本方式），或装了 Docker 和 Compose v2.24 以上的机器（Docker 方式）。机器要能联网，并能被 Muse 连到（能执行命令）。
- **一个 QQ 号**：建议用小号。部署时人要在旁边，用手机 QQ 摄像头对着屏幕扫码登录。
- **要读取的群名单**：群号列表。没有名单也可以先部署，登录后再选群。
- **一台配对了 Muse 的手机**：用来写日历。没配对也能部署，日历功能用不了。
- **时区**：中国北京时间（Asia/Shanghai，UTC+8）。建全天事件必须用截止日当天的 UTC 零点（见 SPACE-UI.md §2 时区硬规则）。

## 2. 部署监听器（`src/`，详见 [DEPLOY.md](DEPLOY.md)）

1. 先验证这台机器能登录 QQ（DEPLOY.md §2）：`scripts/install.sh`，再 `OPENMUSE_VNC=1 OPENMUSE_VNC_PASSWORD=换个密码 scripts/run.sh`，VNC 连进去扫码，日志出现 `QQ <号> 已登录` 才能继续。
2. 正式安装：脚本方式 `scripts/install.sh` 后 `scripts/run.sh`；Docker 方式 `docker compose build` 后 `docker compose up -d`。数据写在仓库下的 `data/`（消息、图片、群文件、群列表、运行状态）。
3. 选群：`node src/main.mjs watch <群号...>`，程序运行中立即切换名单，不重启 QQ。
4. 检查：`node src/main.mjs health`，状态正常、在听 N 个群才算好。

## 3. 在 Muse 里重建空间（`space/backend/` + `space/frontend/`）

1. 在 Muse 里新建一个 web_fullstack 空间（不能从仓库导入，要新建）。
2. 后端用 `space/backend/` 里的快照：
   - `server/actions.ts`——全部 server actions（待办增删改查、同步、真实手机日历流程、监听状态缓存与运行日志）。
   - `server/schema.ts`——Drizzle 表结构：todos / group_names / sync_state / deleted_todos / listener_state / calendar_state / agent_tasks / sync_log。
   - `drizzle/`——0001–0011 号迁移，按编号顺序应用，与 schema.ts 一一对应。
   - `space.json`——空间元信息：入口 `client/dist/index.html`，runtime typescript，slug `qqqun-dai-ban-jian-ting-2`，每 30 分钟自动同步一次（managedCronJobs：`requestSync`，`interval@30m`）。
3. 前端用 `space/frontend/` 里的 React 源码快照（构建产物为 `client/dist/index.html`，构建方式见 `space/frontend/README.md`）。
4. 接口按 [SPACE-UI.md §2](SPACE-UI.md#2-后端接口) 实现：7 个基本接口（`listtodos`、`getsyncstatus`、`requestsync`、`addtodo`、`updatetodo`、`settodostatus`、`deletetodo`）必须有；4 个可选接口（`listgroups`、`savegroups`、`getlistenerstatus`、`listsynclog`）按需实现；同步 agent 专用的 `updatelistenerstate`、`importJudgedTodos`、`confirmCalendar`、`requestCalendar`、`getcalendarstate`、`warmUpAgent`、`pollAgentCommands`、`getAgentStatus` 也要配齐。

## 4. 接线：同步、待命、日历

- **同步**：每 30 分钟自动跑一次（`space.json` 里的 managedCronJobs），页面点刷新是手动跑一次。流程按 [SPACE-UI.md §4](SPACE-UI.md#4-同步和导入)：先跑 `node src/main.mjs health --json` 查监听器健康，再跑 `node src/main.mjs new --since <游标> --text --settle 10` 读游标之后的新消息，AI 逐条判断是不是待办或活动，总结成标题、一句话待办、截止时间；去重后只新增导入，绝不碰已有的打勾、编辑和日历标记；删掉的不再回来；游标只在有导入时才推进。同步细节（消息格式、游标、撤回、Webhook）见 [SPACE.md](SPACE.md)。
- **待命助手**：打开页面即预热一个待命 agent（冷启动提前跑完），每 5 秒轮询后端有没有命令，待命约 3 分钟，页面开着时轮次结束自动再唤一个。状态栏最前面显示「助手启动中 / 助手已就位」。这期间点加入/移出日历和手动点同步，直接由待命助手接走执行，不用再等冷启动。自动的那每 30 分钟一次同步页面没打开、没有待命，只能自己现起一个 agent。
- **日历**：空间后端够不到手机日历，只能走 agent。加入/移出操作挂起（pending）60 秒无回音就判失败，卡片回滚并显示原因，按钮可立即重试。创建成功后把返回的事件 id 存下来，移出时按这个 id 删。用户在手机日历里删了事件时，移出、挪动、删除按找不到处理，不报错。
- **健康与抽查**：同步前跑 `health --json`（不正常时提醒用户）；每周跑一次 `node src/main.mjs review --days 7 --known -` 抽查可能漏掉的通知。

## 5. 部署完检查清单

- `health` 正常，在听 N 个群。
- 空间页面打开，状态栏显示「助手已就位」。
- 点一次同步，有新消息能进来，旧的勾和日历标记没动。
- 点一次加入日历，手机日历里出现事件；再点移出，事件消失，没有重复。
- 删一条待办，下次同步不再把它导回来。

## 附：快照说明

- `space/backend/`、`space/frontend/` 是只读快照，真源是线上空间本身。改这里不会影响线上页面；空间有更新时，整份覆盖同步一次。
- `space/index.html` 是独立的单文件演示版页面，不是线上空间（线上是同一设计的 React 移植版）。想直接用浏览器打开看演示用它；要完整接线按上面第 3 节重建空间。
