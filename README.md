# openmuse-qq

无界面的 QQ 群消息采集服务。它挂在 Linux QQ 上，把选定群的消息整理成文本文件，交给个人 AI 助手（例如 Muse）读取和判断，AI 助手再把其中的通知、作业和活动整理成待办。待办在 AI 助手自己的页面里查看和管理，本项目也提供了这个页面（[`space/index.html`](space/index.html)）。

> [!WARNING]
> 非官方项目，与腾讯无关。挂接 QQ 客户端可能违反《QQ 软件许可及服务协议》，账号有被限制或封禁的风险。建议使用小号，风险自负。

## 交给 Muse 部署

先说结论：**Muse 自己的机器上跑不了监听器。** Muse 的机器出网只走代理、只放行 443 端口的 HTTPS，QQ 登录要直连的腾讯服务器连不上。2026-11-30 在 Muse 上实测：安装、挂接都正常，登录窗口却显示「网络连接已断开」，二维码出不来。Muse 的机器还会被换掉，装好的 QQ 和登录状态都留不住。

所以监听器要跑在一台能直连 QQ、一直开着的机器上。目前跑通的只有 **InstaBox 云沙盒**：作者自己开的一台 InstaBox 机器从 2026-11-28 起在线，读 43 个群（源码和文档里的 `ev` 就是作者给这台机器起的名字）。Muse 空间的后端连不上任何机器，每 30 分钟的同步是派 agent 通过 InstaBox 连接器上去读新消息。

这也不是字面上的一键：Muse 照着清单一步步搭，机器要有，码要你本人扫。在 Muse 里连好 InstaBox 连接器，然后发一句话：

> 按 https://github.com/Bigcheese18/openmuse-qq 仓库里的 docs/MUSE-DEPLOY.md，帮我部署 QQ 群待办：用 InstaBox 开一台云沙盒跑监听器，再建一个「QQ群待办监听」空间。

Muse 会按 [docs/MUSE-DEPLOY.md](docs/MUSE-DEPLOY.md) 执行：开机器 → 测网络 → 安装 → 启动 → 把二维码截图发给你扫 → 选群 → 建空间 → 接线 → 验收。你只需要：

1. 准备一个 QQ 小号，并确认知道封号风险；
2. 用手机 QQ 的「扫一扫」扫 Muse 发来的二维码截图。截图要显示在**另一块屏幕**上（电脑、平板），不能用同一部手机扫自己屏幕上的图；
3. 告诉 Muse 要读哪些群；想用「加入日历」的话，先在 Muse 里配对自己的手机。

想用自己的 VPS：清单里留了 SSH 这条路（你把 IP、端口、账号和密码给 Muse），但还没跑通过。Muse 出网只放 443，SSH 默认的 22 端口多半也连不上；清单会先测，连不上就改用云沙盒。

想自己动手部署，见下面的「快速开始」和 [docs/DEPLOY.md](docs/DEPLOY.md)。

## 工作方式

```
Linux QQ（运行在 Xvfb 虚拟屏幕上）
  └─ 原生挂接（LD_PRELOAD）→ QQ 内的脚本：群消息转文本、展开合并转发、下载图片和群文件、拉取群公告、识别撤回
       └─ 本机 Unix 套接字 → openmuse-qq 主进程，写入数据目录 data/：
            messages/YYYY-MM-DD.jsonl   全部消息，按天分文件
            images/                     图片（含合并转发和群公告里的）
            files/                      群文件，以及从中提取的文字
            todos.json                  按关键词挑出的通知（可选用）
            groups.json、status.json    群列表、运行状态
            （可选）Webhook 推送

AI 助手：node src/main.mjs new 读取新消息（附图片路径、文件内容）→ 判断哪些是待办 → 存进自己的后端 → 在待办页面里查看
```

- 只有一个 Node.js 进程，没有 npm 依赖。
- 不调用任何大模型 API：判断和总结由 AI 助手完成。
- 只读：没有发送消息或执行群管理操作的通道，登录凭据不会离开 QQ 进程。

## 快速开始

