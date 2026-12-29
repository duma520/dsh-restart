# @duma520/dsh-restart

在 DSH 里点一下，把 DSH 自己重启掉，并在重启后告诉你**新代码有没有真的加载**。

## 为什么需要它

改完 DSH 插件源码、`npx tsdown` 构建完成后，必须**整进程退出重启**才生效 —— 热重载会卡在停止阶段，页面刷新和重载插件都无效，因为宿主侧逻辑是编译进 JS 并在启动时加载一次。

但 agent 自己就跑在那个进程里。它执行 `Stop-Process` 的同时把自己也杀了，后面的 `Start-Process` 永远轮不到执行。本机踩过多次，表现是「DSH 一关就再没起来」，证据文件停在 `Stopping DSH`。

这个插件解决三件事：

1. **脱离进程树重启** —— 用 WMI `Win32_Process.Create` 把 worker 挂到 `WmiPrvSE` 名下，DSH 死它不死；
2. **证明新代码生效** —— 对比「新进程启动时间」与「构建产物 mtime」，输出 `OK: started after the build` 或 `WARNING: still old code`；
3. **不用记命令** —— 界面上点按钮，或让 AI 调 `restart_dsh` 工具。

## 安装

插件本体放在一个固定目录（下文用 `<插件目录>` 表示；本机示例 `%USERPROFILE%\dsh-plugins\dsh-restart`），需要两步入 profile：

```powershell
# 1. 建立软链（profile 的 node_modules 里）
New-Item -ItemType SymbolicLink `
  -Path "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@duma520\dsh-restart" `
  -Target "<插件目录>" -Force

# 2. 在 profile 的 cordis.patch.yml 顶层加一条
# - id: restart
#   name: "@duma520/dsh-restart"
#   config:
#     enabled: true
```

改完 profile 需要重启一次 DSH 才会加载（第一次装它只能靠外部脚本重启）。

