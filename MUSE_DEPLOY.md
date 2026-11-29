# Muse 一句话部署（执行清单）

> 给 Muse 看的。用户只发一句话，Muse 按本文件从上到下执行：在 InstaBox 机器上装好并登录监听器，再建好「QQ群待办监听」空间。
> 人想了解原理和手动部署，看 [README.md](README.md) 和 [docs/DEPLOY.md](docs/DEPLOY.md)。

用户发给 Muse 的话：

> 按 https://github.com/Bigcheese18/openmuse-qq 仓库里的 MUSE_DEPLOY.md，帮我部署 QQ 群待办：用 InstaBox 开一台机器跑监听器，再建一个「QQ群待办监听」空间。

---

## 为什么一定要用 InstaBox，不能用 VPS

```
 Muse 空间（页面 + 后端 + 数据库）
   │  后端连不上任何机器，只能派 Muse 的 agent 去做
   ▼
 Muse agent ──InstaBox 连接器（执行命令、取文件）──► InstaBox 机器
                                                    └─ openmuse-qq + Linux QQ（Xvfb 虚拟屏幕）
                                                         └─ data/：群消息、图片、文件、状态
 Muse agent ──✗──► 你自己的 VPS        （Muse 没有 SSH，连不上）
```

- 空间后端不能主动连接任何机器；每次同步都是派 Muse 的 agent 用 **InstaBox 连接器** 在机器上执行 `node src/main.mjs new`，读回新消息。
- Muse 没有 SSH，**连不上你自己的 VPS 或服务器**。监听器装在 VPS 上，Muse 就读不到消息。所以这份清单只用 InstaBox 机器。
- VPS、Docker、SSH 隧道 + VNC 的部署方式留给能 SSH 的 AI 或人工，见 [docs/DEPLOY.md](docs/DEPLOY.md)。

---

## 执行规则（先读）

- **按顺序执行**，每步检查“成功判据”；不满足就按“失败时”处理，不要跳步，不要自己发明替代方案。
- 标 **【停：问用户】** 的地方，必须等用户回复或操作完再继续。
- 第 1~5 步的命令全部用 **InstaBox 连接器在同一台机器上**执行。记下两个值，第 6 步要用：
  - `<HOST>`：这台机器在 InstaBox 里的名字；
  - `<DIR>`：安装目录，默认 `$HOME/openmuse-qq`，用 `cd ~/openmuse-qq && pwd` 得到绝对路径。
- 群消息、图片、群文件只留在这台机器和用户自己的 Muse 空间里，不要发到别处。
- 机器休眠或到了时长上限，命令会失败：先 resume 这台机器再重试一次。QQ 会话会保留，不用重新扫码。

---

## 第 0 步：一次问清楚 【停：问用户】

一次性告诉用户下面几点，并等他确认：

1. **用 QQ 小号。** 这是非官方挂接，账号有被限制或封禁的风险。同一个号同一时间只能登录一个电脑端，这台机器登录后，用户别的电脑上的 QQ 会被踢下线。
2. **扫码要两样东西**：一部登录了这个 QQ 号的手机，和另一块能显示图片的屏幕（电脑、平板）。用手机 QQ 的「扫一扫」对准屏幕上的二维码。**不能**用同一部手机扫自己屏幕上的图，也不能从相册识别，QQ 会拒绝。
3. 确认 InstaBox 连接器已经连好。
4. 要读哪些群：可以登录后看着群列表再选（第 5 步）。

## 第 1 步：准备机器

用 InstaBox 新建一台机器，或者用用户指定的机器。能选配置时选：Debian 12/13 或 Ubuntu 22.04/24.04，x64 或 arm64，至少 2 核、4 GB 内存、10 GB 磁盘（实测读 43 个群时整机用约 1 GB 内存，见 README「资源占用」）。

```bash
uname -m; . /etc/os-release && echo "$ID $VERSION_ID"; node -v 2>/dev/null || echo "no node"; git --version 2>/dev/null || echo "no git"
[ "$(id -u)" = 0 ] && echo root || (sudo -n true && echo sudo-ok || echo no-sudo)
```

- **成功判据**：`x86_64` 或 `aarch64`；`debian` 或 `ubuntu`；`root` 或 `sudo-ok`。
- Node.js 不是 v22 以上，或者没有 git 时安装（root 用户去掉 `sudo`）：

  ```bash
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs git
  ```

- **失败时**：不是 Debian/Ubuntu、没有 root 也没有 sudo：换一台机器。

## 第 2 步：下载和安装

