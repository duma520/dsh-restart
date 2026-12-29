// 验证「重启前公告」这条链路上两个曾经真实发生的缺陷：
//   1. 两个 ps1 的 -NoticePath 都是可选项，忘传就静默不发（2026-12-02 17:48 实际踩过）
//   2. apply() 无条件写 done，手动双击开 DSH 也收到「已重启完成」
//   3. worker 写完公告立刻 Stop-Process，中间没有宽限期，消息发不出去
import { existsSync, readFileSync } from 'node:fs'

let failed = 0
const ok = (cond, label) => {
  if (cond) console.log('PASS:', label)
  else { console.log('FAIL:', label); failed += 1 }
}

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8')
const worker = read('../scripts/supervised-restart.ps1')
const launcher = read('../scripts/restart-detached.ps1')
const announce = read('../lib/announce.js')
const index = read('../lib/index.js')
// 跨仓库依赖：dsh-turn-notify 的 restart-notice.js 只在开发布局（两个仓库同级）里存在。
// 单独 clone 本仓库时没有它：该条「两侧公告路径一致」检查明确跳过，其余断言照常执行。
// 需要指定位置时设环境变量 DSH_TURN_NOTIFY_LIB 指向 lib/restart-notice.js。
const notifierLib = process.env.DSH_TURN_NOTIFY_LIB
const notifierUrl = new URL(notifierLib || '../../dsh-turn-notify/lib/restart-notice.js', import.meta.url)
const notifier = existsSync(notifierUrl) ? readFileSync(notifierUrl, 'utf8') : null

// 1. NoticePath 必须有默认值（不能是可选项）
for (const [name, src] of [['supervised-restart.ps1', worker], ['restart-detached.ps1', launcher]]) {
  const line = src.split(/\r?\n/).find((l) => l.trim().startsWith('[string]$NoticePath'))
  ok(line !== undefined && line.includes('='), `${name} 的 -NoticePath 有默认值，忘传也不会静默不发`)
  ok(line !== undefined && line.includes('restart-notice.json'), `${name} 的默认值指向共享公告路径`)
}

// 2. apply() 里写 done 必须在 readPendingRestart() 的判断内
const idxDone = index.indexOf("phase: 'done'")
const idxGate = index.indexOf('readPendingRestart()')
ok(idxGate > 0, 'lib/index.js 调用了 readPendingRestart')
ok(idxGate > 0 && idxDone > idxGate, 'done 公告的写入在 readPendingRestart 之后（受其约束）')
// 反向：done 那行前面 3 行内若没有 pending.restart，说明可能又变回无条件写
const before = index.slice(Math.max(0, idxDone - 400), idxDone)
ok(before.includes('pending.restart'), 'done 写入被 if (pending.restart) 包住')
ok(index.includes('readPendingRestart, writeNotice') || /readPendingRestart/.test(index), 'index.js 已 import readPendingRestart')

// 3. readPendingRestart 的判据：只认 imminent + 新鲜
ok(announce.includes("parsed.phase !== 'imminent'"), 'readPendingRestart 只认 imminent')
ok(announce.includes('MAX_AGE_MS'), 'readPendingRestart 有时间上限')