**从 GitHub Release 安装**：在 [Releases](https://github.com/duma520/dsh-restart/releases) 下载资产 `dsh-restart-v0.4.4.zip`，解压得到 `dsh-restart-v0.4.4/` 目录，把它当作上面的 `<插件目录>` 即可。zip 内含 `package.json`、`cordis.patch.yml`、`lib/`、`scripts/`、`README.md`、`INSTALL.txt`、`LICENSE`、`软件升级迭代记录.md`、`避坑指南.md`；**不含** `scaffold/`（回归测试需 clone 仓库后运行）与 `version/`（历史归档），也没有运行期产物 `restart-report.txt`。

## 界面在哪

- **设置 → 重启 DSH**：完整配置与操作（`settings.section`，order 41）
- **插件列表 → dsh-restart**：紧凑版操作面板（`plugins.bundle.config`）

改任何设置都**立即写盘**（`~/.dsh/dsh-restart/config.json`），没有保存按钮。

## 配置项

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关，关掉后按钮与工具都拒绝发起重启 |
| `processName` | `DeepSeek Harness` | 任务管理器里显示的进程名 |
| `exePath` | 空 | 可执行文件绝对路径，留空则自动从运行中进程或 PATH 找 |
| `buildArtifact` | 空 | 构建产物路径。**填了才会核对「新进程是否晚于构建」**，这是重启唯一有意义的证据 |
| `logPath` | 空 | 日志文件，填了会统计重启后新增的异常事件条数 |
| `reportPath` | `~/.dsh/dsh-restart/last-restart.txt` | 证据文件 |
| `verifyCommand` | 空 | 拉起后自动执行的验证命令 |
| `requireConfirm` | `true` | 工具调用是否必须显式带 `confirm=true`；界面按钮不受影响 |
| `delaySeconds` | `10` | 投递后等几秒再停进程，让本次响应先回到浏览器 |
| `warmupSeconds` | `120` | 拉起后等几秒采集证据。DSH 冷启动实测约 6 分钟，太短会误判 |
| `resumeScheduleId` | 空 | 重启后要自动投递一次的定时任务 id。**留空则不接续**；填了就补上「重启落在两次定时触发之间」的空档 |
| `resumeAfterSeconds` | `20` | 新进程里等几秒再投递接续任务。太早会话持久化可能还没就绪 |
| `onBusy` | `wait` | 其它会话还在跑回合时：`wait` 等它们结束再重启，`restart` 立刻重启并在事后叫醒 |
| `waitTimeoutSeconds` | `300` | `onBusy=wait` 的最长等待。到点照样重启，并把这些会话记下来事后叫醒 |
| `resumeInterrupted` | `true` | 是否记录并叫醒被强行打断的会话 |
| `resumeInterruptedPrompt` | 空 | 叫醒时发的指令，留空用内置文案 |
| `resumeInterruptedAfterSeconds` | `30` | 新进程起来后等几秒再叫醒被打断的会话 |

## 有会话正在跑的时候怎么办

重启会把**所有**会话一起打断。如果某个会话正在跑回合（模型还在回、工具还在执行），
重启会让那一轮变成半截 —— 用户看到的是「任务已停止 / 本轮已中止」。

这里提供两个选项，在设置页「有会话正在干活时」一段里选：

| `onBusy` | 行为 | 适合 |
| --- | --- | --- |
| `wait`（默认） | 等其它会话跑完再重启，最多等 `waitTimeoutSeconds`（默认 300 秒） | 别的会话里有不能丢的工作 |
| `restart` | 立刻重启，被打断的会话在重启后自动叫醒 | 赶时间，或那些会话可以重来 |

### 怎么判断「正在跑」

只看一个信号：`agents.turnBoundaryOf(session).openTurnStartSeq` 是否为 null。

不用 CPU 占用、不用日志活动 —— 等模型返回时进程是静默的，用那些信号会把
「正在等」误判成「空闲」，然后安心地把它打断。

### 为什么不会等到自己

如果这次重启是从某个会话的回合里发起的（比如 AI 自己调工具），那个会话此刻必然是忙的。
不排除它，「等所有会话结束」就变成「等我自己结束」，而我自己正等着这次调用的返回 ——
**死锁**。

所以前端会带上 `callerSessionId`（它知道自己属于哪个会话），宿主在计算忙碌列表时
把它排除掉。这条逻辑有单独探针覆盖（开发期探针 `.probe-work/probe-exclude-caller.mjs`，属工作区临时目录，不随仓库发布），
断言「只排除自己时仍在等别人」「排除全部忙会话时立刻返回」。

### 超时后为什么照样重启

用户点了重启就是要重启。一个卡死的会话不该让重启无限期挂着。
到 `waitTimeoutSeconds` 仍未跑完就照样重启，并把这些会话记进「被打断清单」，
新进程起来后叫醒它们 —— 把「等待」降级成「打断 + 恢复」，而不是失败。

### 被打断的会话怎么叫醒

`schedule.run()` 只能投递**已存在**的任务，而给任意会话直接发消息没有公开接口。
所以走这条路径（三个都是公开契约）：

1. `schedule.create({ title, prompt, timing: { kind: "after", after_seconds }, target: { kind: "session", sessionId } })`
2. `schedule.run({ id })` —— 立刻投递一次
3. `schedule.edit({ id, action: "delete", expectedUpdatedAt: null })` —— 投完立刻删掉，不留垃圾

每个会话独立处理：一个失败不连累其余。在「恢复被打断的工作」这件事上，能救回一个是一个。

叫醒默认延迟 `resumeInterruptedAfterSeconds`（30 秒）：新进程刚起来时窗口会话可能还没
hydrate 完，太早投递会撞上「目标会话不存在」。

叫醒时说的话可以用 `resumeInterruptedPrompt` 改，留空是：

> 本会话刚才因为 DSH 重启被中断了。请接着上一次没做完的工作继续，不要重新开始。

### 相关配置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `onBusy` | `wait` | `wait` = 等会话结束再重启；`restart` = 立刻重启 |
| `waitTimeoutSeconds` | `300` | `wait` 的最长等待时间，到点照样重启 |
| `resumeInterrupted` | `true` | 是否记录并叫醒被打断的会话 |
| `resumeInterruptedPrompt` | 空 | 叫醒时发的指令，留空用内置文案 |
| `resumeInterruptedAfterSeconds` | `30` | 新进程起来后等几秒再叫醒 |

### 服务就绪等待（v0.3.1）

宿主启动早期 `schedule` 服务可能还没注册完，此时 `ctx.get('schedule')` 返回 undefined，与「宿主根本没有这个服务」看起来一模一样。实测重启后 25 秒取值仍为 undefined，接续会被误记成 `service_unavailable`。

现在改用 `ctx.inject(['schedule'], ...)` 等待服务就绪，最多等 120 秒；超时才判定为真的没有。三种情形都已验证：

| 情形 | 结果 |
| --- | --- |
| inject 回调在 2 秒后才给出服务 | 成功投递（`delivered`） |
| 宿主完全不提供 schedule 服务 | 超时后记 `service_unavailable` |
| `ctx.get` 能直接取到服务 | 成功投递（兼容路径） |

## 重启后自动接续任务

重启器只负责把进程拉起来，**它不会让 agent 接着干活**。本机踩过这个坑：靠一个每小时触发的定时任务兜底，某次重启发生在 17:56、下次触发 18:00，中间 4 分钟没有任何东西唤起会话，人看到的就是「重启以后没有继续任务」。

解法是让重启动作自己补上这个空档：

1. 发起重启时，在 `~/.dsh/dsh-restart/pending-resume.json` 写一个「待接续」标记；
2. worker 在 `delaySeconds` 后停掉 DSH、再拉起新进程；
3. 新进程加载本插件时读到标记，等 `resumeAfterSeconds` 秒后调 `schedule.run({ id })` **立刻投递一次**那个定时任务；
4. 投递完删掉标记，把结果写进 `~/.dsh/dsh-restart/last-resume.json`。

`schedule.run()` 的语义是「立即投递、不占用也不移动原定时间点」，所以整点那次该来还是会来。

### 为什么用磁盘标记，而不是「每次启动都投递」

那样用户手动双击打开 DSH 也会凭空多跑一轮任务。标记把「这是重启器干的」和「这是人自己开的」区分开。标记有 60 分钟有效期：一个两小时前的重启意图不该在今天的某次手动启动里突然生效。

### 三种结局分别怎么读

| 结果 | 含义 | 要不要处理 |
| --- | --- | --- |
| `delivered` | 已投递，会话会被唤起 | 不用 |
| `schedule_execution_pending` | 上一次执行还在队列/运行中，本次没重复投 | **不用**，这是正常排队 |
| `schedule_not_found` | 任务被删了 | 要，检查 `resumeScheduleId` |
| `target_archived` | 目标会话已归档 | 要，把任务指向活跃会话 |
| `service_unavailable` | 宿主没提供 schedule 服务 | 要，通常是 DSH 版本不匹配 |

把 `pending` 误当成失败，会让每次正常排队都变成一条假告警 —— 这是实现时特意分开的原因。

## HTTP API

前缀 `/@duma520/dsh-restart/api`：

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/info` | 配置 + 环境自检 + 上次证据 |
| POST | `/start` | 发起重启；body 传 `{"dryRun":true}` 只预演；传 `callerSessionId` 可避免「等会话结束」时等到自己 |
| POST | `/config` | 局部更新配置（逐键合并，立即落盘） |
| GET | `/report` | 只读证据文件 |
| GET | `/resume` | 上次重启后接续的结果（有没有投上、为什么没投上） |

## 工具

`restart_dsh` —— 参数 `dryRun` / `confirm` / `buildArtifact` / `verifyCommand` / `warmupSeconds` / `callerSessionId`。

`callerSessionId` 由调用方填自己所在的会话 id。它只影响一件事：`onBusy=wait` 时不要把自己算进「要等的会话」里（否则会等自己，死锁）。AI 调用时如果知道自己属于哪个会话就带上，不知道就留空 —— 留空的代价只是「可能多等一会儿」。`onBusy` 与 `waitTimeoutSeconds` 等策略参数直接从配置读，不作为工具参数暴露，避免一次调用偷偷改变全局行为。

**两道闸，都是踩出来的：**

1. `dryRun`：只返回将要执行的命令行，不真重启。预演与真实动作的输出**明确区分**（预演说「这是预演，没有真的重启」）。
2. `confirm`：真的重启时必须显式传 `true`，漏传直接拒绝（`requireConfirm` 默认 `true`）。

> 加 `confirm` 是因为写这个插件的时候我自己触发了：测试脚本调 `execute({})` 想看一眼行为，结果真的投递了重启，只能赶在 `delaySeconds` 的延迟窗口里把 worker 杀掉。AI 调工具时「省略参数」太容易，这种闸不能省。界面按钮不受影响 —— 人点了就是人的意思。

## 重启前后发通知（v0.4.0，需要另装 dsh-turn-notify）

如果装了 [dsh-turn-notify](https://github.com/duma520/dsh-turn-notify) 并在它的触发条件里打开 **🔄 DSH 重启前后**，那你会在重启前收到一条「即将重启」、新进程起来后再收到一条「已重启完成」。

本插件这边只做一件事：**在停进程之前写一个标记文件**，所以这一节很短。

### 为什么是文件，不是调用

本插件跑在 DSH 进程里，那个进程马上要被停掉；dsh-turn-notify 也跑在同一个进程里。进程一死，任何回调、任何 import 都不会再执行。**「重启前」这条消息必须在还有进程活着的时候发出去**，唯一能跨越这个死亡瞬间的东西就是磁盘上的文件。

分工：

| 谁 | 做什么 |
|---|---|
| worker（本插件启动的独立 PowerShell） | `Stop-Process` **之前**写 `~/.dsh/dsh-restart/restart-notice.json`，`phase: "imminent"` |
| dsh-turn-notify（还在 DSH 里） | 每秒读一次，读到 `imminent` 立刻发出去 |
| 新起来的 DSH 里的本插件 | 加载时把同一份文件改写成 `done` |
| 新起来的 DSH 里的 dsh-turn-notify | 启动时读到 `done`，补发「已重启完成」 |

标记文件长这样：

```json
{"version":1,"phase":"imminent","at":"2026-12-01T00:55:09.423Z","processName":"DeepSeek Harness"}
```

`processName` 是 worker **实际在停的那个进程名**（来自 `-ProcessName`），不是硬编码的。

### 那两个坑（改这个文件前必读）

**坑 1：PowerShell 5.1 的 `Set-Content -Encoding UTF8` 会写 BOM。**

`EF BB BF` 顶在文件开头，Node 的 `JSON.parse` 见到 `U+FEFF` 直接抛；dsh-turn-notify 那边 catch 一吞就变成「公告明明写了却永远收不到」。现在两边都处理了（worker 用 `[System.IO.File]::WriteAllText` + `UTF8Encoding($false)` 写，读取端也剥 BOM 以兼容旧文件），但**不要改回 `Set-Content`**。

**坑 2：写完公告不能立刻杀进程。**

写完公告下一句就是 `Stop-Process`，中间只隔一行 `Say` —— 实际间隔 **不到 50ms**，而对面是 **1 秒**轮询再加约 300ms 网络发送。结果是功能代码全对、测试全绿，真跑起来一次都收不到。

**v0.4.2 起改成等回执，不再睡固定秒数。** 最初写的是 `Start-Sleep -Seconds 4`，那个 4 是**猜的**：真实发送要经账号解析 + 网络往返 + 可能重试，机器慢或网差时 4 秒不够，进程就在发送途中被连根杀掉 —— 表现出来正是「**只收到重启后的消息，收不到重启前的**」（2026-12-02 实际发生）。

现在是：dsh-turn-notify 发完 `imminent` 后写一个回执文件 `~/.dsh/dsh-restart/restart-notice-ack.json`，worker 每 **200ms** 探一次，看到就立刻停进程；最多等 **20 秒**（防止没装 notifier 时把重启卡死）。

回执是**事实**，睡眠是**猜测**。哪怕发送要 8 秒，重启也会等满 8 秒才动手。

证据文件里现在长这样：

```
announced: C:\Users\you\.dsh\dsh-restart\restart-notice.json (imminent)
notice acknowledged by notifier after 1400ms
Stopping DeepSeek Harness (all processes)...
```

没等到回执时第 2 行会变成：

```
no notice ACK within 20000ms - stopping anyway (notifier may be off)
```

—— 重启**照常进行**，只是这次没公告。**公告失败绝不阻止重启**，这是故意的。

**没开开关就不等。** worker 会先读 `~/.dsh/dsh-turn-notify/config.json`：如果 `triggers.restartNotice` 不是 `true`，或者根本没装 notifier，它就不等（省 20 秒），并写一行：

```
notifier is not watching (restartNotice off or plugin absent) - not waiting
```

读不到配置一律当作「没人看」。反过来会变成「每次重启都白等 20 秒」。

### 测试用 `-SkipLaunch`

用替身 exe（比如 notepad）测这个脚本时，它会真的把那个程序启动起来 —— 我自己测的时候桌面上冒出过 3 个记事本。所以脚本提供：

```powershell
-SkipLaunch    # 走完公告、等回执、停进程，到「该启动了」就停，不真启动
```

证据文件会写 `SkipLaunch: would launch <exe> (not starting it)` 和 `done (dry run)`。**正常重启不要传它。**

### 「已重启完成」不受自动接续开关影响（v0.4.1）

`resume.enabled = false`（关掉自动接续）只是说「别替我补投定时任务」，**不代表我不想收到重启通知**。所以写 `done` 公告这一步被放在接续开关之外：关掉接续，公告照发。

这一点容易写错 —— 最初它被包在 `if (resumeCfg.enabled !== false) {` 里面，结果关掉接续的人永远收不到「已重启完成」，重启前那条「即将重启」成了没有下文的悬念。`scaffold/test_done_notice_gate.mjs` 用大括号配对算出那个 `if` 的行区间，断言 `phase: 'done'` 不落在里面；反向验证（把公告塞回去）会立刻变红。

### 怎么确认它真的工作了

看证据文件，三行按顺序出现就对了：

1. `announced: <路径> (imminent)`
2. `notice acknowledged by notifier after <N>ms`（或 `no notice ACK within 20000ms`）
3. `Stopping <进程名> (all processes)...`

第 2 行的 N 就是「发送花了多久」。N 接近 20000 说明网络很慢，值得查；没有回执说明 notifier 没启用或没装。

如果第 1 行是 `WARNING: could not write restart notice: ...`，说明目录不可写，但**重启照常进行**（公告失败绝不阻止重启）—— 这是故意的。

## 证据文件长什么样

```
DSH restart worker
==================
started : 2026-11-30 16:02:11
target  : DeepSeek Harness
build   : 2026-11-30 15:58:03
before  : 1 process(es)
exe     : D:\App\App.exe
waiting 10s before stopping...
stopped. 0 process(es) left
launched
after   : 1 process(es), newest 2026-11-30 16:09:44
OK: the newest process started after the build - new code is loaded
new log lines: 3
done at 2026-11-30 16:12:02
```

三条判读规则：

- 只有 `Stopping DSH` 没有下文 → worker 死了，说明它不是脱离进程树的（用 `Start-Process` 就是这样）
- `after : 0 process(es)` → 没起来，看 `exe` 行路径对不对
- `OK` / `WARNING` 那行是**唯一**能证明新代码真的加载了的证据

## 安装：三处都要改，漏一处插件就是静默不加载

这是开发本插件时真正踩到的坑，写下来省得下次再犯。第一次装的时候我只建了符号链接 + 改了 patch，结果重启后插件毫无反应，接口一直 404。

**判据**：`curl http://127.0.0.1:<端口>/@duma520/dsh-restart/api/info`

- 返回 `404` → 插件没被加载（路由根本没注册）
- 返回 `401` → 插件已加载，只是要鉴权（这才是正常的）

拿已知正常的 `@duma520/dsh-turn-notify` 做对照，它一直返回 401 —— 差别就在这里暴露出来。

所以装一个本地 link 插件必须改三处，缺一不可：

| # | 文件 | 改什么 |
|---|---|---|
| 1 | `~/.dsh/profiles/desktop/package.json` | `dependencies` 加 `"@duma520/dsh-restart": "link:<插件目录>"` |
| 2 | 同文件 | `dsh.profile.bundles` 数组里加 `"@duma520/dsh-restart"` |
| 3 | `~/.dsh/profiles/desktop/cordis.patch.yml` | 加 `- insert:` / `- id: restart` 条目 |

另外两件事：

- `node_modules/@duma520/dsh-restart` 需要是指向源码目录的符号链接（`dependencies` 里写 `link:` 时 pnpm 会自己建，手工装就自己 `ln -sfn`）。
- `pnpm-lock.yaml` **不是必要**的 —— `@duma520/dsh-run2skill` 就不在 lockfile 里，照样正常加载。别在这里浪费时间。

改完用真实解析器验一遍 patch（脚本写成文件，别用 `node -e` 拼引号）：

```js
import { readFileSync } from 'node:fs'
import YAML from 'yaml'

const doc = YAML.parseDocument(readFileSync('cordis.patch.yml', 'utf8'), {
  customTags: [{ tag: '!!js', resolve: value => value }],
})
if (doc.errors.length > 0) throw new Error(String(doc.errors[0]))
console.log(doc.toJS().length)
```

## 两个必须记住的 Windows 命令行坑

这两个都造成过「投递成功、worker 却从未启动、证据文件永远不出现」，而且 WMI 会把 powershell 的 stderr 丢掉，所以现场看起来只是「什么都没发生」。

### 1. `-File` 后面的路径不能加单引号

Windows 原生命令行解析器只认双引号。写成 `-File 'C:\...\restart-detached.ps1'` 时，单引号会原样留在参数里，PowerShell 把它当成文件名：

```
Processing -File ''C:\...\restart-detached.ps1'' failed:
The given path's format is not supported.
```

正确写法是 `-File "C:\...\restart-detached.ps1"`。代码里由 `fileArg()` 统一处理。

### 2. 数字参数同样不能加单引号

`-DelaySeconds '10'` 会让 PowerShell 的类型转换失败：

```
Cannot process argument transformation on parameter 'DelaySeconds'.
Cannot convert value "'10'" to type "System.Int32".
```

数字必须裸写（`-DelaySeconds 10`）。所以 `psQuote()` 只能用于**在 PowerShell 脚本内部拼字符串**，绝不能用于 `-File` 的参数。

### 怎么快速自检

用不存在的进程名跑一次，它会在 `before: not running` 后立刻报 `ERROR: cannot determine the executable` —— 只要能写出这几行，就说明参数绑定、worker 启动、证据落盘整条链路都是通的，而且不会真的重启任何东西：

```
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/restart-detached.ps1 ^
  -ProcessName 'NoSuchProcessXYZ' -DelaySeconds 1 -WarmupSeconds 1 ^
  -ReportPath 'C:\temp\probe.txt' -WorkDir 'C:\temp'
```

## 已知限制

- **只支持 Windows**。WMI 与 `Stop-Process` 都是 Windows 的。
- 重启期间这个页面会断开，这是正常的 —— 服务端整个进程没了。
- 首次安装本插件本身仍需要一次外部重启（鸡生蛋）。
- `warmupSeconds` 主要影响证据采集的准确性，不影响重启本身成不成。

## 与 Skill 版的关系

同名能力也有一个 Skill 版：`~/.dsh/skills/dsh-detached-restart/`（同样的 `scripts/restart-detached.ps1` 与 `supervised-restart.ps1`）。

- **Skill 版**：给 agent 用，跨项目复用，不需要装插件，靠读 SKILL.md 知道怎么做；
- **插件版**（本仓库）：给人用，装一次就有按钮，也能被 AI 以工具形式调用。

两者共用同一份脚本，行为一致。修脚本时两边都要同步 —— 本仓库的 `scripts/` 是从 Skill 拷过来的，改动要回写。

## 版本与发布

| 版本 | 日期 | 简介 |
|---|---|---|
| v0.4.4 | 2026-12-29 | 首次 GitHub 正式发布：一键重启 DSH 并在重启后核对新代码是否加载、无人值守重启后自动接续原任务。代码与 v0.4.4 一致，本版仅整理发布材料（INSTALL / 避坑指南 / LICENSE 全文）。 |

## 许可

AGPL-3.0（全文见仓库根目录 `LICENSE`）
