# 部署

> 目标：让 openmuse-qq 常驻运行，持续保存选定群的消息，供 AI 助手读取。
> 部署出来的只有一个后台服务，没有界面；只有首次登录时需要人用手机 QQ 扫码。
> 给 Muse 用：不用看这篇，把 [MUSE-DEPLOY.md](MUSE-DEPLOY.md) 交给 Muse，它会开一台 InstaBox 云沙盒，按那份清单部署。监听器不能装在 Muse 自己的机器上，见下面「选择机器」。

## 1. 准备

- 一台 Linux 机器（x64 或 arm64）。脚本安装方式要求 Debian / Ubuntu；Docker 方式要求 Docker 和 Compose v2.24 以上。
- Node.js 22 或更高版本（Docker 方式不需要在宿主机上安装）。
- 一个 QQ 号，建议用小号：非官方挂接有被限制或封禁的风险。同一个号同一时间只能登录一个电脑端。
- 磁盘：图片和群文件保留 `keepDays`（默认 30）天，单个文件最大 `fileMaxMB`（默认 30 MB）。文件多的群建议预留几 GB。
- 能扫码的人：二维码显示在屏幕上之后，必须用**手机 QQ 的摄像头对着屏幕扫**。扫保存下来的图片、长按识别都会被 QQ 拒绝。二维码大约 2 分钟过期，过期后重新刷新。

### 选择机器

| 机器 | 能否使用 | 说明 |
| --- | --- | --- |
| 给 Muse 用 | 用 InstaBox 云沙盒 | 目前唯一跑通的（作者的那台 InstaBox 机器，名字叫 `ev`），Muse 通过 InstaBox 连接器操作，按 [MUSE-DEPLOY.md](MUSE-DEPLOY.md) 部署。用自己的 VPS 让 Muse 走 SSH 还没跑通过 |
| Muse 自己的机器 | 不行 | 出网只走代理、只放 443，QQ 登录服务器连不上，登录窗口显示「网络连接已断开」（2026-11-30 实测）；机器还会被换掉 |
| 有 Docker 的 VPS 或服务器 | 可以 | 用 Docker 方式（第 4 节），也可以用脚本方式 |
| 不能运行 Docker 的容器或沙盒 | 可以 | 用脚本方式（第 3 节） |
| 会定时休眠的机器 | 可以 | 需要外部定时唤醒。休眠期间的消息在唤醒后由 QQ 补推，`maxAgeMinutes`（默认 24 小时）以内的都会保存 |
| 出站必须走代理的机器 | 基本不行 | 实测过：QQ 登录用的 `ssl.ptlogin2.qq.com`、`api.q.qq.com` 在 TLS 握手后没有响应；2026-11-30 在 Muse 的机器上又测了一次，12 秒超时、0 字节。先按第 2 节测网络 |
| 出口 IP 与他人共用的机器 | 可能受限 | QQ 的风控可能更严格，先按第 2 节验证 |

## 2. 验证登录

在新机器上，先确认 QQ 能登录，再做其他事情。先花几秒测网络：

```bash
for h in ssl.ptlogin2.qq.com api.q.qq.com; do curl -sS -o /dev/null -m 12 -w "$h %{http_code} %{time_total}s\n" "https://$h/" || echo "$h 不通"; done
```

两行都是三位状态码（数字是多少不重要）才往下走。出现 `000` 或「不通」，这台机器连不上 QQ 登录服务器，装上 QQ 也只会显示「网络连接已断开」，直接换机器。

然后用脚本方式安装，这样最简单：

```bash
scripts/install.sh
```

```bash
bash scripts/service.sh start
```

等 20~30 秒，截一张屏幕：

```bash
node src/main.mjs qr
```

把输出的 `data/qr.png` 取回来显示在屏幕上，用手机 QQ 的摄像头扫。二维码大约 2 分钟过期，过期了 `bash scripts/service.sh restart` 再截一次。

