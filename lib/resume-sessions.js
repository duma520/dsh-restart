/**
 * dsh-restart — 重启后被强行打断的会话如何续上。
 *
 * 场景：用户选了「不等，直接重启」。那些当时正在跑回合的会话会被截断，
 * 新进程起来后它们是静止的 —— 谁也不会自动接着干。这里负责把它们叫醒。
 *
 * 做法：给每个被打断的会话建一条一次性定时任务（`timing.kind='after'`，
 * 很短延迟），然后立刻 `run()` 投递一次，投完就把任务删掉。
 * 为什么绕这一圈：`schedule.run` 只能投递「已经存在的任务」，而给任意会话
 * 直接发消息没有公开接口；`create` + `run` + `delete` 是唯一能用公开契约
 * 达成的路径，且不污染任务列表（一次性任务当场清掉）。
 *
 * @module resume-sessions
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

/** 被打断的会话清单最长保留多久：超过就当作「用户已经不要它了」。 */
const INTERRUPTED_TTL_MS = 60 * 60 * 1000

/** 每条恢复任务用的一次性标题前缀，便于在任务列表里认出是自己建的。 */
const RESUME_TITLE_PREFIX = '恢复被重启打断的会话'

function stateDir() {
  return join(homedir(), '.dsh', 'dsh-restart')
}

export function interruptedSessionsPath() {
  return join(stateDir(), 'interrupted-sessions.json')
}

/**
 * 重启前记下「哪些会话会被打断」。
 *
 * 必须在投递 worker 之前写：worker 到期就会杀进程，那时已经没有代码能执行。
 *
 * @param {{ sessionIds: string[], prompt: string }} input
 */
export function writeInterruptedSessions(input) {
  const path = interruptedSessionsPath()
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({
    version: 1,
    writtenAt: new Date().toISOString(),
    sessionIds: input.sessionIds,
    prompt: input.prompt,
  }, null, 2), 'utf8')
}

/**
 * 读出待恢复清单。过期、坏数据、结构不对都返回 null（并清掉文件）。
 *
 * @param {number} [now]
 */
export function readInterruptedSessions(now = Date.now()) {
  const path = interruptedSessionsPath()
  if (!existsSync(path)) return null
  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    clearInterruptedSessions()
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || parsed.version !== 1) {
    clearInterruptedSessions()
    return null
  }
  if (!Array.isArray(parsed.sessionIds) || parsed.sessionIds.length === 0
    || !parsed.sessionIds.every((id) => typeof id === 'string' && id !== '')) {
    clearInterruptedSessions()
    return null
  }
  const written = Date.parse(String(parsed.writtenAt))
  if (!Number.isFinite(written) || now - written > INTERRUPTED_TTL_MS) {
    clearInterruptedSessions()
    return null
  }
  return {
    writtenAt: String(parsed.writtenAt),
    sessionIds: parsed.sessionIds,
    prompt: typeof parsed.prompt === 'string' ? parsed.prompt : '',
  }
}

export function clearInterruptedSessions() {
  const path = interruptedSessionsPath()
  try {
    if (existsSync(path)) writeFileSync(path, '', 'utf8')
    return true
  } catch {
    return false
  }
}

/**
 * 把一批被打断的会话叫醒。
 *
 * 每个会话独立处理：一个失败不该连累其余，因为在「恢复被打断的工作」这件事上，
 * 能救回一个是一个。
 *
 * @param {object} ctx
 * @param {{ sessionIds: string[], prompt?: string, delaySeconds?: number }} options
 * @returns {Promise<{ attempted: number, resumed: string[], failed: {sessionId: string, reason: string}[] }>}
 */
export async function resumeInterruptedSessions(ctx, options) {
  const schedule = typeof ctx?.get === 'function' ? ctx.get('schedule') : undefined
  const sessionIds = Array.isArray(options?.sessionIds) ? options.sessionIds : []
  if (schedule === undefined || typeof schedule.create !== 'function' || typeof schedule.run !== 'function') {
    return {
      attempted: sessionIds.length,
      resumed: [],
      failed: sessionIds.map((sessionId) => ({ sessionId, reason: '宿主没有提供可用的 schedule 服务' })),
    }
  }

  const prompt = typeof options?.prompt === 'string' && options.prompt.trim() !== ''
    ? options.prompt
    : '本会话刚才因为 DSH 重启被中断了。请接着上一次没做完的工作继续，不要重新开始。'
  const delay = Number.isFinite(options?.delaySeconds) ? options.delaySeconds : 5

  const resumed = []
  const failed = []
  for (const sessionId of sessionIds) {
    let created
    try {
      created = await schedule.create({
        title: `${RESUME_TITLE_PREFIX} ${sessionId.slice(0, 8)}`,
        prompt,
        // 一次性：delay 秒后触发一次就不再重复。真正的投递靠下面的 run()，
        // 这里的时间点只是让任务「活着」以便被投递；给足余量避免在投递前
        // 就已经过期。
        timing: { kind: 'after', after_seconds: Math.max(60, delay + 30) },
        target: { kind: 'session', sessionId },
      })
    } catch (error) {
      failed.push({ sessionId, reason: `建任务失败：${String(error?.message ?? error)}` })
      continue
    }
    const taskId = created?.id ?? created?.schedule?.id
    if (typeof taskId !== 'string' || taskId === '') {
      failed.push({ sessionId, reason: '建任务成功但没拿到任务 id' })
      continue
    }
    try {
      const result = await schedule.run({ id: taskId })
      const code = result?.code
      if (code === 'schedule_not_found' || code === 'schedule_execution_pending') {
        // pending 说明投递已在队列里，算成功；not_found 是刚建就用不了了，算失败。
        if (code === 'schedule_not_found') failed.push({ sessionId, reason: '刚建好的任务就找不到了' })
        else resumed.push(sessionId)
      } else {
        resumed.push(sessionId)
      }
    } catch (error) {
      failed.push({ sessionId, reason: `投递失败：${String(error?.message ?? error)}` })
    }
    // 投递完立刻删掉这条一次性任务：它会随投递而过期，但主动清掉能避免
    // 任务列表里堆一串「恢复被重启打断的会话 xxx」。
    try {
      await schedule.edit({ id: taskId, action: 'delete', expectedUpdatedAt: null })
    } catch {
      // 删不掉不影响已经投递出去的结果，而且 deleteInactive 之后能兜底。
    }
  }

  return { attempted: sessionIds.length, resumed, failed }
}