手动部署（不经过 Muse）。部署前先确认这台机器能登录 QQ，方法见 [docs/DEPLOY.md](docs/DEPLOY.md#2-验证登录)。

不用 Docker（Debian / Ubuntu，需要 Node.js 22+，以及 root 或 sudo）：

```bash
bash scripts/install.sh
```

```bash
bash scripts/service.sh start      # 后台运行，崩溃后自动重启，日志在 data/run.log
node src/main.mjs qr               # 等 20~30 秒后截屏，得到 data/qr.png
```

把 `data/qr.png` 显示在屏幕上，用手机 QQ 的摄像头扫。也可以用 VNC 扫码：`OPENMUSE_VNC=1 OPENMUSE_VNC_PASSWORD=换个密码 scripts/run.sh`。

使用 Docker：

```bash
docker compose build
```

```bash
OPENMUSE_VNC=1 docker compose up -d
```

用 VNC 时，VNC 只监听本机 5900 端口：先用 `ssh -L 5900:127.0.0.1:5900 …` 建立隧道再连接，然后用手机 QQ 的摄像头扫屏幕上的二维码。Docker 方式也可以不开 VNC，用 `docker compose exec openmuse-qq node src/main.mjs qr` 截屏。登录状态保存在磁盘上，之后启动时去掉 `OPENMUSE_VNC=1`，一般不需要重新扫码。

登录后选择要读取的群：

```bash
node src/main.mjs groups
```

```bash
node src/main.mjs watch 123456789 987654321
```

常驻运行、上线检查和常见问题见 [docs/DEPLOY.md](docs/DEPLOY.md)。

## 命令

| 命令 | 作用 |
| --- | --- |
| `scripts/run.sh` | 启动：虚拟屏幕、可选的 VNC、QQ 和消息采集（即 `node src/main.mjs start` 加上屏幕） |
| `scripts/service.sh start\|stop\|restart\|status` | 在后台运行 `run.sh`，异常退出 10 秒后自动重启；日志在 `data/run.log`。等待扫码时 `restart` 会换一张新的二维码 |
| `node src/main.mjs qr [--out 文件]` | 把虚拟屏幕截成 PNG（默认 `data/qr.png`），不开 VNC 也能扫码登录；同时显示当前状态（等待扫码 / 已登录） |
| `node src/main.mjs new [--since 游标] [--text] [--settle 10]` | 读取上次之后的全部新消息（含转发内容、图片路径、文件及其中的文字、群公告、撤回）和新游标。`--settle` 把最近几分钟和还在连发的消息留到下次。AI 助手每次同步时调用 |
| `node src/main.mjs health [--json]` | 检查是否在正常接收：程序在不在跑、QQ 是否在线、多久没有新消息、磁盘还剩多少。退出码 `0` 正常、`1` 需要注意、`2` 有问题。AI 助手每次同步前调用，不正常时提醒用户 |
| `node src/main.mjs review [--days 7] [--known 文件\|-]` | 抽查：关键词规则挑出、但空间里没有记录的消息（`--known` 给出空间里已有记录的消息 id）。AI 助手每周调用一次 |
| `node src/main.mjs groups` | 列出账号加入的群：群号、群名、人数、是否读取（登录过一次后才有） |
| `node src/main.mjs watch [群号…] [--all]` | 设定读取哪些群：列出全部要读的群号；`--all` 读取所有群；不带参数时显示当前名单。程序运行中立即生效，不用重启 QQ |
| `node src/main.mjs replay [天数]` | 用关键词规则重新扫描已保存的消息，补充 `todos.json`（修改关键词后使用） |
| `node src/main.mjs doctor` | 检查 QQ、原生组件和配置 |

使用 Docker 时，在命令前加 `docker compose exec openmuse-qq`，例如 `docker compose exec openmuse-qq node src/main.mjs groups`。

## 配置

配置文件是 `config/openmuse-qq.json`（Docker 为 `docker-data/config/openmuse-qq.json`），可以从 `config/openmuse-qq.example.json` 复制。没有配置文件时全部使用默认值。

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `groups` | `[]` | 要读取的群：群号，或 `{ "id": 123, "name": "模电课程群" }`（写了名字时，`todos.json` 用这个名字）。空数组表示读取所有群 |
| `groupsFile` | `""` | 单独存放群名单的 JSON 文件，路径相对配置文件，格式见 `config/groups.example.json`；与 `groups` 合并。也可以用环境变量 `OPENMUSE_GROUPS_FILE` 指定 |
| `timezone` | `Asia/Shanghai` | 截止日期和按天分文件都按这个时区计算 |
| `ignoreSelf` | `true` | 不保存本账号自己发的消息 |
| `maxAgeMinutes` | `1440` | QQ 启动或机器唤醒后会补收离线消息，早于这个时间的消息跳过 |
| `backfill` | `true` | 登录后、机器从挂起中恢复后，主动拉取各群在离线期间的历史消息（最多 `maxAgeMinutes`），补上 QQ 没有补推的部分。见 [docs/SPACE.md](docs/SPACE.md#补收) |
| `keepDays` | `30` | `messages/`、`images/`、`files/` 的保留天数（`todos.json` 不清理） |
| `mediaKeepDays` | `0` | `images/`、`files/` 单独的保留天数，`0` 表示与 `keepDays` 相同。磁盘紧张时调小（例如 `7`）：图片和文件占大部分空间，AI 助手在下一次同步时就已经读过 |
| `expandForwards` | `true` | 展开合并转发（嵌套的展开一层，最多 100 条） |
| `downloadImages` | `true` | 下载照片（不含表情包），包括合并转发和群公告里的 |
| `imageMinKB` | `10` | 小于这个大小的图片不下载 |
| `downloadFiles` | `true` | 下载群里发的文件，`new` 读取时提取其中的文字 |
| `fileMaxMB` | `30` | 大于这个大小的文件不下载，只记录文件名和大小 |
| `noticePollMinutes` | `30` | 拉取群公告的间隔，`0` 表示关闭 |
| `noticeMaxAgeDays` | `14` | 发布时间早于这么多天的公告不记录 |
| `batch.*`、`webhook.*` | | 可选的 Webhook 推送，见 [docs/SPACE.md](docs/SPACE.md#webhook可选) |

转发展开、图片和文件下载、群公告只对读取名单里的群进行。

环境变量：`OPENMUSE_GROUPS_FILE`、`OPENMUSE_QQ_ROOT`（默认 `/opt/QQ`）、`OPENMUSE_DATA_DIR`（默认 `data/`）、`OPENMUSE_VNC` / `OPENMUSE_VNC_PASSWORD`、`OPENMUSE_WEBHOOK_URL` / `OPENMUSE_WEBHOOK_TOKEN` / `OPENMUSE_WEBHOOK_SECRET`、`OPENMUSE_VERBOSE=1`（逐条打印收到的消息）。密钥只放在环境变量或 `.env` 里，不要写进配置文件。

## 接入 AI 助手

| 文档 | 内容 |
| --- | --- |
| [docs/MUSE-DEPLOY.md](docs/MUSE-DEPLOY.md) | 给 Muse 的部署清单：InstaBox 云沙盒上的测网络、安装、扫码登录、选群，空间的重建、接线和验收 |
| [docs/SPACE.md](docs/SPACE.md) | 读取消息的方法（`new` 命令和游标）、全部输出文件的格式、Webhook |
| [docs/SPACE-UI.md](docs/SPACE-UI.md) | 待办页面需要的后端接口、字段、同步和导入规则、每个按钮调用的接口 |
| [space/index.html](space/index.html) | 待办页面：单个文件，不用构建；直接用浏览器打开就是演示模式 |

**强烈建议 Muse 直接部署这个页面作为 QQ 群待办的界面**：它是完整的单文件前端，不用构建、不请求外部资源，只要求后端有 7 个基本接口；4 个可选接口（群名单、运行状态、运行记录）没有时页面会自动隐藏对应部分，不影响基本功能。缺的接口按 [docs/SPACE-UI.md §7](docs/SPACE-UI.md#7-部署到-muse-空间) 的 agent 中转方式补上即可，不用改页面。Muse 之外的个人 AI 按 [docs/SPACE-UI.md](docs/SPACE-UI.md) 实现这些接口即可接入。

## 项目状态

- 原生挂接层沿用上游 OpenQQ，没有改动。同一套挂接已经在 Linux QQ 3.2.34-53644 上用真实账号跑通过（运行的是完整的上游 OpenQQ）。
- 本项目新写的部分（消息转文本、合并转发、图片、群公告、撤回、群列表）已在真实账号上跑通过：2026-11-28 在 InstaBox 机器上，Linux QQ 3.2.34-53644，QQ 号 2123862754，扫码登录后上线，消息实时流入，43 个群在读。首次部署时仍请按 [docs/DEPLOY.md](docs/DEPLOY.md#7-上线检查) 的上线检查逐项确认。
- 群文件下载、合并转发里的图片、群公告图片、主动补收历史消息是之后加的，还没有在真实账号上跑过，上线检查里有对应的项目。从文件中提取文字的部分用真实的 Word、Excel、PowerPoint（新旧格式）、PDF 和 GBK 编码的文本文件测试过。
- 安装和启动脚本在 Ubuntu 24.04 上实测过，下载 QQ 安装包这一步除外。Docker 镜像还没有完整构建过。
- `scripts/service.sh` 和截屏扫码的 `qr` 命令是为交给 Muse 部署新加的：截屏转 PNG 有自动测试，但还没有在真实的 QQ 登录界面上跑过，首次使用时请确认截图里能看到二维码。

## 资源占用

实测（2026-11-28，InstaBox，4 vCPU / 8 GiB，Debian 13，Linux QQ 3.2.34-53644，读取 43 个群）：

| 进程 | 内存（RSS） | CPU |
| --- | --- | --- |
| openmuse-qq 主进程（`node src/main.mjs`） | 约 37 MB | 空闲时 0.0%，有消息时短暂唤醒处理 |
| Linux QQ（Electron，各进程合计） | 约 870 MB | 合计约 10% |
| Xvfb + Xvnc（虚拟屏幕） | 约 60 MB | 接近 0% |

整机内存 8 GB，用了约 1 GB，还剩约 7 GB；负载约 0.12。QQ 本体是主要的内存和 CPU 开销。

## 已知限制

- 图片只保存文件，图里的字由 AI 助手看图识别。语音只有 QQ 提供了转写时才有文字；视频只显示 `[视频]`，不下载。
- 文件：压缩包、视频和扫描版 PDF 没有可提取的文字，只给出文件路径；超过 `fileMaxMB` 的文件不下载。
- 群公告靠定时拉取，最多延迟 `noticePollMinutes` 分钟。
- 撤回只做标记（`messages/` 里的撤回记录、`todos.json` 里的 `recalled_at`），不删除已保存的内容。
- 消息 id 是字符串 `"群号:消息号"`，因为 QQ 原始的消息号超出了 JavaScript 能精确表示的整数范围。

## 开发

```bash
npm test
```

先编译原生组件，再运行全部测试：原生启动器和 `LD_PRELOAD` 引导对模拟 QQ 的挂接、QQ 内脚本对模拟会话的消息转换、合并转发、图片和文件下载、群公告、撤回、补收历史消息、IPC 端到端、关键词和截止日期规则、按天分文件与去重、文件文字提取、`new` / `health` / `review` / `groups` / `watch` / `replay` 命令、Webhook 签名，以及待办页面与接入文档是否一致。测试不会启动真实的 QQ。PDF 的测试需要 `pdftotext`，没有时跳过。

每次推送到 GitHub 都会自动运行全部测试（`.github/workflows/test.yml`），结果在仓库的 Actions 页面；没有通过时提交旁边显示红叉。

## 与上游的关系

本项目基于 [feijx3/OpenQQ](https://github.com/feijx3/OpenQQ) 精简而来：保留 C++ 原生挂接（`LD_PRELOAD` 注入 QQ NT 的 `wrapper.node`，不开调试端口，不修改 QQ 安装目录），删除了 WebUI、OneBot、发送消息和全部群操作、图形化 Bot、AI 接入、MCP、SDK 和 Windows 支持。修改清单见 [NOTICE.md](NOTICE.md)。

## 许可证

[GNU Affero General Public License v3.0 或更高版本](LICENSE)，与上游 OpenQQ 相同。