```bash
cd ~ && ( [ -d openmuse-qq ] || git clone https://github.com/Bigcheese18/openmuse-qq.git ) && cd openmuse-qq && pwd
bash scripts/install.sh
```

`install.sh` 会装系统依赖（Xvfb、截屏用的 `xwd`、读 PDF/Office 文字的工具等），把 Linux QQ 装到 `/opt/QQ`，编译原生引导器，最后运行 `doctor`。要几分钟。

- **成功判据**：最后一行是 `[openmuse-qq] 装好了…`；上面 `doctor` 输出的 JSON 里 `qq` 有 `version`，`native.ready` 是 `true`。
- **失败时**：
  - 下载 QQ 失败：机器访问不了腾讯的下载服务器。请用户给一个 Linux QQ 的 `.deb` 下载地址，然后运行 `QQ_DEB_URL=<地址> bash scripts/install.sh`。
  - 其他报错：把最后 20 行发给用户，停下。

## 第 3 步：启动

```bash
bash scripts/service.sh start
sleep 30; tail -n 20 data/run.log
```

`service.sh` 在后台运行 `scripts/run.sh`（虚拟屏幕 + QQ + 消息采集），异常退出 10 秒后自动重启，日志在 `data/run.log`。

- **成功判据**：日志里有 `已挂接 QQ`。
- **失败时**：35 秒还没有 `已挂接 QQ`，看日志里以 `native` 开头的行和 `data/qq.log` 的最后 20 行，发给用户，停下。

## 第 4 步：扫码登录 【停：问用户】

```bash
node src/main.mjs qr
```

它把虚拟屏幕截成 PNG（默认 `data/qr.png`），输出两行：图片的完整路径，和 `# state=…`。

1. **马上**用 InstaBox 的文件接口把这张图取回来，在对话里显示给用户。二维码大约 2 分钟过期，取图、显示要快。
2. 告诉用户：打开手机 QQ →「扫一扫」→ 对准**另一块屏幕**上的这张图 → 在手机上点确认登录。
3. 每 10 秒检查一次，最多 3 分钟：

   ```bash
   grep -o '"state": *"[a-z_]*"' data/status.json; grep -E '已登录|已挂接' data/run.log | tail -n 2
   ```