也可以用 VNC 直接看 QQ 窗口：`OPENMUSE_VNC=1 OPENMUSE_VNC_PASSWORD=换个密码 scripts/run.sh`，先 `ssh -L 5900:127.0.0.1:5900 …`，再连接 `localhost:5900`。

- 二维码能显示，扫码后日志出现 `QQ <号> 已登录`：这台机器可以使用。
- 二维码加载不出来（比如登录窗口显示「网络连接已断开 请检查网络设置」），或者扫码后一直转圈、提示网络错误：网络不通，换一台机器。QQ 自己的输出在 `data/qq.log`。
- 启动 35 秒内日志没有出现 `已挂接 QQ`：挂接失败，查看日志里以 `native` 开头的行。

## 3. 安装：脚本方式

```bash
scripts/install.sh
```

脚本会安装系统依赖（自动选择 Debian 13 / Ubuntu 24.04 以后改名的 `t64` 库；包括读取 PDF 和旧版 Office 文件文字用的 `poppler-utils`、`catdoc`，截屏扫码用的 `x11-apps`），把 Linux QQ 下载安装到 `/opt/QQ`（已安装则跳过），编译原生引导器，最后运行一次 `doctor`。需要 root 或 sudo。

- 自动下载 QQ 失败时，指定一个能下载的安装包：`QQ_DEB_URL=https://…/linuxqq.deb scripts/install.sh`。
- QQ 已经装好时跳过下载：`SKIP_QQ=1 scripts/install.sh`。
- 机器需要通过 `HTTPS_PROXY` 上网时，脚本下载 QQ 也会走这个代理。
- 可选：装了 LibreOffice 时，旧格式的 `.doc` `.xls` `.ppt` 改用它转换后提取，结果更准（`apt-get install -y --no-install-recommends libreoffice-writer libreoffice-calc libreoffice-impress`，约 300 MB）。`doctor` 输出的 `fileText` 列出了哪些工具可用。

首次启动后扫码登录：`bash scripts/service.sh start`，再 `node src/main.mjs qr` 截屏（见第 2 节），或者打开 VNC：

```bash
OPENMUSE_VNC=1 OPENMUSE_VNC_PASSWORD=换个密码 scripts/run.sh
```

`run.sh` 发现 `DISPLAY`（默认 `:99`）上已有屏幕时直接使用，否则自己启动一个 Xvfb。VNC 只监听 `127.0.0.1:5900`。数据写在仓库下的 `data/`。

## 4. 安装：Docker 方式

```bash
docker compose build
```

```bash
OPENMUSE_VNC=1 docker compose up -d
```

- VNC 只绑定宿主机的 `127.0.0.1:5900`，通过 SSH 隧道连接后扫码。登录成功后用 `docker compose up -d`（不带 `OPENMUSE_VNC=1`）重新启动。
- 目录：配置在 `docker-data/config/`，数据在 `docker-data/data/`，QQ 登录状态在 `docker-data/qq/`。保留登录状态目录，重启就不用重新扫码。
- 容器内的 QQ 登录状态与宿主机的不通用，在两种方式之间切换需要重新扫码。
- 自动下载 QQ 失败时，在 `compose.yaml` 的 `build.args` 里设置 `QQ_DEB_URL`。
- Webhook 和 VNC 密码写在 `.env`（参照 `.env.example`），不要提交到仓库。

## 5. 选择读取的群

登录过一次后，列出账号加入的群：

```bash
node src/main.mjs groups
```

输出格式为 `群号 | 群名 | 人数 | 在收/不收`。设定读取名单：

```bash
node src/main.mjs watch 123456789 987654321
```

- 列出**全部**要读取的群号，不是增量添加；`--all` 读取所有群；不带参数时显示当前名单。
- 名单写到它原来所在的位置：设置了群名单文件（`groupsFile` 或 `OPENMUSE_GROUPS_FILE`）就写那个文件，否则写配置文件的 `groups`。
- 程序正在运行时立即切换到新名单，不重启 QQ，因此不会停在登录界面。
- Docker 方式在命令前加 `docker compose exec openmuse-qq`。

