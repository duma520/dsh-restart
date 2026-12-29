/**
 * dsh-restart — Host 半身。
 *
 * 定位：**在 DSH 里点一下，把 DSH 自己重启掉，并在重启后告诉你新代码有没有真的加载。**
 *
 * 为什么必须有这个插件，而不是让人去开一个 PowerShell：
 *  改完插件源码、`npx tsdown` 构建完，必须整进程退出重启才生效。而 agent 自己就跑在
 *  那个进程里 —— 它执行 `Stop-Process` 的同时把自己也杀了，后面的 `Start-Process`
 *  永远轮不到执行。这个坑在本机踩过多次，表现为「DSH 关了就没再起来」。
 *  解决办法只有一个：让负责重启的进程**不是 DSH 的后代**。这里用 WMI
 *  （Win32_Process.Create）把 worker 挂到 WmiPrvSE 名下，DSH 死它不死。
 *
 * 三层职责：
 *  1. /api 路由：给中文界面点按钮用（start / report / info）；
 *  2. 工具：让 AI 也能自己触发一次重启（改完代码不用求人点鼠标）；
 *  3. 不进任何事件流：重启是显式动作，不该被任何回合事件自动触发。
 *
 * 所有设置实时落盘（~/.dsh/dsh-restart/config.json），不依赖「保存」按钮。
 *
 * @module index.js
 */

import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import Schema from '@deepseek-ai/schemastery'

import {
  readResumeOutcome,
  resumeAfterRestart,
  writeResumeMarker,
} from './resume.js'
import { NOTICE_PATH, readPendingRestart, writeNotice } from './announce.js'
import { inspectBusySessions, waitForIdle } from './session-watch.js'
import {
  clearInterruptedSessions,
  readInterruptedSessions,
  resumeInterruptedSessions,
  writeInterruptedSessions,
} from './resume-sessions.js'

/** 本文件所在目录，用来定位随包分发的 scripts/。 */
const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = resolve(HERE, '..')
const LAUNCHER = join(PKG_ROOT, 'scripts', 'restart-detached.ps1')

/** 外部调用的 API 前缀（与包名一致，便于记忆）。 */
const API_PREFIX = '/@duma520/dsh-restart/api'

export const name = '@duma520/dsh-restart'

/**
 * 需要的宿主能力。
 *
 * webServer：注册 /api 路由给前端；
 * tools：注册工具给 AI。
 * 刻意**不 inject** 'sessions'：重启与任何会话状态无关，少一个依赖少一处失效面。
 */
export const inject = ['webServer', 'tools']

/** 配置文件路径。放在 ~/.dsh/dsh-restart/ 下，与其它插件并列，不污染 profile。 */
function configPath() {
  return join(homedir(), '.dsh', 'dsh-restart', 'config.json')
}

/** 默认值。全部与项目无关，换项目只需在界面上改路径。 */
function defaults() {
  return {
    enabled: true,
    processName: 'DeepSeek Harness',
    exePath: '',
    buildArtifact: '',
    logPath: '',
    reportPath: join(homedir(), '.dsh', 'dsh-restart', 'last-restart.txt'),
    verifyCommand: '',
    delaySeconds: 10,
    warmupSeconds: 120,
    requireConfirm: true,
    resumeScheduleId: '',
    resumeAfterSeconds: 20,
    // 有会话正在跑回合时怎么办。'wait' = 等它们跑完再重启；'restart' = 立刻重启。
    onBusy: 'wait',
    // 等待上限。到点后按 'restart' 处理：用户既然点了重启，无限期拖住比打断更糟。
    waitTimeoutSeconds: 300,
    // 选了立刻重启时，把被打断的会话记下来，新进程起来后逐个叫醒。
    resumeInterrupted: true,
    resumeInterruptedPrompt: '',
    resumeInterruptedAfterSeconds: 30,
  }
}

