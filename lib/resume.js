/**
 * dsh-restart — 重启后的任务接续。
 *
 * 解决什么问题：重启器只负责把进程拉起来，它不会让 agent 接着干活。
 * 实测坑：本机靠一个 hourly 定时任务兜底，重启发生在 17:56、下次触发 18:00，
 * 中间那 4 分钟没有任何东西唤起会话，人看到的就是「重启以后没有继续任务」。
 *
 * 做法：重启前在磁盘上留一个「待接续」标记，新进程加载插件时读到标记就立刻
 * 投递一次那个定时任务（schedule.run），投递完删掉标记。
 *
 * 为什么用磁盘标记而不是「每次启动都投递」：那样用户手动双击打开 DSH 也会
 * 凭空多跑一轮任务。标记把「这是重启器干的」和「这是人自己开的」区分开。
 *
 * @module resume.js
 */

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** 标记文件的形状版本。改字段语义时必须 +1，老标记会被当成过期丢掉。 */
const MARKER_VERSION = 1

/**
 * 标记的有效期（毫秒）。
 *
 * 为什么是 60 分钟：从写标记到新进程加载插件，要经过「延迟 + 停进程 + 冷启动」，
 * 本机冷启动实测 6 分钟左右；再加上可能的排队与人工干预，留足余量。
 * 过期标记一律丢弃 —— 一个两小时前的重启意图不该在今天的某次手动启动里突然生效。
 */
const MARKER_TTL_MS = 60 * 60 * 1000

/** 投递失败时的重试间隔与次数。会话持久化可能比插件加载晚就绪，值得让几步。 */
const RETRY_DELAY_MS = 30 * 1000
const MAX_ATTEMPTS = 3

/** 插件自己的状态目录，与 config.json 并列。 */
function stateDir() {
  return join(homedir(), '.dsh', 'dsh-restart')
}

/** 「待接续」标记文件路径。 */
export function resumeMarkerPath() {
  return join(stateDir(), 'pending-resume.json')
}

/** 最近一次接续结果，供界面显示「上次重启后到底接上没有」。 */
export function lastResumePath() {
  return join(stateDir(), 'last-resume.json')
}

/**
 * 在真正发起重启之前写标记。
 *
 * 必须在投递 worker 之前写：worker 会在 delaySeconds 后杀掉本进程，
 * 那时已经没有任何代码能再执行写文件这一步。
 *
 * @param {{ scheduleId: string, delaySeconds: number, processName: string }} input
 */
export function writeResumeMarker(input) {
  const path = resumeMarkerPath()
  mkdirSync(dirname(path), { recursive: true })
  const marker = {
    version: MARKER_VERSION,
    writtenAt: new Date().toISOString(),
    scheduleId: input.scheduleId,
    delaySeconds: input.delaySeconds,
    processName: input.processName,
  }
  writeFileSync(path, JSON.stringify(marker, null, 2), 'utf8')
  return marker
}

/**
 * 读标记并按有效期过滤。返回 null 表示「这次启动不该接续」。
 *
 * 不在这里删除：调用方要先看清楚读到了什么再决定，删除放在 clearResumeMarker，
 * 这样「读到了但投递失败」也能在日志里留下完整现场。
 */
export function readResumeMarker(now = Date.now()) {
  const path = resumeMarkerPath()
  if (!existsSync(path)) return null
  let raw
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    // 文件坏了就是不可信，直接丢弃，不要拿半截数据去投递任务。
    clearResumeMarker()
    return null
  }
  if (raw === null || typeof raw !== 'object') {
    clearResumeMarker()
    return null
  }
  if (raw.version !== MARKER_VERSION) {
    clearResumeMarker()
    return null
  }
  if (typeof raw.scheduleId !== 'string' || raw.scheduleId.trim() === '') {
    clearResumeMarker()
    return null
  }
  const written = Date.parse(String(raw.writtenAt ?? ''))
  if (!Number.isFinite(written) || now - written > MARKER_TTL_MS) {
    clearResumeMarker()
    return null
  }
  return raw
}

/** 删掉标记。投递结束后无论成败都调，保证同一个标记只生效一次。 */
export function clearResumeMarker() {
  const path = resumeMarkerPath()
  try {
    if (existsSync(path)) unlinkSync(path)
    return true
  } catch {
    return false
  }
}

/** 记一次接续结果，覆盖写（只保留最近一次，界面看的就是它）。 */
export function recordResumeOutcome(outcome) {
  const path = lastResumePath()
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(outcome, null, 2), 'utf8')
    return true
  } catch {
    return false
  }
}

/** 读最近一次接续结果；不存在返回 null。 */
export function readResumeOutcome() {
  const path = lastResumePath()
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/**
 * 把 schedule.run 的返回值翻译成一句人话。
 *
 * run 有三种正常结局，必须分开说：
 *  · ScheduleCatalogEntry          → 真的投递了
 *  · schedule_execution_pending    → 上一次执行还在队列/运行中，这是正常排队，不是失败
 *  · schedule_not_found            → 任务没了（被删了/换机器了），这是真失败
 * 把 pending 说成失败会让每次正常排队都变成一条假告警。
 */
export function describeRunResult(result) {
  if (result === null || typeof result !== 'object') {
    return { ok: false, code: 'unknown', text: `投递返回值无法识别：${String(result)}` }
  }
  if (result.code === 'schedule_not_found') {
    return { ok: false, code: 'schedule_not_found', text: `找不到定时任务 ${result.id}，它可能已被删除` }
  }
  if (result.code === 'schedule_execution_pending') {
    return { ok: true, code: 'schedule_execution_pending', text: `任务 ${result.id} 已有一次执行在队列中，本次不再重复投递` }
  }
  if (typeof result.id === 'string') {
    const last = result.lastDelivery
    const at = last !== undefined && typeof last.deliveredAt === 'string' ? `（投递于 ${last.deliveredAt}）` : ''
    return { ok: true, code: 'delivered', text: `已投递任务 ${result.id}${at}` }
  }
  return { ok: false, code: 'unknown', text: `投递返回值缺少 id：${JSON.stringify(result)}` }
}

/**
 * 等一段时间。用 setTimeout 而不是 ctx.timeout：这里的调用发生在插件 apply 期，
 * 只想拿一个可中断的等待，不想额外依赖 timer 服务的注入顺序。
 */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted === true) {
      resolve()
      return
    }
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener?.('abort', () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
  })
}