// 4. worker 必须等「回执文件」而不是睡固定秒数。固定睡眠是猜的：发送要经过账号
//    解析 + 网络往返 + 重试，机器慢或网差时会在发送途中被杀，结果正是
//    「只收到重启后、收不到重启前」（2026-12-02 实际发生）。
const iWrite = worker.indexOf('WriteAllText($NoticePath')
const iAck = worker.indexOf('restart-notice-ack.json')
const iStop = worker.indexOf('Stop-Process', iWrite)
ok(iWrite > 0, 'worker 在停进程前写公告')
ok(iAck > iWrite, 'worker 在写完公告后开始等回执')
ok(iStop < 0 || iAck < iStop, '等回执发生在 Stop-Process 之前')
ok(!/Start-Sleep -Seconds 4[^\d]/.test(worker), '不再靠固定 4 秒睡眠（那只是猜）')
ok(worker.includes('20000'), '回执等待有上限，坏掉的 notifier 不能卡死重启')
// 5. 没开开关就不该白等：任何人没装 notifier 或关了开关，每次重启都白等 20 秒
ok(worker.includes('dsh-turn-notify') && worker.includes('config.json'), 'worker 会读 notifier 配置判断要不要等')
{
  // 不能只搜「有没有 $false」：catch 分支里也有一个，那样即使默认值写错也照样绿。
  // 真正的语义是「先默认没人看，再去读配置」。
  const iDefault = worker.search(/\$notifierWants\s*=\s*\$false/)
  const iReadCfg = worker.indexOf("dsh-turn-notify\\config.json")
  ok(iDefault > 0 && iReadCfg > 0 && iDefault < iReadCfg, '先默认「没人看」，再去读配置决定')
}
ok(worker.includes('triggers.restartNotice'), '只认 restartNotice 这个开关，不猜别的')
ok(/if\s*\(\s*\$notifierWants\s*\)/.test(worker), '等待被 $notifierWants 门控住')
// 6. 测试钩子：必须能「走完流程但不真启动程序」。没有它，用替身 exe 测一次就
//    真的拉起一个程序（2026-12-03 用 notepad 当替身，桌面上冒出 3 个记事本）。
ok(/\[switch\]\$SkipLaunch/.test(worker), '有 -SkipLaunch 开关')
{
  const iSkip = worker.indexOf('if ($SkipLaunch)')
  const iLaunch = worker.indexOf('Start-Process -FilePath $exe')
  ok(iSkip > 0 && iLaunch > iSkip, 'SkipLaunch 在真正 Start-Process 之前就退出')
}
ok(worker.includes('done (dry run)'), 'dry run 有明确收尾标记，不与真重启混淆')
// 7. worker 必须自己写接续标记。之前这段逻辑只在插件的 API 路径里，
//    而无人值守重启正是「直接调脚本」—— 标记永远不写，重启后没人接手。
ok(/\[string\]\$ResumeScheduleId/.test(worker), 'worker 接受 -ResumeScheduleId')
ok(worker.includes('pending-resume.json'), 'worker 知道标记文件名')
{
  // 不能用 indexOf('Stop-Process')：脚本头部说明里也写着这个词。
  // 要定位的是真正那一句 Say "Stopping ..." 之后的调用。
  const iMarker = worker.indexOf('pending-resume.json')
  const iStopSay = worker.indexOf('Say @("Stopping $ProcessName (all processes)...")')
  ok(iMarker > 0 && iStopSay > 0 && iMarker < iStopSay, '接续标记在真正停进程之前写（之后没人能写）')
}
{
  // version 必须与 lib/resume.js 的 MARKER_VERSION 一致，否则插件直接丢弃
  const resumeSrc = readFileSync(new URL('../lib/resume.js', import.meta.url), 'utf8')
  const m = resumeSrc.match(/const MARKER_VERSION\s*=\s*(\d+)/)
  ok(m !== null, 'lib/resume.js 里能找到 MARKER_VERSION')
  ok(worker.includes('version      = ' + m[1]) || new RegExp('version\\s*=\\s*' + m[1] + '\\b').test(worker), 'worker 写的 version 与 MARKER_VERSION 一致')
}
ok(worker.includes('resume armed for'), '写成功有回执行，能查')
ok(worker.includes('WARNING: could not arm resume'), '写失败有警告，但不阻断重启')
// 8. 启动器必须转发 -ResumeScheduleId。丢了它，worker 收不到就永远不写标记，
//    现象是「重启后没人接手」，但看 worker 日志一切正常 —— 最难查的那类。
{
  const launcher = readFileSync(new URL('../scripts/restart-detached.ps1', import.meta.url), 'utf8')
  ok(/\[string\]\$ResumeScheduleId/.test(launcher), '启动器接受 -ResumeScheduleId')
  ok(launcher.includes("'-ResumeScheduleId \"{0}\"'"), '启动器把它转发给 worker')
}

// 5. 两侧公告路径必须是同一个字符串
const rhs = (src) => (src.match(/restart-notice\.json/g) || []).length
if (notifier === null) {
  if (notifierLib) {
    ok(false, 'DSH_TURN_NOTIFY_LIB 指向的文件不存在：' + String(notifierUrl))
  } else {
    console.log('SKIP: 未找到同级 dsh-turn-notify 仓库（可设 DSH_TURN_NOTIFY_LIB 指向其 lib/restart-notice.js），跳过「两侧公告路径一致」检查')
  }
} else {
  ok(rhs(announce) > 0 && rhs(notifier) > 0, '两个插件都引用 restart-notice.json')
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
