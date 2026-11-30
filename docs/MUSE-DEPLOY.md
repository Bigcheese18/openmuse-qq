# 用这个仓库部署 QQ 群待办（给 Muse 的执行清单）

> 目标：别人把这个仓库地址发给自己的 Muse，Muse 照着这篇从上到下执行，把整套东西部署出来：一台 InstaBox 云沙盒上的**监听器** + Muse 里的**「QQ群待办监听」空间**。
> 这篇只讲部署顺序和接线。接口和同步规则的权威约定在 [SPACE-UI.md](SPACE-UI.md) 和 [SPACE.md](SPACE.md)；人工部署和原理见 [DEPLOY.md](DEPLOY.md) 和 [README](../README.md)。

**结论先说：监听器不能装在 Muse 自己的机器上，目前只有 InstaBox 云沙盒跑通过。** 原因见第 0 节。

用户发给 Muse 的话：

> 按 https://github.com/Bigcheese18/openmuse-qq 仓库里的 docs/MUSE-DEPLOY.md，帮我部署 QQ 群待办：用 InstaBox 开一台云沙盒跑监听器，再建一个「QQ群待办监听」空间。

---

## 0. 先说清楚

### 整体结构：为什么监听器要装在另一台机器上

```
 Muse 空间「QQ群待办监听」（页面 + 后端 + 数据库 + 每 30 分钟的定时同步）
   │  后端连不上任何机器，只能派 agent（spawnTask）去做
   ▼
 Muse agent ──InstaBox 连接器（执行命令、取文件）──► InstaBox 云沙盒（作者的是 ev）
   │                                                └─ openmuse-qq + Linux QQ（Xvfb 虚拟屏幕）──直连──► 腾讯 QQ 服务器
   │                                                     └─ data/：群消息、图片、群文件、状态
   ├──日历工具──► 用户配对的手机日历
   └──✗── Muse 自己的机器：出网只走代理、只放 443，连不上 QQ 登录服务器
```

- **Muse 自己的机器跑不了监听器**（2026-11-30 实测）。它出网只走代理、只放行 443 端口的 HTTPS。QQ 登录要直连的 `ssl.ptlogin2.qq.com`、`api.q.qq.com` 12 秒超时、0 字节，同一台机器上 GitHub 不到 1 秒就通。install.sh、doctor、挂接都正常，登录窗口却显示「网络连接已断开 请检查网络设置」，二维码出不来。这台机器还会被换掉，装好的 QQ 和登录状态都留不住。
- 所以监听器装在一台能直连 QQ、一直开着的机器上。目前跑通的只有 **InstaBox 云沙盒**（作者的那台就是普通的 InstaBox 机器，`ev` 是起的名字；用户新开一台，名字随便起）：agent 用 **InstaBox 连接器**在上面执行命令，取文件用它的文件接口。
- 空间后端不能主动连接任何机器。同步、群名单、运行状态、日历都是后端派 Muse 的 agent 去做，agent 做完再调后端动作回报（第 7 节）。
- 部署完以后，每 30 分钟的定时同步也是派出去的 agent 通过 InstaBox 连接器上去读新消息，没有人在旁边。
- 用户自己的 VPS（走 SSH）是还没跑通过的备选，见第 1 节第 3 条。Docker、SSH 隧道 + VNC 的部署方式留给人工，见 [DEPLOY.md](DEPLOY.md)。

### 什么能做到，什么不能一键（别把做不到的说成能做到）

- **不是字面上的一键。** Muse 照着这份清单一步步搭；监听器一定要一台能直连 QQ 的真机器，登录一定要用户本人扫码。
- **空间不能从仓库直接导入。** 目前没有“仓库地址 → 现成空间”的入口。要新建一个 web_fullstack 空间，再把 `space/backend/`、`space/frontend/` 的源码放进去重建（第 6 节）。空间的身份（slug、数据库、定时任务）存在 Muse 运行时里，不在仓库里。
- **QQ 登录要人扫码。** 用户必须用手机 QQ 的摄像头对着屏幕扫二维码，二维码约 2 分钟过期。你能做的是用 `node src/main.mjs qr` 截屏、把图发给用户，然后等他扫完（第 4 节）。
- **日历要用户自己的配对手机。** 加入/移出日历写的是用户真实的手机日历，部署的用户必须在 Muse 里配对了自己的手机；没配对也能部署，只是日历功能用不了。

