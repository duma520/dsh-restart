/**
 * 重启公告：写一个两个插件都认的约定文件，让 dsh-turn-notify 能在重启前后各发一条
 * 消息。
 *
 * 【为什么要由这边写】
 * dsh-turn-notify 跑在 DSH 进程里，DSH 被停掉的那一刻它就没了。而「重启前」这条
 * 消息必须在**进程还在的时候**发出去，停进程的是本插件的 worker（脱离进程树的
 * 独立 PowerShell），所以只能由 worker 在 Stop-Process 之前把「即将重启」写进
 * 文件，由 turn-notify 读到后发出。
 *
 * 【文件】~/.dsh/dsh-restart/restart-notice.json
 *   { version: 1, phase: 'imminent' | 'done', at: ISO, processName, scheduleId?, note? }
 * phase='imminent' 由 worker 写；'done' 由新进程里的本插件在启动后改写。
 *
 * 用文件而不是事件/import，理由见 dsh-turn-notify 的 lib/restart-notice.js：
 * 两个插件有各自的加载顺序与上下文，跨插件 import 会把对方的 index.js 一起执行。
 *
 * @module announce
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** 与 dsh-turn-notify 共用的约定路径，两边各写一遍同样的字符串。 */
export const NOTICE_PATH = join(homedir(), '.dsh', 'dsh-restart', 'restart-notice.json')

/**
 * 写一条公告。**失败只返回原因，不抛** —— 公告写不出去绝不能阻碍重启本身，
 * 那是本插件的主职责。
 */
export function writeNotice(input) {
  try {
    const directory = dirname(NOTICE_PATH)
    if (!existsSync(directory)) mkdirSync(directory, { recursive: true })
    const payload = {
      version: 1,
      phase: input.phase === 'done' ? 'done' : 'imminent',
      // 用本进程的当前时间：worker 与宿主在同一台机器、同一个时区，不存在时钟漂移问题。
      at: new Date().toISOString(),
      processName: String(input.processName ?? 'DSH'),
      ...(typeof input.scheduleId === 'string' && input.scheduleId !== '' ? { scheduleId: input.scheduleId } : {}),
      ...(typeof input.note === 'string' && input.note !== '' ? { note: input.note } : {}),
    }
    writeFileSync(NOTICE_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf8')
    return { ok: true, path: NOTICE_PATH, notice: payload }
  } catch (error) {
    return { ok: false, path: NOTICE_PATH, error: String((error && error.message) || error) }
  }
}

/**
 * 读回上一次 worker 写下的公告，用来判断「这次启动是不是重启器发起的」。
 *
 * 【为什么需要它】`apply()` 过去无条件写 phase='done'，于是用户**手动双击**打开
 * DSH 也会收到一条「DSH 已重启完成」—— 一个没发生过的重启。而 turn-notify 那边
 * 的规则是「启动时只补发 done」，它无法自己分辨这次启动的来由，只能问这个文件。
 *
 * 判据：文件存在、phase 是 worker 写的 'imminent'、且不是太旧。满足就说明上一个
 * 进程是被这个 worker 停掉的，这次启动是那次重启的结果。
 *
 * @param {number} [now] 便于测试注入的当前时间
 * @returns {{ restart: boolean, notice: object | null, reason: string }}
 */
export function readPendingRestart(now = Date.now()) {
  const MAX_AGE_MS = 30 * 60 * 1000
  try {
    if (!existsSync(NOTICE_PATH)) return { restart: false, notice: null, reason: '没有公告文件' }
    const parsed = JSON.parse(readFileSync(NOTICE_PATH, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return { restart: false, notice: null, reason: '公告不是对象' }
    if (parsed.phase !== 'imminent') return { restart: false, notice: parsed, reason: `公告是 ${String(parsed.phase)}，不是重启前` }
    const at = Date.parse(String(parsed.at ?? ''))
    if (!Number.isFinite(at)) return { restart: false, notice: parsed, reason: '公告时间不可解析' }
    if (now - at > MAX_AGE_MS) return { restart: false, notice: parsed, reason: '公告太旧，不是这次启动的' }
    return { restart: true, notice: parsed, reason: 'worker 写了重启前公告' }
  } catch (error) {
    return { restart: false, notice: null, reason: String((error && error.message) || error) }
  }
}

/** 把公告的内容拼成 PowerShell 里的 -NoticePayload 字面量（JSON 单行）。 */