只有读取名单里的群会保存消息、展开转发、下载图片和文件、拉取群公告；其他群只在 `groups.json` 里记录群名和消息数。

## 6. 常驻运行

Docker 方式由 `restart: unless-stopped` 负责重启。脚本方式：

```bash
bash scripts/service.sh start      # 后台运行；stop 停止，restart 重启，status 看状态
```

它在后台循环运行 `scripts/run.sh`，日志追加到 `data/run.log`：异常退出 10 秒后重启；正常停止（退出码 0）或被踢下线（退出码 3，需要人重新登录）时不再重启。`bash scripts/service.sh stop` 停止，QQ 会一起停止。有 systemd 的机器也可以写一个 service 单元运行 `scripts/run.sh`。

退出码：`0` 正常停止；`1` QQ 退出或启动失败；`3` 被踢下线（例如在别处登录了同一个号），`status.json` 的 `state` 为 `offline`。

随时检查是否在正常接收：`node src/main.mjs health`。被踢下线、等待扫码、程序没在运行、磁盘快满都会在这里显示，并说明该怎么办。AI 助手每次同步前都应该运行它，不正常时提醒用户（[SPACE.md](SPACE.md#检查是否在正常接收)）。

磁盘：一周后运行 `node src/main.mjs health` 看数据占了多少。图片和文件涨得快时，在配置里设 `"mediaKeepDays": 7`，只把图片和文件的保留期缩短，消息文本照样保留 `keepDays` 天。

## 7. 上线检查

首次部署后逐项确认。测试最好在一个只有自己和小号的群里进行，并把这个群加进读取名单。

- [ ] 日志依次出现 `已挂接 QQ`、`QQ <号> 已登录，开始保存 N 个群的消息`。
- [ ] `node src/main.mjs groups` 列出的群名、人数与手机上一致。
- [ ] 用手机发几条消息：一条普通文字、一条 @某人、一条引用回复、一条「测试 作业 明天交」。在 `data/messages/<今天>.jsonl` 里检查：群名、发送人（群名片）、时间正确；`@名字` 保留；引用回复变成 `[回复:原话]`。
- [ ] `data/todos.json` 新增了「测试 作业 明天交」，`due` 是北京时间的明天。
- [ ] 程序停止期间别人发的消息，启动后也补进来了（QQ 登录后会补推离线消息，程序再主动拉取一遍历史）。日志出现 `补收（登录后）：…`。
- [ ] 补收热闹的群：停止期间（或机器挂起期间）让测试群发 30 条以上，恢复后对照手机，`data/messages/` 里一条不少。日志 `补收` 一行里「之前没有收到」的条数说明 QQ 自己的补推漏了多少。出现 `当前 QQ 版本不支持获取历史消息` 或 `消息处理出错（group/history …）` 时，把这几行附在问题里。
- [ ] `data/status.json` 的 `state` 为 `online`，`node src/main.mjs health` 第一行是 `状态：正常`。停掉程序后再运行一次，变成 `状态：有问题`，退出码 `2`。
- [ ] `node src/main.mjs new --text` 列出刚才的几条消息，最后一行是 `# cursor=…`；带上这个游标再读一次，没有重复。加 `--settle 10` 时，最近 10 分钟的消息不出现，最后一行多出 `held=…`。
- [ ] 合并转发：转发一段含「作业」的聊天记录，这条消息带有 `forwarded`，`todos.json` 新增 `…#1` 形式的待办。
- [ ] 图片：发一张截图（不是表情包），`data/images/<今天>/` 里有这张图，消息带有 `images`，`new --text` 给出它的完整路径。
- [ ] 合并转发里的图片：转发一段带截图的聊天记录，`forwarded` 里那一条带有 `images`。如果日志出现 `消息处理出错（msg/image）`，说明这个 QQ 版本不能这样下载转发里的图片，请把这行日志附在问题里。
- [ ] 文件：在群里发一个 Word 文件和一个 PDF。`data/files/<今天>/` 里有这两个文件，消息带有 `files`；`new --text` 在文件下面给出「内容」一行，文件旁边生成了 `.txt`。
- [ ] 大文件：发一个超过 30 MB 的文件，`files` 里这一项是 `"skipped": "too_large"`，没有下载。
- [ ] 群公告：启动 20 秒后拉取一次，之后每 30 分钟一次；最近 14 天的公告以 `"kind":"notice"` 出现在 jsonl 里，日志出现 `群公告 [...]`。带图片的公告有 `images`，图片能打开（日志里有 `群公告图片没能下载` 时附上这行）。
- [ ] 撤回：发一条「测试 作业 明天交」再撤回，jsonl 多一行 `"kind":"recall"`，`todos.json` 里对应的待办带上 `recalled_at`。
- [ ] `node src/main.mjs watch` 改一次名单，日志和 `status.json` 的 `watching` 随即变化，QQ 没有重启。
- [ ] 连续运行 30 到 60 分钟，对照手机检查一个活跃的群：消息没有缺漏，也没有重复。

有任何一项不符合，收集 `data/run.log`（或终端输出）、`data/qq.log` 和出问题的那几行 jsonl，把群号、QQ 号打码后提交问题。

## 8. 更新

```bash
git pull
```

脚本方式：重新运行 `SKIP_QQ=1 scripts/install.sh`（重新编译原生引导器），然后重启。Docker 方式：`docker compose build`，再 `docker compose up -d`。数据目录和登录状态不受影响。

## 9. 常见问题

- **二维码过期**：`bash scripts/service.sh restart`，再 `node src/main.mjs qr` 截一张新的；用 VNC 时直接点刷新。
- **`qr` 截出来的图里没有二维码**：QQ 可能还没启动完，等 10 秒再截；图上是转圈或网络错误时，见第 1 节，这台机器连不上 QQ 的登录服务器。
- **扫码被拒绝**：必须用手机 QQ 的摄像头对着屏幕扫，不能扫保存的图片。
- **登录一直转圈**：网络问题，见第 1 节的机器说明，换一台能直连 QQ 登录服务器的机器。
- **`install.sh` 下载 QQ 失败**：无法访问腾讯的下载服务器。用 `QQ_DEB_URL` 指定安装包，或者先手动装到 `/opt/QQ` 再运行 `SKIP_QQ=1 scripts/install.sh`。
- **提示 `QQ 已在运行`**：上一个 QQ 进程没有退出，用 `pgrep -ax qq` 找到并停止。
- **`todos.json` 没有新增**：用 `OPENMUSE_VERBOSE=1` 启动，看消息有没有进来。`data/messages/` 里有消息但没有待办，说明没有命中关键词（`src/todo-rules.mjs`）；用 `new` 读取全部消息的方式不受关键词影响。
- **QQ 版本提示未经验证**：先运行 `node src/main.mjs doctor`，或直接试运行；有问题时换一个 QQ 版本。
- **文件的「内容」提示要先安装某个工具**：PDF 需要 `poppler-utils`，旧版 Office 文件需要 `catdoc`（或 LibreOffice）。装好后再读一次就有了。
- **补收时某些群报 `QQ 拒绝获取历史消息`**：程序已经换过方法、重试过一次。这些群的离线消息只能靠 QQ 自己补推，其他群不受影响。请记下群号，看这些群在手机 QQ 上有没有共同点（刚加入、看不到更早的聊天记录、被禁言或只有管理员能发言），附在问题里。
- **文件显示「没能下载」**：看日志里 `消息处理出错（msg/file）` 那一行；文件超过 `fileMaxMB` 时显示「超过下载上限」。

## 10. 已知限制

- 非官方项目，账号有被限制或封禁的风险，建议使用小号，风险自负。
- 图片只保存文件，图里的字由 AI 助手看图识别；文件里只有压缩包、视频和扫描件没有文字；语音只有 QQ 提供转写时才有文字；视频不下载；群公告最多延迟 30 分钟；撤回只做标记，不删除。
- 本项目新写的消息处理部分还没有在真实账号上运行过，见 README 的「项目状态」。
