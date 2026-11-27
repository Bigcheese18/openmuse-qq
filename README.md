# openmuse-qq

> 把 QQ 群消息交给 Muse：Muse 负责部署，Muse 的空间负责看。仓库里没有任何界面。

这个仓库是给 Muse 的部署包：把仓库发给 Muse，Muse 就能把它装到沙盒、VPS 或者自己的机器上跑起来，QQ 群消息自动变成待办；待办只在 Muse 的空间里看，所以部署的东西完全不要 UI。

> [!WARNING]
> 非官方项目，与腾讯无关。挂接 QQ 客户端可能违反《QQ 软件许可及服务协议》，账号有被限制或封禁的风险。建议用小号，风险自负。

## 两条路，同一份 todos.json

| | A 路：完整 OpenQQ + `listener/` | B 路：精简版 `src/` |
| --- | --- | --- |
| 状态 | **已验证，正在跑**：2026-11-27 起在 InstaBox 上真号登录，41 个群 | **还没在真号上验证**，按 [DEPLOY.md](docs/DEPLOY.md#5-主号切换验证-b-路) 做一轮 |
| 要装什么 | 上游 [OpenQQ](https://github.com/feijx3/OpenQQ)（含 WebUI，`npm install` + 构建）+ listener（依赖 `ws`） | Linux QQ + 本仓库；没有 npm 依赖 |
| 怎么拿消息 | OpenQQ 的 OneBot 正向 WebSocket → listener | QQ 进程里直接转成文本，一个进程 |
| 待办 | `listener/data/todos.json` | `data/todos.json` |
| Docker | 不需要 | 可用可不用（Altare 这类不能跑 Docker 的机器用 `scripts/`） |

两条路用同一套关键词规则和截止时间算法（[`src/todo-rules.mjs`](src/todo-rules.mjs)），写出的 `todos.json` 字段一样，Muse 读文件、调空间接口导入的方式一样，见 [docs/SPACE.md](docs/SPACE.md)。都不调大模型 API，不需要 Anthropic API Key；标题总结和去重是空间导入时做的。

B 路推荐的用法是：Muse 每次同步用 `node src/main.mjs new` 读上次之后的**全部新消息**，自己逐条判断哪些是通知、作业、活动，再总结进空间，不靠关键词（见 [docs/SPACE.md](docs/SPACE.md#b-路muse-每次同步怎么读)）。B 路对在收的群还多做四件事：展开合并转发（里面的通知各自变成待办）、定时拉群公告（也按关键词变成待办）、下载照片给 Muse 看图、撤回时给对应的待办标上 `recalled_at`。另外写全量消息（`data/messages/YYYY-MM-DD.jsonl`）、图片（`data/images/`）、群列表（`data/groups.json`）和运行状态（`data/status.json`）。格式和 Muse 要配合的地方见 [docs/SPACE.md](docs/SPACE.md)。

## 页面

待办在 Muse 空间里看。页面是 [`space/index.html`](space/index.html)：单个文件、不用构建，浏览器直接打开就能看演示。它要后端提供哪些接口、待办有哪些字段、同步和导入怎么去重（只新增、不覆盖）、每个按钮调哪个接口，都写在 [docs/SPACE-UI.md](docs/SPACE-UI.md)。按那份文档实现接口，别的个人 AI 也能接上这个页面。

## 部署

**第一步永远是：确认这台机器能登录 QQ。** 登录不通，后面都白做。Muse 本机就是实测不通的例子。各台机器的情况、登录验证和保活见 [docs/DEPLOY.md](docs/DEPLOY.md)。

B 路，不用 Docker（Altare、Muse 本机、InstaBox、没有 Docker 的 VPS；Debian / Ubuntu，需要 Node.js 22+）：

```bash
scripts/install.sh
```

```bash
OPENMUSE_GROUPS_FILE=listener/groups.json OPENMUSE_VNC=1 OPENMUSE_VNC_PASSWORD=换个密码 scripts/run.sh
```

B 路，用 Docker（InstaBox、有 Docker 的 VPS）：

```bash
docker compose build
```

```bash
OPENMUSE_VNC=1 docker compose up -d
```

首次登录：VNC 只监听本机 5900 端口，用 `ssh -L 5900:127.0.0.1:5900 …` 连过去，用手机 QQ 摄像头对着屏幕上的二维码扫。登录后去掉 `OPENMUSE_VNC=1` 重启，之后一般不用重扫。

A 路的步骤见 [docs/DEPLOY.md](docs/DEPLOY.md#3-a-路完整-openqq--listener已验证)。

## B 路命令

| 命令 | 作用 | 对应 A 路 |
| --- | --- | --- |
| `scripts/run.sh` | 启动（虚拟屏幕、可选 VNC、QQ、收消息），等于 `node src/main.mjs start` 加上屏幕 | OpenQQ + `node listener.mjs` |
| `node src/main.mjs new [--since 游标] [--text]` | 读上次之后的所有新消息（含转发、图片路径、群公告、撤回）和新游标，Muse 每次同步用 | listener 的 `messages.jsonl` |
| `node src/main.mjs watch 群号…` | 设定读取哪些群（列出全部要读的群号；`--all` 读所有群；不带参数显示当前名单）。正在运行时立即生效，QQ 不用重启 | 改 `groups.json` 后重启 listener |
| `node src/main.mjs groups` | 列出这个号加入的群：`群号 \| 群名 \| 人数 \| 在收/不收`（登录过一次才有） | `node getgroups.mjs` |
| `node src/main.mjs replay [天数]` | 按关键词规则把已保存的消息重新过一遍，补进 `todos.json`（改了关键词后用） | `node replay.mjs` |
| `node src/main.mjs doctor` | 检查 QQ、原生引导器和配置 | — |

Docker 里在命令前加 `docker compose exec openmuse-qq`，例如 `docker compose exec openmuse-qq node src/main.mjs groups`。

## B 路配置

配置文件 `config/openmuse-qq.json`（Docker 是 `docker-data/config/openmuse-qq.json`），从 `config/openmuse-qq.example.json` 复制；不放也行，全用默认值。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `groups` | `[]` | 要收的群：群号，或 listener 格式的 `{ "id": 123, "name": "模电群" }`（名字会写进待办）。空 = 所有群 |
| `groupsFile` | `""` | 直接读一个 listener 格式的群列表文件，相对配置文件；和 `groups` 合并。也可以用环境变量 `OPENMUSE_GROUPS_FILE` |
| `timezone` | `Asia/Shanghai` | 截止时间、按天分文件都按这个时区 |
| `ignoreSelf` | `true` | 不收挂着的这个号自己发的消息 |
| `maxAgeMinutes` | `1440` | QQ 启动或机器唤醒后会补收离线消息，早于这个时间的跳过 |
| `keepDays` | `30` | `messages/*.jsonl` 和 `images/` 保留天数（`todos.json` 不删） |
| `expandForwards` | `true` | 展开在收群的合并转发（嵌套展开一层，最多 100 条） |
| `downloadImages` | `true` | 下载在收群的照片（表情包不下） |
| `imageMinKB` | `20` | 小于这个大小的图片不下 |
| `noticePollMinutes` | `30` | 多久拉一次在收群的群公告；`0` 关闭 |
| `noticeMaxAgeDays` | `14` | 早于这么多天发布的公告不记 |
| `batch.*`、`webhook.*` | | 可选 Webhook 推送，见 [docs/SPACE.md](docs/SPACE.md#可选-webhook) |

环境变量：`OPENMUSE_GROUPS_FILE`、`OPENMUSE_QQ_ROOT`（默认 `/opt/QQ`）、`OPENMUSE_DATA_DIR`（默认 `data/`）、`OPENMUSE_VNC` / `OPENMUSE_VNC_PASSWORD`、`OPENMUSE_WEBHOOK_URL` / `_TOKEN` / `_SECRET`、`OPENMUSE_VERBOSE=1`（逐条打印收到的消息）。

## 和上游 OpenQQ 比

B 路精简自 [feijx3/OpenQQ](https://github.com/feijx3/OpenQQ)：C++ 原生挂接原样保留（`LD_PRELOAD` 注入 QQ NT 的 `wrapper.node`，不开调试端口、不改 QQ 安装目录；A 路在 Linux QQ 3.2.34 上真号跑通的就是这一层），去掉了 WebUI、OneBot、发送消息和全部动作、图形化 Bot、AI 接入、MCP、SDK、媒体下载和 Windows 支持，见 [NOTICE.md](NOTICE.md)。QQ 里运行的脚本只往外送已经转成文本的群消息；登录凭据不会离开 QQ 进程，也没有任何能让外部控制 QQ 发消息的通道。

## 已知限制

- B 路还没在真号上跑过：挂接层和 A 路相同，但「群消息转文本」是新写的，读了 QQ 内部的几个字段（群名、群名片、@、引用原文），没对着真实消息核对过。验证方法见 [DEPLOY.md](docs/DEPLOY.md#5-主号切换验证-b-路)。
- B 路的转发展开、图片下载、群公告、撤回都照搬了上游的调用方式，但和整条 B 路一样还没在真号上跑过。
- 图片只是存下来，读不读得懂靠 Muse 看图；语音只有 QQ 给了转写才有文字；视频只显示 `[视频]`。
- 群公告靠定时拉，最多晚 `noticePollMinutes` 分钟；公告里的图片只记了张数，没有下载。
- 撤回只给待办标 `recalled_at`，不删已经写下的消息和待办；空间里怎么处理由 Muse 决定。
- 两条路的 `message_id` 不同：A 路是 OpenQQ 的数字编号，B 路是 `"群号:消息号"` 字符串（QQ 原始消息号超过 JS 安全整数）。见 [docs/SPACE.md](docs/SPACE.md#格式对照与要注意的地方)。

## 开发

```bash
npm test
```

会先编译原生组件，然后跑：原生启动器 + `LD_PRELOAD` 引导对模拟 QQ 宿主的挂接测试、QQ 内脚本对模拟会话的消息转换、转发展开、图片下载、群公告、撤回测试、IPC 端到端测试、关键词和截止时间规则、listener 的 `replay.mjs`、B 路写出的 `todos.json` 与 listener 格式一致、按天分文件、去重、`groups` / `replay` 命令、Webhook 签名。测试不会启动真实 QQ。

## 许可证

[GNU Affero General Public License v3.0 或更高版本](LICENSE)，与上游 OpenQQ 相同；`listener/` 自带的 `package.json` 写的是 MIT。修改说明见 [NOTICE.md](NOTICE.md)。