/**
 * 读配置：磁盘上的值优先，缺的键用默认值补。
 *
 * 为什么逐键合并而不是整体替换：配置文件是手改风险点，用户可能只写了两个字段，
 * 整体替换会让其余字段变成 undefined，后面拼命令行时静默少参数。
 */
function readConfig() {
  const base = defaults()
  let raw
  try {
    raw = JSON.parse(readFileSync(configPath(), 'utf8'))
  } catch {
    return base
  }
  if (raw === null || typeof raw !== 'object') return base
  const merged = { ...base }
  for (const key of Object.keys(base)) {
    if (Object.prototype.hasOwnProperty.call(raw, key) && raw[key] !== null && raw[key] !== undefined) {
      merged[key] = raw[key]
    }
  }
  return merged
}

/** 写配置：立即落盘（规则要求所有设置实时保存，不依赖保存按钮）。 */
function writeConfig(next) {
  const path = configPath()
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(next, null, 2), 'utf8')
  return next
}

/** 读请求体并解析 JSON；空体返回 {}，非法 JSON 返回 null。 */
async function readJsonBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  const raw = Buffer.concat(chunks).toString('utf8')
  if (raw.trim() === '') return {}
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

/** 统一 JSON 响应（charset 必须写，否则中文会按 latin1 显示成乱码）。 */
function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(payload))
}

/**
 * 拼 PowerShell 参数值：单引号包裹并把内部单引号翻倍。
 *
 * 为什么不用双引号：路径里可能出现 `$`，双引号下会被 PowerShell 当变量展开，
 * 拼出来的命令行就变了。单引号是唯一不做插值的写法。
 */
function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

/**
 * 拼 -File 模式的参数值。
 *
 * 和上面 psQuote 的区别是致命的，别再混用：
 * -File 由 Windows 原生命令行解析器切分，它只认双引号。单引号会被当成参数内容的
 * 一部分原样传进 PowerShell，于是：
 *   · 路径变成 'C:\...ps1'      → "The given path's format is not supported"
 *   · 数字变成 "'10'"            → Cannot convert value "'10'" to type "System.Int32"
 * 两种失败都发生在 worker 真正开始工作之前，而 WMI 把 stderr 丢掉，症状统一表现为
 * 「投递成功、worker 从未启动、证据文件永远不出现」。本机踩了两次。
 *
 * 数字必须裸写（不能带任何引号），字符串必须用双引号并转义内部双引号。
 */
function fileArg(flag, value) {
  if (typeof value === 'number') return String(value)
  const text = String(value)
  // -File 模式没有可用的转义语法，值里带双引号时只能退化成单引号（PowerShell 会
  // 把 '...' 当字符串字面量），并在调用方可见地失败，而不是悄悄传错。
  if (text.includes('"')) return `'${text.replace(/'/g, "''")}'`
  return `"${text}"`
}

/**
 * 用 WMI 起一个脱离本进程树的 worker。
 *
 * 这是整套机制的核心：`Win32_Process.Create` 创建的进程父进程是 WmiPrvSE，
 * 因此 DSH 被 `Stop-Process` 杀掉时，worker 不会被一起带走。
 * 用 `Start-Process` 则在进程树上仍是 DSH 的后代，会被一起杀 —— 本机踩过。
 */
