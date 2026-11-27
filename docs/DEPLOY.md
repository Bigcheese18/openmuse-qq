# 部署文档

> 目标：把 open-muse-qq 跑起来，QQ 群消息持续变成待办，最后在 Muse 的空间里看。
> 两条路（见 README）：A 路是完整 OpenQQ + `listener/`（已验证）；B 路是精简版 `src/`（还没在真号上验证，见第 5 节）。两条路写出同样格式的 `todos.json`。
> 无论哪条路，都没有界面；登录那一步需要人用手机 QQ 扫码。

## 0. 部署前先确认

- 一台 Linux 机器（x64 或 arm64）：Muse 本机、InstaBox 免费机、Altare 沙盒、任意 VPS。B 路的安装脚本按 Debian / Ubuntu 写。
- 一个 QQ 号（建议小号；非官方挂接有被限制或封禁的风险）。同一个号同一时间只能登一个电脑端：A、B 两路不能用同一个号同时跑。
- Node.js 22+；B 路 Docker 方式另需 Docker + Compose v2.24+。
- 扫码登录必须人来做：二维码显示在屏幕上后，用**手机 QQ 摄像头对着屏幕扫**；扫保存的图片、长按识别会被 QQ 安全限制拒绝；二维码约 2 分钟过期，过期重刷。

## 1. 选部署位置（哪个能跑放哪个）

| 位置 | 状态 | 说明 |
| --- | --- | --- |
| Muse 本机 | 保留目标，**登录实测不通** | 出站走代理，`ssl.ptlogin2.qq.com` / `api.q.qq.com` 在 TLS 握手后挂起（2026-11-27 实测）；且本机无 Docker。B 路可以用脚本装（`install.sh` 下载 QQ 时会让 Node 走 `HTTPS_PROXY`），但 QQ 登录本身过不过代理不归我们管：先按第 2 节验证，不通就换地方。 |
| InstaBox 免费机 | **已验证，能跑（A 路）** | Debian 13，4 vCPU / 8 GiB，Docker 29，Node 22，直连互联网；2026-11-27 起跑通完整 OpenQQ + listener，真号登录。限制：30 分钟空闲休眠、单次运行最长 8 小时，需定时 resume。B 路的 `maxAgeMinutes` 默认 24 小时，休眠期间的消息醒来后 QQ 会补推，不会被丢掉。 |
| Altare 沙盒 | 待验证 | Ubuntu 26.04，1.25 vCPU / 4 GiB / 40 GiB，常驻不休眠、不过期；容器内不能跑 Docker，只有默认 SSH 端口入站，出口 IP 共用（QQ 风控可能更严）。B 路用脚本方式（第 4.1 节）；先按第 2 节验证登录。 |
| VPS | 未验证，按需 | 任意能直连互联网的 Linux；有 Docker 就能用 B 路 Docker 方式，否则用脚本方式。 |

## 2. 第一步：验证这台机器能登录 QQ

在新机器上做任何别的事之前，先确认 QQ 能登进去。用 B 路的脚本最省事（不想动 A 路正在用的号，就用小号）：

```bash
scripts/install.sh
```

```bash
OPENMUSE_VNC=1 OPENMUSE_VNC_PASSWORD=换个密码 scripts/run.sh
```

用 VNC（`ssh -L 5900:127.0.0.1:5900 …` 后连 `localhost:5900`）看 QQ 窗口，或者用你习惯的截图办法：

- 二维码能显示、扫码后日志出现 `QQ <号> 已登录` → 这台机器能用。
- 二维码加载不出来，或扫码后一直转圈、提示网络错误 → 网络不通（Muse 本机就是这种），换机器；`data/qq.log` 里有 QQ 自己的输出。
- 日志 35 秒内没有出现 `已挂接 QQ` → 挂接失败，看日志里 `native` 开头的行。

## 3. A 路：完整 OpenQQ + listener/（已验证）

上游 OpenQQ：https://github.com/feijx3/OpenQQ（v0.5.0，AGPL-3.0）。

```bash
# 1. 装 Linux QQ（实测版本 3.2.34-53644，装到 /opt/QQ）
#    OpenQQ 提示该版本“未经过完整实机验证”，已验证版本是 9.9.33-52230、9.9.37-54395
# 2. 起 Xvfb 虚拟显示（Linux QQ 是 GUI 程序，无头机器也需要它）
Xvfb :99 -screen 0 1280x800x24 &
# 3. 克隆上游 OpenQQ，安装、构建
git clone https://github.com/feijx3/OpenQQ.git
cd OpenQQ && npm install && npm run build
# 4. 配 config/openqq.json：webPort、ws（127.0.0.1:3001）、accessToken（至少 16 位 ASCII）
# 5. 启动（以下是在 InstaBox ev 上跑通的实际命令）
node src/main.mjs start --config ./config/openqq.json --qq-root /opt/QQ --web-port 17860 --web-host 127.0.0.1 --no-sandbox
/opt/QQ/qq --no-sandbox --disable-gpu --disable-dev-shm-usage
```

