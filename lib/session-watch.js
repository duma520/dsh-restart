/**
 * dsh-restart — 判断「现在有没有会话正在干活」。
 *
 * 为什么需要它：重启会把所有会话一起打断。如果某个会话正在跑一个回合（模型还在
 * 回、工具还在执行），重启会让那一轮变成半截，用户看到的是「任务已停止 / 本轮已中止」。
 * 所以「要不要现在重启」必须先问一句：还有人在跑吗？
 *
 * 判据只用一个：`agents.turnBoundaryOf(session).openTurnStartSeq` 非 null。
 * 这是宿主自己记的「回合开始了但还没结束」，比看进程 CPU、看日志都可靠 ——
 * 后者在等模型返回时同样是静默的，会把「正在等」误判成「空闲」。
 *
 * @module session-watch
 */

/**
 * @typedef {{ sessionId: string, turn: number, openTurnStartSeq: number }} BusySession
 * @typedef {{ available: boolean, busy: BusySession[], idle: number, reason?: string }} BusyReport
 */

/**
 * 列出当前所有还在跑回合的会话。
 *
 * 拿不到 agents 服务时返回 `available: false` 而不是「空闲」：把「查不到」说成
 * 「没人忙」会让等待策略静默失效，那也是最危险的一种失败。
 *
 * @param {object} ctx Cordis 插件上下文
 * @returns {BusyReport}
 */
export function inspectBusySessions(ctx) {
  const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined
  if (agents === undefined) {
    return { available: false, busy: [], idle: 0, reason: '宿主没有提供 agents 服务' }
  }
  if (typeof agents.list !== 'function' || typeof agents.turnBoundaryOf !== 'function') {
    return { available: false, busy: [], idle: 0, reason: 'agents 服务缺少 list/turnBoundaryOf' }
  }

  let live
  try {
    live = agents.list()
  } catch (error) {
    return { available: false, busy: [], idle: 0, reason: `读取会话列表失败：${String(error?.message ?? error)}` }
  }
  if (!Array.isArray(live)) {
    return { available: false, busy: [], idle: 0, reason: 'agents.list() 没有返回数组' }
  }

  const busy = []
  let idle = 0
  for (const agent of live) {
    // Agent 的公开类型只声明了 `{ id }`，但运行时对象带 `session`
    // （run2skill 的 src/host/index.ts:748/1274 就在用 agent.session.header）。
    // turnBoundaryOf 要的正是这个 session，所以这里按运行时形状取。
    const session = agent?.session
    if (session === undefined || session === null) continue
    let boundary
    try {
      boundary = agents.turnBoundaryOf(session)
    } catch {
      // 单个会话读不出边界不该让整次判定失败，但如果全读不出，下面的 idle 也会是 0。
      continue
    }
    const open = boundary?.openTurnStartSeq
    if (open === undefined || open === null) {
      idle += 1
      continue
    }
    busy.push({
      sessionId: String(agent.id ?? session?.id ?? ''),
      turn: Number.isFinite(boundary?.lastTurn) ? boundary.lastTurn : 0,
      openTurnStartSeq: Number(open),
    })
  }

  return { available: true, busy, idle }
}

/**
 * 等所有会话跑完，或等到超时。
 *
 * 每 `pollMs` 复查一次；只要还有忙会话就继续等。返回最后一次判定结果，
 * 调用方据此决定「真的可以重启了」还是「超时了，你得决定怎么办」。
 *
 * `excludeSessionIds` 用来排除发起方自己：如果这个请求就来自某个正在跑的回合，
 * 不排除它就会等到自己结束，而它正在等这次调用的结果 —— 死锁。
 *
 * @param {object} ctx
 * @param {{ timeoutMs: number, pollMs?: number, excludeSessionIds?: string[], onTick?: (report: BusyReport, waitedMs: number) => void }} options
 * @returns {Promise<{ report: BusyReport, waitedMs: number, timedOut: boolean }>}
 */
export async function waitForIdle(ctx, options) {
  const timeoutMs = Number.isFinite(options?.timeoutMs) ? options.timeoutMs : 600_000
  const pollMs = Number.isFinite(options?.pollMs) ? options.pollMs : 3_000
  const excluded = new Set(Array.isArray(options?.excludeSessionIds) ? options.excludeSessionIds : [])
  const relevant = (report) => ({
    ...report,
    busy: report.busy.filter((item) => !excluded.has(item.sessionId)),
  })
  const started = Date.now()
  let report = relevant(inspectBusySessions(ctx))

  while (report.available && report.busy.length > 0) {
    const waitedMs = Date.now() - started
    if (waitedMs >= timeoutMs) {
      return { report, waitedMs, timedOut: true }
    }
    options?.onTick?.(report, waitedMs)
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(0, timeoutMs - waitedMs))))
    report = relevant(inspectBusySessions(ctx))
  }

  return { report, waitedMs: Date.now() - started, timedOut: false }
}
