// 验证：接续开关关闭时，done 公告仍然会被写。
// 正确判据 = done 那行不落在 `if (resumeCfg.enabled !== false) {` 的大括号区间内。
import { readFileSync } from 'node:fs'

const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
const lines = src.split(/\r?\n/)

const doneLine = lines.findIndex((l) => l.includes("phase: 'done'"))
const gateLine = lines.findIndex((l) => l.includes('if (resumeCfg.enabled !== false)'))
if (doneLine < 0 || gateLine < 0) {
  console.log('FAIL: 找不到 done 公告或接续开关，本条检查失效')
  process.exit(1)
}

// 从 gateLine 起逐行累加大括号深度，回到 0 即为该 if 块结束
let depth = 0
let gateEnd = -1
for (let i = gateLine; i < lines.length; i += 1) {
  for (const ch of lines[i]) {
    if (ch === '{') depth += 1
    else if (ch === '}') { depth -= 1; if (depth === 0 && i > gateLine) { gateEnd = i; break } }
  }
  if (gateEnd >= 0) break
}
if (gateEnd < 0) { console.log('FAIL: 接续开关的大括号没有闭合，无法判定'); process.exit(1) }

const inside = doneLine > gateLine && doneLine < gateEnd
console.log(`done 公告在第 ${doneLine + 1} 行`)
console.log(`接续开关 if 区间：第 ${gateLine + 1} ~ ${gateEnd + 1} 行`)
console.log(inside ? 'FAIL: done 公告仍被接续开关包住（关掉接续就收不到「已重启完成」）'
  : 'PASS: done 公告在接续开关之外，关掉接续也照发')
process.exit(inside ? 1 : 0)