WebUI 只绑在 `127.0.0.1:17860`，外面连不上；不用它就等于没有。

```bash
# 6. 装监听器（本仓库的 listener/ 目录）
cd listener && npm install   # 唯一依赖：ws
cp groups.example.json groups.json   # 填上要监听的群号，只读这些群
node listener.mjs
```

listener 的关键词和截止时间算法在 `src/todo-rules.mjs`（和 B 路共用），所以要用**整个仓库**，不能只拷 `listener/` 目录。截止时间按北京时间算：2026-11-27 之前的版本在北京时间 0–8 点发的「今晚/明天」会差一天、跨年的「1月5日」会算成已过期，更新后用 `node replay.mjs` 重放出来的结果会和以前不同。

验证：日志出现 `connected to OpenQQ ws://127.0.0.1:3001`；群里发一条带“作业/截止”字眼的消息，`todos.json` 多一条。想把登录前已有的群消息也抽进来：`node replay.mjs [OpenQQ 启动日志]`。拉群列表填 `groups.json`：`node getgroups.mjs`。

保活：用 `setsid` + `nohup` 或 systemd 挂着；OpenQQ 和 listener 断线都会自动重连。InstaBox 上记得定时 resume（QQ 会话保留，不用重扫）。

## 4. B 路：精简版

只需要 Linux QQ 和本仓库，一个进程，没有 npm 依赖。数据都在 `data/`（Docker 是 `docker-data/data/`），和 A 路的 `listener/data/` 分开。

### 4.1 不用 Docker（Altare、Muse 本机、InstaBox、没有 Docker 的 VPS）

```bash
scripts/install.sh
```

装系统依赖（自动挑 Debian 13 / Ubuntu 24.04+ 改过名的 `t64` 库）、下载 Linux QQ 到 `/opt/QQ`（已装就跳过；下载被墙时用 `QQ_DEB_URL=… scripts/install.sh` 指定 .deb）、编译原生引导器，最后跑一次 `doctor`。需要 root 或 sudo。

首次启动带上 VNC 扫码；群列表可以直接用 A 路那份：

```bash
OPENMUSE_GROUPS_FILE=listener/groups.json OPENMUSE_VNC=1 OPENMUSE_VNC_PASSWORD=换个密码 scripts/run.sh
```

`run.sh` 发现 `DISPLAY`（默认 `:99`）上已经有屏幕就直接用（比如 A 路起的 Xvfb），没有就自己起一个 Xvfb；VNC 只监听 `127.0.0.1:5900`。

### 4.2 Docker（InstaBox、有 Docker 的 VPS）

```bash
docker compose build
```

```bash
OPENMUSE_VNC=1 docker compose up -d
```

群列表放 `docker-data/config/openmuse-qq.json` 的 `groups` 里（或把 listener 的 `groups.json` 放进 `docker-data/config/`，配置里写 `"groupsFile": "groups.json"`）。VNC 只绑宿主的 `127.0.0.1:5900`；登录成功后 `docker compose up -d` 正常跑。登录状态存在 `docker-data/qq/`，重启不用重扫；Docker 里的 QQ 登录状态和宿主机上的不共用，换方式要重扫。

### 4.3 挂着跑

Docker 用 `restart: unless-stopped` 自己会拉起来。不用 Docker 时：

```bash
setsid nohup bash -c 'while :; do scripts/run.sh; code=$?; { [ "$code" = 0 ] || [ "$code" = 3 ]; } && break; sleep 10; done' >> data/run.log 2>&1 < /dev/null &
```

异常退出 10 秒后重启；正常停止（退出码 0）和被踢下线（退出码 3，要人重新登录）时不再重启。停止：`pkill -f scripts/run.sh`，它会把 QQ 一起停掉。

### 4.4 挑群

登录过一次后：

```bash
node src/main.mjs groups
```

输出 `群号 | 群名 | 人数 | 在收/不收`，和 A 路 `getgroups.mjs` 的用途一样。改名单：

```bash
node src/main.mjs watch 123456789 987654321
```

列出**全部**要读的群号（不是增量）；`--all` 读所有群；不带参数显示当前名单。用了共用的群列表文件（`OPENMUSE_GROUPS_FILE` / `groupsFile`）就写那个文件（listener 格式，A 路也跟着变），否则写配置文件的 `groups`。正在运行的程序会马上换名单，QQ 不用重启，也就不会卡在登录界面。

## 5. 主号切换验证 B 路

在 InstaBox 上用主号，短暂停掉 A 路、换 B 路跑一阵，对比没问题再决定。同一台机器、同一个 Linux 用户下跑 B 路的脚本方式，用的是同一份 QQ 登录状态（`~/.config/QQ`），一般不用重扫。

**切过去**