- **成功判据**：`"state": "online"`，日志里有 `QQ <号> 已登录，开始保存…的消息`。
- **失败时**：
  - 用户说过期了、扫不出来，或者 3 分钟还没登录上：`bash scripts/service.sh restart`，等 30 秒，重新 `node src/main.mjs qr`，再取图显示一次。
  - 截图上没有二维码，或者扫码后一直转圈、提示网络错误：这台机器连不上 QQ 的登录服务器（见 [docs/DEPLOY.md 第 1 节](docs/DEPLOY.md#选择机器)）。换一台 InstaBox 机器，从第 1 步重来。
  - 截图上是一个需要点击的按钮或弹窗，不是二维码：把截图发给用户说明情况。这种情况需要用 VNC 点击（docs/DEPLOY.md 第 2 节），超出本清单的范围，停下。

## 第 5 步：选择读取的群 【停：问用户】

```bash
node src/main.mjs groups
```

输出 `群号 | 群名 | 人数 | 在收/不收`，最后一行是 `TOTAL N`。如果提示还没有群，等 30 秒再试（QQ 登录后才推送群列表）。

把群名和人数列给用户（群号可以不显示），问要读哪几个。然后：

```bash
node src/main.mjs watch <群号1> <群号2> …     # 列出全部要读的群；全读就用 --all
```

- **成功判据**：输出 `已保存：读取 N 个群`，并且 `正在运行的程序（PID …）已按新名单读取`。

## 第 6 步：建「QQ群待办监听」空间

新建一个 Muse 空间（web_fullstack，TypeScript），名称「QQ群待办监听」。记下它的 slug，记作 `<SLUG>`。

**后端**：照搬仓库里的 [`space/backend/`](space/backend/)，它就是作者线上空间的后端，2026-11-29 从线上原样复制：

| 仓库里的文件 | 放到空间里 |
| --- | --- |
| `space/backend/server/schema.ts` | 后端表结构 |
| `space/backend/server/actions.ts` | 后端全部动作（server actions） |
| `space/backend/drizzle/*.sql` | 数据库迁移，**按文件名编号顺序**应用 |
| `space/backend/space.json` 的 `managedCronJobs` | 每 30 分钟自动执行一次 `requestSync` |

`actions.ts` 里交给 agent 的任务说明写的是作者自己的机器。搬过去以后，把下面三个字符串全部替换成这次的值（它们只出现在字符串和注释里，直接查找替换即可）：

| 原文 | 换成 |
| --- | --- |
| `/data/home/openmuse-qq` | `<DIR>` |
| `ev`（机器名，例如「InstaBox 机器 ev」「在 ev 上执行」，以及 `host` 的默认值 `"ev"`） | `<HOST>` |
| `qqqun-dai-ban-jian-ting-2` | `<SLUG>` |

**前端**：用仓库里的 [`space/index.html`](space/index.html)，单个文件，不用构建。只改一处：把脚本里的 `call(op, params)` 改成调用空间的后端动作，不再发 HTTP 请求。页面用的接口名是小写，后端动作是驼峰，按忽略大小写对应：

| 页面 `call('…')` | 后端动作 |
| --- | --- |
| `listtodos` / `addtodo` / `updatetodo` / `settodostatus` / `deletetodo` | `listTodos` / `addTodo` / `updateTodo` / `setTodoStatus` / `deleteTodo` |
| `getsyncstatus` / `requestsync` | `getSyncStatus` / `requestSync` |
| `listgroups` / `savegroups` / `getlistenerstatus` / `listsynclog` | `listGroups` / `saveGroups` / `getListenerStatus` / `listSyncLog` |

后端出错时，`call()` 要抛出带原因的错误（页面会显示原因并撤回改动）。页面的其他部分**不要改**，界面习惯是用户定的，见 [docs/SPACE-UI.md 第 1 节](docs/SPACE-UI.md#页面行为用户定)。接口和字段约定见 docs/SPACE-UI.md 第 2~4 节。

- **成功判据**：打开空间页面，不再显示“演示模式”；待办列表为空、没有报错。

## 第 7 步：首次同步和验证

1. 在页面上点「刷新」（或者直接调用 `requestSync`）。它会派 agent 到 `<HOST>` 上执行 `new`、判断待办、导入，并把监听状态和群名单写回空间。
2. 等这次同步结束，检查：
   - `getSyncStatus` 有 `lastSyncAt`，没有 `error`；
   - 页面状态栏显示「在听」和群数；「读取哪些群」能列出第 5 步选的群。
3. 请用户在一个在读的群里（最好是只有自己和小号的测试群）发一条「测试 作业 明天交」。在机器上确认收到了：

   ```bash
   node src/main.mjs new --text --hours 1 | tail -n 5
   ```

   这条命令只读，不会动空间里保存的游标。同步时带 `--settle 10`，最近 10 分钟的消息会留到下一次，所以页面上大约 10~40 分钟后出现这条待办。

- **成功判据**：上面三项都满足，`new` 的输出里有这条测试消息。

## 第 8 步：报告

按这个格式告诉用户（不要贴群消息原文）：

```
QQ 群待办已部署
- 监听器：InstaBox 机器 <HOST>，目录 <DIR>，QQ 已登录，在读 N 个群
- 空间：QQ群待办监听（<SLUG>），每 30 分钟自动同步一次，也可以在页面上点「刷新」
- 测试消息：已收到，待办会在下次同步后出现
- 需要你做的：别在其他电脑上登录这个 QQ 号（会把这台机器踢下线）；被踢或登录失效时，告诉我「重新扫码」
```

---

## 日常运维（同步时 Muse 自己处理）

每次同步先运行 `node src/main.mjs health`，按结果处理：

| health 的问题 | Muse 做什么 |
| --- | --- |
| 程序没有在运行 | 机器重启过：`bash scripts/service.sh start`，30 秒后再运行 `health` |
| QQ 被踢下线 / 在等待登录 | 告诉用户需要重新扫码，按第 4 步重来（`service.sh restart` → `qr` → 显示 → 等登录） |
| 磁盘剩不到 2 GB | 在 `config/openmuse-qq.json` 里设 `"mediaKeepDays": 7`，然后 `bash scripts/service.sh restart` |
| 读取的群很久没有新消息 | 先确认群里确实没人说话，再提醒用户 |

更新到仓库最新版：

```bash
cd <DIR> && git pull && SKIP_QQ=1 bash scripts/install.sh && bash scripts/service.sh restart
```

## 禁止

- 不要在用户确认第 0 步之前开始安装或登录。
- 不要把群消息、图片、群文件、`data/` 目录发到 InstaBox 机器和用户自己的 Muse 空间以外的地方。
- 不要改 `space/index.html` 的界面和行为，只改 `call()`。
- 导入待办时只新增，不覆盖用户改过、打过勾、删掉的记录（docs/SPACE-UI.md 第 4 节「只新增，不覆盖」）。
- 不要改 `scripts/`、`src/`、`native/` 里的代码来绕过某个失败，把失败原因告诉用户。