function buildCommandLine(cfg) {
  // 参数名必须与 scripts/restart-detached.ps1 的 param 块逐字一致：
  // PowerShell 的 -File 传参是按名字绑定的，拼错一个字母不会报错，而是被当成
  // 位置参数静默吞掉，最后表现为「重启了但用的是默认值」。
  const pairs = [
    ['-ProcessName', cfg.processName],
    ['-DelaySeconds', cfg.delaySeconds],
    ['-WarmupSeconds', cfg.warmupSeconds],
    ['-ReportPath', cfg.reportPath],
    ['-WorkDir', PKG_ROOT],
  ]
  if (cfg.exePath) pairs.push(['-Exe', cfg.exePath])
  if (cfg.buildArtifact) pairs.push(['-BuildArtifact', cfg.buildArtifact])
  if (cfg.logPath) pairs.push(['-LogPath', cfg.logPath])
  if (cfg.verifyCommand) pairs.push(['-VerifyCommand', cfg.verifyCommand])
  // 让 worker 在 Stop-Process 之前写公告：那时本进程还在、马上就要不在了，
  // 所以「即将重启」只能由 worker 写、由 notifier 插件读。
  pairs.push(['-NoticePath', NOTICE_PATH])

  const psArgs = pairs.map(([flag, value]) => `${flag} ${fileArg(flag, value)}`)
  // -File 后面的路径只能加双引号，绝不能加单引号：Windows 原生进程按「引号 = 双引号」
  // 切分命令行，单引号会原样留在参数里，PowerShell 于是把 'C:\...ps1' 当成文件名并报
  // "The given path's format is not supported"。而 WMI 丢弃这段 stderr，最终表现为
  // 「投递成功、worker 却从未启动、证据文件永远不出现」。本机踩过。
  const launcherArg = `"${LAUNCHER}"`
  const inner = `& ${launcherArg} ${psArgs.join(' ')}`
  const commandLine = `powershell.exe -NoProfile -ExecutionPolicy Bypass -File ${launcherArg} ${psArgs.join(' ')}`
  return { commandLine, preview: inner }
}

/**
 * 把上面拼好的命令行真正投递出去，返回 worker 的 pid。
 */
function launchDetached(cfg) {
  const { commandLine, preview } = buildCommandLine(cfg)

  // 用 Win32_Process.Create 起 worker；外层这个 powershell 只是「投递员」，发起后立即退出。
  const script = [
    '$ErrorActionPreference = \'Stop\'',
    `$p = @{ CommandLine = ${psQuote(commandLine)}; CurrentDirectory = ${psQuote(PKG_ROOT)} }`,
    'try {',
    '  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments $p',
    '  if ($r.ReturnValue -ne 0) { Write-Output ("ERR win32 return " + $r.ReturnValue); exit 2 }',
    '  Write-Output ("OK " + $r.ProcessId)',
    '} catch { Write-Output ("ERR " + $_.Exception.Message); exit 1 }',
  ].join('; ')

  return new Promise((resolvePromise) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { timeout: 30_000, windowsHide: true },
      (error, stdout, stderr) => {
        const out = String(stdout ?? '').trim()
        const err = String(stderr ?? '').trim()
        if (error) {
          resolvePromise({ ok: false, error: err || error.message, commandLine: preview })
          return
        }
        const match = /^OK\s+(\d+)/.exec(out)
        if (match === null) {
          resolvePromise({ ok: false, error: out || 'worker 未返回进程号', commandLine: preview })
          return
        }
        resolvePromise({ ok: true, workerPid: Number(match[1]), commandLine: preview })
      },
    )
  })
}

/** 读上一次的重启证据文件；不存在返回 null。 */
function readReport(path) {
  if (!existsSync(path)) return null
  try {
    const info = statSync(path)
    return { path, bytes: info.size, updatedAt: info.mtime.toISOString(), text: readFileSync(path, 'utf8') }
  } catch (error) {
    return { path, error: String(error?.message ?? error) }
  }
}

/** 组装状态：配置 + 环境自检，让界面一眼能看出「点了会不会有用」。 */
function describeState() {
  const cfg = readConfig()
  const checks = {
    launcherExists: existsSync(LAUNCHER),
    configPath: configPath(),
    configExists: existsSync(configPath()),
  }
  if (cfg.buildArtifact) checks.buildArtifactExists = existsSync(cfg.buildArtifact)
  if (cfg.logPath) checks.logPathExists = existsSync(cfg.logPath)
  if (cfg.exePath) checks.exePathExists = existsSync(cfg.exePath)
  return { config: cfg, checks, report: readReport(cfg.reportPath), lastResume: readResumeOutcome() }
}