1. 记下 A 路现状：`listener/data/todos.json` 的条数和最后一条的时间。
2. 停 listener 和 OpenQQ，确认 QQ 也退了：`pgrep -x qq` 没有输出。
3. 在仓库根目录装好 B 路（第一次）：`SKIP_QQ=1 scripts/install.sh`（QQ 已经装在 `/opt/QQ`）。
4. 启动 B 路，沿用 A 路的屏幕和群列表：

   ```bash
   DISPLAY=:99 OPENMUSE_GROUPS_FILE=listener/groups.json setsid nohup scripts/run.sh > data-b-run.log 2>&1 < /dev/null &
   ```

   如果 QQ 停在要点「登录」的界面，用 A 路时看屏幕的办法（VNC 或截图）点一下。

**检查清单**

- [ ] 日志依次出现 `已挂接 QQ`、`QQ <号> 已登录，开始保存 41 个群的消息`。
- [ ] `node src/main.mjs groups` 列出的群名、人数和手机上一致。
- [ ] 在一个白名单里的群（最好是只有自己和小号的测试群）用手机发几条：一条普通文字、一条 @某人、一条引用回复、一条「测试 作业 明天交」。`data/messages/今天.jsonl` 里：群名、发送人（群名片）、时间对；`@名字` 保留；引用变成 `[回复:原话]`。
- [ ] `data/todos.json` 多出「测试 作业 明天交」那条，字段和 A 路一样，`due` 是北京时间的明天。
- [ ] 停 A 路到起 B 路之间别人发的消息也补进来了（QQ 登录后会补推离线消息）。
- [ ] `data/status.json` 的 `state` 是 `online`。
- [ ] `node src/main.mjs new --text` 列出刚才那几条，最后一行有 `cursor=`；带上这个游标再读一次，没有重复的。
- [ ] 合并转发：在测试群转发一段含「作业」的聊天记录，jsonl 那条有 `forwarded`，`todos.json` 多出 `…#1` 这样的待办。
- [ ] 图片：发一张截图（不是表情包），`data/images/今天/` 里有这张图，jsonl 那条有 `images`。
- [ ] 群公告：启动 20 秒后、之后每 30 分钟拉一次；在收群最近 14 天的公告出现在 jsonl（`"kind":"notice"`），含关键词的进了 `todos.json`。日志里出现 `群公告 [...]`。
- [ ] 撤回：发一条「测试 作业 明天交」再撤回，jsonl 多一行 `"kind":"recall"`，`todos.json` 里那条带上 `recalled_at`。
- [ ] 跑 30–60 分钟，拿一个活跃的群对照手机，消息没有缺漏、没有重复。

任何一项不对：把 `data-b-run.log`、`data/qq.log`、出问题的那几行 jsonl 发给我（发之前把群号、QQ 号打码）。

**切回来**

1. `pkill -f scripts/run.sh`（会把 QQ 一起停掉），确认 `pgrep -x qq` 没有输出。
2. 按第 3 节启动 OpenQQ 和 listener。
3. B 路期间的待办在 `data/todos.json`：这一段只导入一次（A 路这段时间没在跑，不会重复）。

## 6. 登录与保活

- 二维码显示在屏幕上后，手机 QQ 摄像头对着屏幕扫；不要扫保存的图片、不要长按识别。
- 登录状态存在磁盘，重启一般不用重扫。被踢下线（别处登录）时 B 路进程以退出码 3 退出、`status.json` 写成 `offline`，需要人重新登录；QQ 自己退出时以 1 退出。
- 换部署位置 = 重新扫码登录一次。

## 7. 常见问题

- Muse 本机登录不通 → 不是内存问题，是网络；换 InstaBox / Altare / VPS。
- 二维码过期 → 重刷再扫。
- 扫保存的图片被拒绝 → 必须用手机 QQ 摄像头对着屏幕扫。
- A 路：listener 连不上 WS → 检查 OpenQQ 的 ws 配置（`127.0.0.1:3001` + token）和 listener 的 `WS_URL` / `OPENQQ_CONFIG`。
- A 路：`todos.json` 不长 → 检查群号在不在 `groups.json` 白名单、关键词命中、listener 日志。
- B 路：`install.sh` 下载 QQ 失败 → 网络不通腾讯 CDN，用 `QQ_DEB_URL` 指定能下载的 .deb，或先手动装到 `/opt/QQ` 再 `SKIP_QQ=1 scripts/install.sh`。
- B 路：`QQ 已在运行` → 上一个 QQ 没退（A 路的或上次 B 路的），`pgrep -ax qq` 找到后停掉。
- B 路：`todos.json` 不长 → `OPENMUSE_VERBOSE=1` 看消息有没有进来；`data/messages/` 有消息但没待办 = 没命中关键词（`src/todo-rules.mjs`）。
- QQ 版本提示未验证 → 先跑 doctor（B 路）或直接试，换版本重测。

## 8. 已知限制

- 非官方项目，账号有被限制或封禁的风险，建议小号，风险自负。
- B 路的图片只是存下来给 Muse 看，读不懂图；语音只有 QQ 给了转写才有文字；视频只显示占位；群公告最多晚 30 分钟；撤回只标记、不删。
- B 路未在真实 QQ 账号上跑过（模拟 QQ 测过，安装和启动脚本在 Ubuntu 24.04 上实测过，QQ 下载那一步除外）；A 路已在真号上跑通。