/**
 * 等到 `schedule` 服务真正可用再返回它。
 *
 * 为什么不能只用 ctx.get('schedule')：插件在宿主启动早期被 apply，那一刻
 * schedule 服务往往还没注册完，`ctx.get` 返回 undefined。这与「宿主根本不提供
 * schedule」长得一模一样，靠一次取值无法区分，于是接续会静默失败（本机实测：
 * 重启后 25 秒取值仍为 undefined，记录成 service_unavailable）。
 *
 * `ctx.inject` 是 cordis 的就绪回调：依赖服务出现时才调用它，因此这里用它把服务
 * 捕获到闭包变量，再轮询等它出现。超时后仍返回 undefined —— 那才是真的没有。
 */
async function waitForSchedule(ctx, timeoutMs, log) {
  let captured
  const off = typeof ctx?.inject === 'function'
    ? ctx.inject(['schedule'], (scoped) => {
        captured = typeof scoped?.get === 'function' ? scoped.get('schedule') : scoped?.schedule
        return () => { captured = undefined }
      })
    : undefined
  const deadline = Date.now() + Math.max(0, timeoutMs)
  try {
    for (;;) {
      if (captured !== undefined && typeof captured.run === 'function') return captured
      // 也试一次直接取，兼容 inject 已经同步完成或宿主不实现 inject 的情况。
      const direct = typeof ctx?.get === 'function' ? ctx.get('schedule') : undefined
      if (direct !== undefined && typeof direct.run === 'function') return direct
      if (Date.now() >= deadline) return undefined
      await sleep(1000)
    }
  } finally {
    if (typeof off === 'function') {
      try { off() } catch { /* 释放失败不该影响接续结果 */ }
    }
  }
}

/**
 * 读完标记 → 等就绪 → 投递 → 记录结果。
 *
 * @param {object} ctx   Cordis 插件上下文
 * @param {{ delaySeconds: number, waitTimeoutSeconds?: number, onLog?: (line: string) => void }} options
 * @returns {Promise<object|null>} 投递结果；没有标记时返回 null
 */
export async function resumeAfterRestart(ctx, options) {
  const marker = readResumeMarker()
  if (marker === null) return null

  const log = typeof options?.onLog === 'function' ? options.onLog : () => {}
  const delaySeconds = Number.isFinite(options?.delaySeconds) ? options.delaySeconds : 20
  log(`读到待接续标记（任务 ${marker.scheduleId}），${delaySeconds} 秒后投递`)

  // 先占位再删标记：宁可少接续一次，也不要因为中途崩溃而在每次启动时反复投递。
  clearResumeMarker()

  await sleep(delaySeconds * 1000)

  const schedule = await waitForSchedule(
    ctx,
    // 给服务的等待预算比「投递前的延迟」宽得多：延迟是为了让会话先 hydrate，
    // 而服务注册可能更晚（本机实测重启后 25 秒仍取不到）。
    Number.isFinite(options?.waitTimeoutSeconds) ? options.waitTimeoutSeconds : 120_000,
    log,
  )
  if (schedule === undefined || typeof schedule.run !== 'function') {
    const outcome = {
      at: new Date().toISOString(),
      scheduleId: marker.scheduleId,
      ok: false,
      code: 'service_unavailable',
      text: '宿主没有提供 schedule 服务，无法投递接续任务',
    }
    recordResumeOutcome(outcome)
    log(outcome.text)
    return outcome
  }

  let lastError = null
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const result = await schedule.run({ id: marker.scheduleId })
      const described = describeRunResult(result)
      const outcome = {
        at: new Date().toISOString(),
        scheduleId: marker.scheduleId,
        attempts: attempt,
        ...described,
        raw: result,
      }
      recordResumeOutcome(outcome)
      log(described.text)
      return outcome
    } catch (error) {
      lastError = error
      const message = String(error?.message ?? error)
      // 目标会话已归档是明确结局，重试没有意义。
      if (message.includes('schedule/target-archived')) {
        const outcome = {
          at: new Date().toISOString(),
          scheduleId: marker.scheduleId,
          ok: false,
          code: 'target_archived',
          text: `接续任务的会话已归档，无法投递：${message}`,
        }
        recordResumeOutcome(outcome)
        log(outcome.text)
        return outcome
      }
      log(`第 ${attempt} 次投递失败：${message}`)
      if (attempt < MAX_ATTEMPTS) await sleep(RETRY_DELAY_MS)
    }
  }

  const outcome = {
    at: new Date().toISOString(),
    scheduleId: marker.scheduleId,
    ok: false,
    code: 'failed',
    attempts: MAX_ATTEMPTS,
    text: `投递接续任务连续失败 ${MAX_ATTEMPTS} 次：${String(lastError?.message ?? lastError)}`,
  }
  recordResumeOutcome(outcome)
  log(outcome.text)
  return outcome
}