/**
 * 执行一次重启。所有入口（HTTP / 工具）都走这里，保证行为只有一份。
 *
 * dryRun 不是摆设：这是唯一会杀掉自己的操作，点之前必须能看清它到底要执行什么。
 */
async function restart(overrides, ctx) {
  const cfg = { ...readConfig(), ...(overrides ?? {}) }
  if (cfg.enabled === false) return { ok: false, error: '插件已停用（enabled=false），没有发起重启' }
  if (!existsSync(LAUNCHER)) {
    return { ok: false, error: `找不到启动器脚本：${LAUNCHER}` }
  }

  // 谁在忙。排除发起方自己：HTTP 请求来自某个会话正在跑的回合时，
  // 「等所有会话跑完」就是等自己跑完 —— 这个回合要等重启结果才会结束，
  // 于是永久互相等待。把自己排除掉，等待才有终点。
  const callerSessionId = typeof overrides?.callerSessionId === 'string' ? overrides.callerSessionId : undefined
  const busyNow = inspectBusySessions(ctx)
  const others = busyNow.busy.filter((item) => item.sessionId !== callerSessionId)
  const busySummary = {
    available: busyNow.available,
    idle: busyNow.idle,
    others: others.map((item) => ({ sessionId: item.sessionId, turn: item.turn })),
    ...(busyNow.reason === undefined ? {} : { reason: busyNow.reason }),
  }

  if (cfg.dryRun === true) {
    const resumeId = typeof cfg.resumeScheduleId === 'string' ? cfg.resumeScheduleId.trim() : ''
    const busyLine = busyNow.available === false
      ? `查不到会话状态（${busyNow.reason}），无法判断现在是否有人在跑。`
      : others.length === 0
        ? '当前没有其它会话在跑回合。'
        : `当前有 ${others.length} 个其它会话在跑回合，按 onBusy=${cfg.onBusy} 处理${cfg.onBusy === 'wait' ? `（最多等 ${cfg.waitTimeoutSeconds} 秒，超时后照样重启）` : '（会打断它们，重启后再叫醒）'}。`
    return {
      ok: true,
      dryRun: true,
      commandLine: buildCommandLine(cfg).preview,
      reportPath: cfg.reportPath,
      // 预演是「点之前看清会发生什么」的唯一机会，接续也算一部分：用户必须能
      // 在不等一次真重启的前提下知道「这次重启会不会顺手投递一个任务」。
      resumeScheduleId: resumeId === '' ? null : resumeId,
      resumeAfterSeconds: Number(cfg.resumeAfterSeconds),
      busy: busySummary,
      busyLine,
    }
  }

  // requireConfirm 是给「工具被 AI 误调」这道口子上的闸。
  // 写这个插件的过程中我自己就触发过一次：测试脚本调 execute({}) 想看一眼行为，
  // 结果真的投递了重启，只能赶在 10 秒延迟里把 worker 杀掉。界面上有按钮不需要
  // 闸（人点了就是人的意思），但工具必须有 —— AI 调工具时「省略参数」太容易了。
  if (cfg.requireConfirm === true && cfg.confirm !== true) {
    return {
      ok: false,
      error: '这次调用没有带 confirm=true，因此没有发起重启。先用 dryRun=true 看一眼要执行的命令，确认后带上 confirm=true 再调。',
      commandLine: buildCommandLine(cfg).preview,
      busy: busySummary,
    }
  }

  // 等会话跑完。只在「服务可用 + 确实有别人在忙 + 用户选了 wait」时才等；
  // 查不到状态时不等 —— 不能因为读不到就把重启无限期挂住，但要在结果里说清。
  let waitedMs = 0
  let waitTimedOut = false
  let interruptedNow = []
  if (cfg.onBusy === 'wait' && busyNow.available && others.length > 0) {
    const waited = await waitForIdle(
      ctx,
      {
        timeoutMs: Math.max(0, Number(cfg.waitTimeoutSeconds) || 0) * 1000,
        pollMs: 2000,
        excludeSessionIds: callerSessionId === undefined ? [] : [callerSessionId],
        onTick: (report, elapsed) => {
          // 只在真的等的时候报进度，避免刷屏。
          if (elapsed > 0 && elapsed % 30000 < 2000) {
            process.stderr.write(`[dsh-restart] 等待 ${report.busy.length} 个会话跑完，已等 ${Math.round(elapsed / 1000)} 秒\n`)
          }
        },
      },
    )
    waitedMs = waited.waitedMs
    waitTimedOut = waited.timedOut
    if (waitTimedOut) {
      // 超时还没跑完：用户点了重启就是要重启，无限期拖住更糟。转成「打断 + 恢复」。
      interruptedNow = waited.report.busy
        .filter((item) => item.sessionId !== callerSessionId)
        .map((item) => item.sessionId)
    }
  } else if (cfg.onBusy !== 'wait' && others.length > 0) {
    interruptedNow = others.map((item) => item.sessionId)
  }

  const result = await launchDetached(cfg)
  if (!result.ok) return { ok: false, error: result.error }

  // 标记必须在 worker 投递成功之后写、且必须在 delaySeconds 到期之前写完 ——
  // 这里两者之间通常只有几十毫秒，安全。写标记失败不阻断重启（重启本身才是主线），
  // 但要在返回值里说清楚，否则用户会以为「接续没生效」是别的原因。
  let resumeArmed = false
  let resumeError
  if (typeof cfg.resumeScheduleId === 'string' && cfg.resumeScheduleId.trim() !== '') {
    try {
      writeResumeMarker({
        scheduleId: cfg.resumeScheduleId.trim(),
        delaySeconds: cfg.delaySeconds,
        processName: cfg.processName,
      })
      resumeArmed = true
    } catch (error) {
      resumeError = String(error?.message ?? error)
    }
  }

  // 被打断的会话清单：新进程起来后据此逐个叫醒。
  let interruptedArmed = false
  let interruptedError
  if (cfg.resumeInterrupted !== false && interruptedNow.length > 0) {
    try {
      writeInterruptedSessions({
        sessionIds: interruptedNow,
        prompt: typeof cfg.resumeInterruptedPrompt === 'string' ? cfg.resumeInterruptedPrompt : '',
      })
      interruptedArmed = true
    } catch (error) {
      interruptedError = String(error?.message ?? error)
    }
  }

  return {
    ok: true,
    workerPid: result.workerPid,
    reportPath: cfg.reportPath,
    resumeArmed,
    ...(resumeError === undefined ? {} : { resumeError }),
    busy: busySummary,
    waitedMs,
    waitTimedOut,
    interrupted: interruptedNow,
    interruptedArmed,
    ...(interruptedError === undefined ? {} : { interruptedError }),
    note: '已经交给脱离进程树的 worker。DSH 会在大约几十秒内退出并被重新拉起，重启期间这个页面会断开，属于正常现象。',
  }
}