部署完得到的是：监听器常驻读群消息；空间页面看待办；每 30 分钟自动同步一次；打开页面有待命助手；点加入日历能写进手机日历。

---

## 执行规则（先读）

- **按顺序执行**，每步检查“成功判据”；不满足就按“失败时”处理，不要跳步，不要自己发明替代方案。
- 标 **【停：问用户】** 的地方，必须等用户回复或操作完再继续。
- 第 2~5 步的命令全部在**同一台部署机器**上、用第 1 节确认的通道执行。记下两个值，第 6 步要用：
  - `<HOST>`：这台机器在 InstaBox 里的名字（用 VPS 时写 SSH 登录目标，如 `root@1.2.3.4`，端口不是 22 就带上端口，如 `root@1.2.3.4（端口 2222）`）；
  - `<DIR>`：安装目录的绝对路径，默认 `$HOME/openmuse-qq`，用 `cd ~/openmuse-qq && pwd` 得到。
- 群消息、图片、群文件只留在这台机器和用户自己的 Muse 空间里，不要发到别处。
- 云沙盒休眠或到了时长上限，命令会失败：先 resume 这台机器再重试一次。QQ 会话会保留，不用重新扫码。VPS 连不上时重试一次，还不行就请用户检查 VPS 是否开着、IP 和密码有没有改。

## 1. 一次问清楚 【停：问用户】

一次性告诉用户下面几点，问齐，等他确认：

1. **用 QQ 小号。** 这是非官方挂接，账号有被限制或封禁的风险。同一个号同一时间只能登录一个电脑端：这台机器登录后，用户其他电脑上的 QQ 会被踢下线。
2. **扫码要两样东西**：一部登录了这个 QQ 号的手机，和另一块能显示图片的屏幕（电脑、平板）。用手机 QQ 的「扫一扫」对准屏幕上的二维码。**不能**用同一部手机扫自己屏幕上的图，也不能从相册识别，QQ 会拒绝。
3. **部署机器**：默认用 **InstaBox 云沙盒**。确认 InstaBox 连接器已经连好（没有就先让用户连上），第 2 步新开一台。**不要**装在你自己的机器上（第 0 节）。

   用户坚持用自己的 **VPS** 时（这条路还没跑通过）：要 IP、SSH 端口（默认 22）、账号和密码，账号要是 root 或者能用 sudo。拿到后先登录执行一次 `echo ok`。你出网只放 443，22 端口多半连不上；连不上就告诉用户原因，改用云沙盒。

   用 VPS 时，定时同步每 30 分钟要重新登录这台 VPS，那时没有人在旁边。最好第一次用密码登录后改用密钥：在你执行 ssh 的地方生成一对密钥（`ssh-keygen -t ed25519`），把公钥追加到 VPS 的 `~/.ssh/authorized_keys`。不管用哪种方式，**不要把密码写进空间源码**：`actions.ts` 里交给 agent 的任务说明会被原样快照进这个仓库。派出去的 agent 登录不了时，告诉用户，改用云沙盒。也提醒用户，密码会留在对话记录里，改用密钥后可以把 VPS 密码改掉。