export const Config = Schema.object({
  enabled: Schema.boolean().default(true).description('总开关。关掉后按钮与工具都会拒绝发起重启。'),
  processName: Schema.string().default('DeepSeek Harness').description('要重启的进程名（任务管理器里显示的那个名字）。'),
  exePath: Schema.string().default('').description('可执行文件绝对路径。留空则自动从运行中的进程或 PATH 里找。'),
  buildArtifact: Schema.string().default('').description('构建产物路径（如某个 lib/index.js）。填了才会核对「新进程是否晚于构建」，这是重启唯一有意义的证据。'),
  logPath: Schema.string().default('').description('要统计的日志文件。填了会汇报重启后新增了多少条异常事件。'),
  reportPath: Schema.string().description('证据文件写到哪。默认 ~/.dsh/dsh-restart/last-restart.txt。'),
  verifyCommand: Schema.string().default('').description('重启后自动执行的验证命令（如 node probes/xxx.mjs）。留空则跳过。'),
  requireConfirm: Schema.boolean().default(true).description('工具调用是否必须显式带 confirm=true。默认开启，防止 AI 省略参数时直接重启。界面按钮不受影响。'),
  delaySeconds: Schema.number().default(10).description('投递后等几秒再停进程，留出时间让本次 HTTP 响应先回到浏览器。'),
  warmupSeconds: Schema.number().default(120).description('拉起后等几秒再采集证据。DSH 冷启动实测要 6 分钟左右，太短会误判成「没起来」。'),
  resumeScheduleId: Schema.string().default('').description('重启后要自动投递的定时任务 id。留空则不接续。填了就解决「重启落在两次定时触发之间、没人接着干活」的空档。'),
  resumeAfterSeconds: Schema.number().default(20).description('新进程里等几秒再投递接续任务。太早会话持久化可能还没就绪。'),
  onBusy: Schema.union(['wait', 'restart']).default('wait').description('还有其它会话正在跑回合时怎么办。wait = 等它们跑完再重启（最多等 waitTimeoutSeconds）；restart = 立刻重启，被打断的会话在重启后自动叫醒。'),
  waitTimeoutSeconds: Schema.number().default(300).description('onBusy=wait 时的最长等待秒数。到点仍未跑完就照样重启，并把这些会话记下来重启后叫醒 —— 用户点了重启，无限期拖住比打断更糟。'),
  resumeInterrupted: Schema.boolean().default(true).description('重启时把被强行打断的会话记下来，新进程起来后逐个叫醒让它们接着干。onBusy=restart 时尤其需要。'),
  resumeInterruptedPrompt: Schema.string().default('').description('叫醒被打断会话时发的那句话。留空用内置文案「本会话刚才因为 DSH 重启被中断了，请接着上一次没做完的工作继续，不要重新开始。」'),
  resumeInterruptedAfterSeconds: Schema.number().default(30).description('新进程起来后等几秒再叫醒被打断的会话。刚启动时窗口会话可能还没就绪。'),
})