4. **要读哪些群**：可以登录后看着群列表再选（第 5 步），不要默认全读。
5. **手机日历**：是否已在 Muse 里配对手机。确认用户用的日历和你能调用的日历工具是同一套。
6. 时区默认北京时间（Asia/Shanghai）。全天事件用截止日当天的 UTC 零点（[SPACE-UI.md §2](SPACE-UI.md#2-后端接口) 时区硬规则）。

## 2. 准备部署机器

用 InstaBox 新建一台机器，或者用用户指定的机器（用 VPS 就用用户给的那台）。能选配置时选：Debian 12/13 或 Ubuntu 22.04/24.04，x64 或 arm64，至少 2 核、4 GB 内存、10 GB 磁盘（实测读 43 个群时整机用约 1 GB 内存，见 README「资源占用」）。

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

- **失败时**：不是 Debian/Ubuntu，或者没有 root 也没有 sudo：云沙盒就换一台；VPS 就告诉用户原因，停下。

然后测网络。这一步决定这台机器能不能用，安装之前先做：

```bash
for h in ssl.ptlogin2.qq.com api.q.qq.com; do curl -sS -o /dev/null -m 12 -w "$h %{http_code} %{time_total}s\n" "https://$h/" || echo "$h 不通"; done
```

- **成功判据**：两行都是三位状态码（数字是多少不重要），没有「不通」。
- **失败时**：出现 `000` 或「不通」，这台机器连不上 QQ 登录服务器，装上 QQ 也只会显示「网络连接已断开」。云沙盒就新开一台再测；VPS 就告诉用户，停下。

## 3. 安装并启动监听器

```bash
cd ~ && ( [ -d openmuse-qq ] || git clone https://github.com/Bigcheese18/openmuse-qq.git ) && cd openmuse-qq && pwd
bash scripts/install.sh
```

`install.sh` 会装系统依赖（Xvfb、截屏用的 `xwd`、读 PDF/Office 文字的工具等），把 Linux QQ 装到 `/opt/QQ`，编译原生引导器，最后运行 `doctor`。要几分钟。

- **成功判据**：最后一行是 `[openmuse-qq] 装好了…`；`doctor` 输出的 JSON 里 `qq` 有 `version`，`native.ready` 是 `true`。
- **失败时**：下载 QQ 失败说明这台机器访问不了腾讯的下载服务器，请用户给一个 Linux QQ 的 `.deb` 地址，运行 `QQ_DEB_URL=<地址> bash scripts/install.sh`；其他报错把最后 20 行发给用户，停下。

然后启动：

```bash
bash scripts/service.sh start
sleep 30; tail -n 20 data/run.log
```

`service.sh` 在后台运行 `scripts/run.sh`（虚拟屏幕 + QQ + 消息采集），异常退出 10 秒后自动重启，日志在 `data/run.log`。

- **成功判据**：日志里有 `已挂接 QQ`。
- **失败时**：35 秒还没有 `已挂接 QQ`，看日志里以 `native` 开头的行和 `data/qq.log` 的最后 20 行，发给用户，停下。

## 4. 扫码登录 【停：问用户】

```bash
node src/main.mjs qr
```

它把虚拟屏幕截成 PNG（默认 `data/qr.png`），输出两行：图片的完整路径，和 `# state=…`。

1. **马上**把这张图取回来（VPS 用 `scp`，云沙盒用 InstaBox 的文件接口），在对话里显示给用户。二维码大约 2 分钟过期，动作要快。
2. 告诉用户：打开手机 QQ →「扫一扫」→ 对准**另一块屏幕**上的这张图 → 在手机上确认登录。
3. 每 10 秒检查一次，最多 3 分钟：

   ```bash
   grep -o '"state": *"[a-z_]*"' data/status.json; grep -E '已登录|已挂接' data/run.log | tail -n 2
   ```

- **成功判据**：`"state": "online"`，日志里有 `QQ <号> 已登录，开始保存…的消息`。
- **失败时**：
  - 用户说过期了、扫不出来，或者 3 分钟还没登录上：`bash scripts/service.sh restart`，等 30 秒，重新 `node src/main.mjs qr`，再取图显示一次。
  - 截图上没有二维码、登录窗口显示「网络连接已断开 请检查网络设置」，或者扫码后一直转圈、提示网络错误：这台机器连不上 QQ 的登录服务器（见 [DEPLOY.md「选择机器」](DEPLOY.md#选择机器)）。云沙盒就新开一台 InstaBox 机器，从第 2 步重来；VPS 就告诉用户这台连不上 QQ，停下。
  - 截图上是一个需要点击的按钮或弹窗，不是二维码：把截图发给用户说明情况。这种情况需要用 VNC 点击（DEPLOY.md 第 2 节），超出本清单范围，停下。

## 5. 选择读取的群 【停：问用户】

```bash
node src/main.mjs groups
```

输出 `群号 | 群名 | 人数 | 在收/不收`，最后一行是 `TOTAL N`。提示还没有群时等 30 秒再试（QQ 登录后才推送群列表）。把群名和人数列给用户，问要读哪几个，然后：

```bash
node src/main.mjs watch <群号1> <群号2> …     # 列出全部要读的群；确实要全读才用 --all
node src/main.mjs health
```

- **成功判据**：`watch` 输出 `已保存：读取 N 个群` 和 `正在运行的程序（PID …）已按新名单读取`；`health` 第一行是 `状态：正常`。

## 6. 在 Muse 里重建空间（`space/backend/` + `space/frontend/`）

新建一个 Muse 空间（web_fullstack，TypeScript），名称「QQ群待办监听」，记下它的 slug，记作 `<SLUG>`。仓库里的两份快照就是作者线上空间的源码（2026-11-29 原样复制），各目录的文件说明见 [space/backend/README.md](../space/backend/README.md) 和 [space/frontend/README.md](../space/frontend/README.md)。

1. **后端**：`space/backend/server/actions.ts`、`schema.ts` 放进空间的 `server/src/`；`space/backend/drizzle/` 的 0001~0011 号迁移**按编号顺序**全部应用；`space/backend/space.json` 照搬名称、runtime、入口 `client/dist/index.html` 和 `managedCronJobs`（每 30 分钟执行一次 `requestSync`）。
2. **前端**：`space/frontend/client/` 放进空间的 `client/`，`package.json`、`tsconfig.base.json`、`server/tsconfig.json` 一并对齐。`@hatch/space-sdk` 由平台提供（`file:` 指向平台运行时），不要从 npm 装。页面经 `createActionClient` 按动作名直接调后端，不走 HTTP。
3. **换掉作者自己的值**：源码里写的是作者的机器、目录和空间（作者那台 InstaBox 机器起名叫 `ev`）。按下表查找替换（只出现在字符串、注释和元信息里）：

   | 原文 | 出现在 | 换成 |
   | --- | --- | --- |
   | `/data/home/openmuse-qq` | `actions.ts` 交给 agent 的任务说明 | `<DIR>` |
   | 整词 `ev`（「InstaBox 机器 ev」「在 ev 上执行」、`host` 的默认值 `"ev"`） | `actions.ts`，`schema.ts` 的注释 | `<HOST>`。只换整词，`event`、`every`、`review` 里的 `ev` 不要动 |
   | `qqqun-dai-ban-jian-ting-2` | `actions.ts`、`space.json`、`client/index.html`、`package.json` | `<SLUG>` |

   用 VPS 时，`actions.ts` 的任务说明再改三处，让同步 agent 走 SSH：
   - 「用 InstaBox 连接器在 <HOST> 上执行」改成「SSH 登录 <HOST> 执行」（三处）；
   - 「跑在用户的 InstaBox 机器 <HOST> 上」改成「跑在用户的 VPS <HOST> 上」；
   - 「只有命令失败时（<HOST> 休眠或到时长上限），才先 resume <HOST> 再重试一次」改成「只有命令失败时才重试一次」（三处）。

   取图那句已经写了「用 InstaBox 的文件接口或 scp 取回」，不用改。改完在 `actions.ts` 里搜一遍 `InstaBox`：用 VPS 时，只应该剩下取图那句和代码注释。

4. **构建并先验本地闭环**：构建通过后打开页面，能手动加一条待办、打勾、删除，再继续。

`space/index.html` 是独立的单文件演示版（自带演示数据），不是线上空间，**不要**拿它替换 React 前端。

- **成功判据**：页面能打开，加 / 勾 / 删待办正常，没有报错。

## 7. 接线：同步、待命、日历

后端动作都已实现，你要确认 agent 那一侧的流程跑得通。逐项的做法（同步的 5 个步骤、待命助手的轮询、日历的建删和回报、群名单保存）写在 [space/frontend/README.md「第三步：接线」](../space/frontend/README.md#第三步接线接口与-agent-流程)，这里只列要点：

- **同步**：`requestSync` 只发起、立即返回，由 agent 在 `<HOST>` 上依次执行 `node src/main.mjs health --json` 和 `node src/main.mjs new --since <游标> --text --settle 10`（`more=true` 就续读），按 [SPACE-UI.md §4](SPACE-UI.md#4-同步和导入) 的结构化规则逐条判断，用同一条通道取回需要看的图片和文件（VPS 用 `scp`，云沙盒用 InstaBox 文件接口），经 `updateListenerState` 写回 `data/status.json`、`data/groups.json`，最后调一次 `importJudgedTodos`（只新增，删过的永不再导入）。不要用旧的 `importListenerTodos`。
- **待命助手**：页面打开时 `warmUpAgent` 预热一个 agent，每 5 秒 `pollAgentCommands` 领命令，待命约 3 分钟，状态经 `getAgentStatus` 显示「助手启动中 / 助手已就位」。被唤作待命时，领到命令立刻执行并回报，没命令就轮询到轮次结束。
- **日历**：`requestCalendar` / `requestCalendarBatch` 记 pending 并派 agent；你在用户真实日历里建/删事件（先查重），再调 `confirmCalendar` 回报成败和事件 ID。60 秒没有回报就判失败，所以日历命令要优先办。
- **群名单**：`saveGroups` 存为待应用并派 agent；你在 `<HOST>` 上执行 `node src/main.mjs watch …`，再 `updateListenerState` 回写。
- **定时同步**：确认 managedCronJobs 已生效（每 30 分钟 `requestSync`）。定时同步时没有待命助手，冷启动照付，属正常。

## 8. 部署完的验收

请用户在一个在读的群里（最好是只有自己和小号的测试群）发一条「测试 作业 明天交」，然后逐项检查：

- [ ] 机器上 `node src/main.mjs health` 正常，`node src/main.mjs new --text --hours 1 | tail -n 5` 里有这条测试消息（这条命令只读，不动空间里保存的游标）。
- [ ] 打开空间页面，等到「助手已就位」；点「刷新」触发同步：测试消息变成待办，已有的行不变；再同步一次不重复导入。同步带 `--settle 10`，最近 10 分钟的消息留到下一次，所以测试待办可能要等下一次同步才出现。同步是后端另派的 agent 做的，它能读到消息，就说明没人在旁边时它也登录得上这台机器。
- [ ] 状态栏显示「在听」和群数；「读取哪些群」能列出第 5 步选的群；改一次名单保存，几分钟后 `node src/main.mjs groups` 与页面一致。
- [ ] 删掉测试待办，下次同步不再把它导回来。
- [ ] 配对了手机时：点一条待办的「加入日历」，手机日历里出现事件、卡片变「已在日历」；再「移出」，事件消失，没有重复。
- [ ] 运行记录里有同步（和日历）的条目。

哪项没验到就如实说哪项。

## 9. 向用户报告

按这个格式（不要贴群消息原文）：

```
QQ 群待办已部署
- 监听器：<VPS 或 InstaBox 云沙盒> <HOST>，目录 <DIR>，QQ 已登录，在读 N 个群
- 登录方式（用 VPS 时）：同步用密钥还是别的方式登录；已改用密钥的，建议你把 VPS 密码改掉
- 空间：QQ群待办监听（<SLUG>），每 30 分钟自动同步，页面上也可以点「刷新」
- 验收：<逐项结果，没验到的说明原因>
- 需要你做的：别在其他电脑上登录这个 QQ 号（会把这台机器踢下线）；被踢或登录失效时，告诉我「重新扫码」
```

---

## 日常运维（同步时 Muse 自己处理）

每次同步先跑 `node src/main.mjs health`，按结果处理；同一个问题不要每 30 分钟提醒一次：

| health 的问题 | 做什么 |
| --- | --- |
| 程序没有在运行 | 机器重启过：`bash scripts/service.sh start`，30 秒后再跑 `health` |
| QQ 被踢下线 / 在等待登录 | 告诉用户需要重新扫码，按第 4 步重来（`service.sh restart` → `qr` → 显示 → 等登录） |
| 磁盘剩不到 2 GB | 在 `config/openmuse-qq.json` 里设 `"mediaKeepDays": 7`，然后 `bash scripts/service.sh restart` |
| 读取的群很久没有新消息 | 先确认群里确实没人说话，再提醒用户 |

每周一次：`node src/main.mjs review --days 7 --known -` 抽查可能漏掉的通知（[SPACE.md](SPACE.md#抽查可能漏掉的通知)）。

更新监听器到仓库最新版：

```bash
cd <DIR> && git pull && SKIP_QQ=1 bash scripts/install.sh && bash scripts/service.sh restart
```

## 禁止

- 用户确认第 1 节之前，不要开始安装或登录。
- 不要把群消息、图片、群文件、`data/` 目录发到部署机器和用户自己的 Muse 空间以外的地方。
- 不要把 VPS 密码写进空间源码、仓库、运行记录或给用户的报告。
- 导入待办只新增，不覆盖用户改过、打过勾、加了日历、删掉的记录（SPACE-UI.md 第 4 节「只新增，不覆盖」）。
- 不要改页面的界面习惯（SPACE-UI.md 第 1 节「页面行为（用户定）」）。
- 不要改 `scripts/`、`src/`、`native/` 里的代码来绕过某个失败；把失败原因告诉用户。

## 附：快照说明

- `space/backend/`、`space/frontend/` 是只读快照，真源是线上空间本身。改这里不会影响线上页面；空间有更新时，整份覆盖同步一次。
- `space/index.html` 是独立的单文件演示版页面，不是线上空间。想直接用浏览器打开看演示用它；要完整部署按第 6 节重建空间。