export function apply(ctx, config) {
  // 配置第一次进来时落一次盘，让用户能在磁盘上看到文件、知道改哪里。
  if (!existsSync(configPath())) {
    const seed = defaults()
    if (config && typeof config === 'object') {
      for (const key of Object.keys(seed)) {
        const value = config[key]
        if (value !== undefined && value !== null && value !== '') seed[key] = value
      }
    }
    writeConfig(seed)
  }

  // 重启后接续：只在「上一次是重启器把它停掉的」时候投递。
  // 判断依据是 worker 之前留下的标记文件，因此用户手动双击打开 DSH 不会多跑一轮。
  // 这里 fire-and-forget：接续失败不该拖住插件加载，也不该让路由注册晚一步。
  const resumeCfg = readConfig()

  // 「已重启完成」公告与「自动接续」是两件独立的事，所以它写在接续开关之外：
  // 用户把自动接续关掉（resumeCfg.enabled = false）时，他仍然应该收到
  // 「已经重启好了」这一条 —— 否则 dsh-turn-notify 那边永远等不到 done，
  // 重启前发过的「即将重启」就成了一个没有下文的悬念。
  //
  // 顺序也有讲究：turn-notify 只在启动时补发 done 那条，写晚了它会读不到
  // （它的 apply 可能排在本插件之前）。写公告失败绝不影响接续。
  //
  // 【只在真重启时写 done】这里过去是无条件写的，于是用户**手动双击**打开 DSH 也会
  // 收到一条「DSH 已重启完成」—— 一个根本没发生过的重启。判据只能问文件：worker 在
  // 停进程之前把 phase='imminent' 写进去，所以「启动时读到新鲜的 imminent」就等于
  // 「上一个进程是被这个 worker 停掉的」。没有 imminent 就是普通启动，什么都不发。
  const pending = readPendingRestart()
  if (pending.restart) {
    const announced = writeNotice({
      phase: 'done',
      processName: resumeCfg.processName,
      scheduleId: resumeCfg.resumeScheduleId,
    })
    if (announced.ok !== true) {
      process.stderr.write(`[dsh-restart] 公告未写成：${announced.error}\n`)
    }
  }

  if (resumeCfg.enabled !== false) {
    void resumeAfterRestart(ctx, {
      delaySeconds: Number(resumeCfg.resumeAfterSeconds),
      onLog: (line) => {
        // 直接写 stderr 而不是 console.log：这条日志出现在宿主启动早期，
        // 那时日志插件可能还没就绪，用 stderr 至少能被启动脚本捕获到。
        process.stderr.write(`[dsh-restart] 接续：${line}\n`)
      },
    }).catch((error) => {
      process.stderr.write(`[dsh-restart] 接续异常：${String(error?.message ?? error)}\n`)
    })

    // 叫醒上次重启被打断的会话。与上面那条接续是两件事：
    // 接续是「把定时任务补投一次」，这里是「把被截断的会话接着往下推」。
    const interrupted = readInterruptedSessions()
    if (interrupted !== null && interrupted.sessionIds.length > 0) {
      // 必须等一会儿再叫醒：新进程刚起来时窗口会话可能还没 hydrate 完，
      // 立刻 create+run 会撞上「目标会话还不存在」。这里等的秒数与
      // resumeInterruptedAfterSeconds 一致，默认 30 秒。
      const wakeDelayMs = Math.max(0, Number(resumeCfg.resumeInterruptedAfterSeconds) || 0) * 1000
      setTimeout(() => {
        void resumeInterruptedSessions(ctx, {
          sessionIds: interrupted.sessionIds,
          prompt: resumeCfg.resumeInterruptedPrompt,
          delaySeconds: Number(resumeCfg.resumeInterruptedAfterSeconds),
        }).then((outcome) => {
          process.stderr.write(`[dsh-restart] 恢复会话：成功 ${outcome.resumed.length} 个`
            + `${outcome.failed.length === 0 ? '' : `，失败 ${outcome.failed.length} 个（${outcome.failed.map((f) => `${f.sessionId.slice(0, 8)}: ${f.reason}`).join('；')}）`}\n`)
          // 清单只用一次：投递失败也不重试 —— 反复往一个坏掉的会话里塞任务更糟。
          clearInterruptedSessions()
        }).catch((error) => {
          process.stderr.write(`[dsh-restart] 恢复会话异常：${String(error?.message ?? error)}\n`)
          clearInterruptedSessions()
        })
      }, wakeDelayMs).unref?.()
    }
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: API_PREFIX,
    handler: async (req, res) => {
      const url = String(req.url ?? '')
      const sub = url.startsWith(API_PREFIX) ? url.slice(API_PREFIX.length) : url
      const route = sub.split('?')[0].replace(/\/+$/, '') || '/'
      const method = String(req.method ?? 'GET').toUpperCase()
      try {
        if (route === '/info' && method === 'GET') {
          return sendJson(res, 200, { ok: true, ...describeState() })
        }
        if (route === '/start' && method === 'POST') {
          const body = await readJsonBody(req)
          if (body === null) return sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' })
          // 界面上点按钮本身就是人的显式动作，因此这里补上 confirm；
          // requireConfirm 那道闸只用来拦「AI 调工具时省略参数」。
          // callerSessionId 由前端带上（它知道自己属于哪个会话），用来避免
          // 「等所有会话结束」时把等待变成等自己。
          const result = await restart({ ...body, confirm: true }, ctx)
          return sendJson(res, result.ok ? 200 : 409, result)
        }
        if (route === '/resume' && method === 'GET') {
          return sendJson(res, 200, { ok: true, lastResume: readResumeOutcome() })
        }
        if (route === '/report' && method === 'GET') {
          const cfg = readConfig()
          return sendJson(res, 200, { ok: true, report: readReport(cfg.reportPath) })
        }
        if (route === '/config' && method === 'POST') {
          const body = await readJsonBody(req)
          if (body === null) return sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' })
          const next = { ...readConfig() }
          for (const key of Object.keys(defaults())) {
            if (Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined && body[key] !== null) {
              next[key] = body[key]
            }
          }
          return sendJson(res, 200, { ok: true, config: writeConfig(next) })
        }
        return sendJson(res, 404, { ok: false, error: `未知接口 ${route}` })
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
      }
    },
  }), 'dsh-restart: API 路由')

  ctx.effect(() => ctx.tools.register({
    name: 'restart_dsh',
    description: '重启 DSH（DeepSeek Harness）本身，并在重启后核对新代码是否已加载。改完插件源码、构建完成后用它让改动生效。先用 dryRun 看一眼要执行的命令，确认无误再去掉。',
    parameters: {
      type: 'object',
      properties: {
        dryRun: { type: 'boolean', description: '只返回将要执行的命令行，不真的重启。第一次用建议先开这个。' },
        confirm: { type: 'boolean', description: '真的重启时必须显式传 true。漏传会被拒绝，这是防止误触的闸。' },
        buildArtifact: { type: 'string', description: '构建产物路径，用于核对新进程是否晚于构建。' },
        verifyCommand: { type: 'string', description: '重启后自动执行的验证命令。' },
        warmupSeconds: { type: 'number', description: '拉起后等几秒再采集证据。' },
        callerSessionId: { type: 'string', description: '你自己所在的会话 id（知道就填）。只影响 onBusy=wait 时是否把自己算进「要等的会话」里 —— 不填的代价只是可能多等一会儿。' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      const result = await restart(args ?? {}, ctx)
      if (!result.ok) return `重启没有发起：${result.error}`
      // 预演必须与真实动作区分开：说过「已投递」就必须真的投递了，否则下一次
      // 有人照着这句话以为已经重启，实际什么都没发生。
      if (result.dryRun === true) {
        const resumeLine = result.resumeScheduleId === null
          ? '这次重启不会投递接续任务（未配置 resumeScheduleId）。'
          : `这次重启会在新进程起来 ${result.resumeAfterSeconds} 秒后投递接续任务 ${result.resumeScheduleId}。`
        return `这是预演，没有真的重启。将要执行的命令：
${result.commandLine}
${result.busyLine}
${resumeLine}
证据会写到 ${result.reportPath}。确认无误后去掉 dryRun 再调一次。`
      }
      const resumeLine = result.resumeArmed === true
        ? '接续任务已挂上，新进程起来后会自动投递一次。'
        : result.resumeError === undefined
          ? '没有配置接续任务，重生后不会自动唤起会话。'
          : `接续标记没写成（${result.resumeError}），这次重启不会自动接续。`
      // 打断与恢复必须说出来：用户选了「不等」，就得知道到底打断了几个、
      // 有没有把握叫醒它们。这里是唯一会告诉他这件事的地方。
      const busyLine = result.interrupted.length === 0
        ? (result.waitedMs > 0 ? `等到所有会话跑完才重启（等了 ${Math.round(result.waitedMs / 1000)} 秒）。` : '')
        : result.waitTimedOut
          ? `等了 ${Math.round(result.waitedMs / 1000)} 秒仍有 ${result.interrupted.length} 个会话没跑完，已按超时策略打断它们。`
          : `已打断 ${result.interrupted.length} 个正在跑的会话。`
      const interruptedLine = result.interrupted.length === 0
        ? ''
        : result.interruptedArmed
          ? `重启后会自动叫醒这 ${result.interrupted.length} 个会话接着干。`
          : `被打断的会话清单没写成${result.interruptedError === undefined ? '' : `（${result.interruptedError}）`}，重启后不会自动恢复。`
      return `已投递重启（worker pid ${result.workerPid}）。证据会写到 ${result.reportPath}。${busyLine}${interruptedLine}${resumeLine}${result.note}`
    },
  }), 'dsh-restart: 工具')
}
