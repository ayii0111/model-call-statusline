// /calls 的本輪摘要：不照時間排，而是回答「這一輪根據什麼、改了什麼、哪裡不順」。
//
//   行為鏈  查本地×6 → 上網×2 → 修改×3 → 驗證✘ → 修改 → 驗證✔
//   注意    失敗、沒驗證、只看搜尋結果、重複的動作
//   檔案 / 上網 / MCP / Skill / 子代理
//   沒偵測到  沒有上網也是重要的資訊，所以明講

import { REPEAT_MIN } from './log'
import { dwidth, fmt, truncw } from './layout'
import { shortPath } from './panel'
import { modelName } from './view'
import type { AgentLive, HistItem, Past, Use, UseLog } from '../types'

type Item = Exclude<HistItem, { kind: 'divider' }>
type Tool = Extract<Item, { kind: 'tool' }>
export type Ctx = { cwd: string; home: string; cols: number; now: number; isRunning: boolean; rules: string[] }

const uniq = (...lists: string[][]) => [...new Set(lists.flat())]
const LABEL = 10
const pad = (s: string) => s + ' '.repeat(Math.max(1, LABEL - dwidth(s)))

// 標籤後面接一串項目，放不下就換行對齊；超過 max 行收成 +N
export function wrapList(label: string, items: string[], cols: number, max = 3, sep = '  '): string[] {
  const room = Math.max(16, cols - LABEL)
  const lines: string[] = []
  let cur = ''
  for (let i = 0; i < items.length; i++) {
    const left = items.length - i
    const isLast = lines.length === max - 1
    // 後面還有項目時，最後一行要留位置寫 +N，其餘的行尾留給分隔符號
    const spare = left === 1 ? 0 : dwidth(isLast ? `  +${left}` : sep.trimEnd())
    const next = cur === '' ? truncw(items[i]!, room - spare) : cur + sep + items[i]!
    if (cur === '' || dwidth(next) + spare <= room) { cur = next; continue }
    if (isLast) { cur += `  +${left}`; break }
    lines.push(cur + sep.trimEnd())
    cur = ''
    i--
  }
  lines.push(cur)
  return lines.map((l, i) => (i === 0 ? pad(label) : ' '.repeat(LABEL)) + l)
}

// 不需要標籤的一串
const plainList = (items: string[], cols: number, max: number) => wrapList('', items, cols + LABEL, max).map(l => l.slice(LABEL))

// ============================================================
// 行為鏈：連續同類的動作併成一段
// ============================================================
export function chainOf(items: Item[]): string[] {
  const steps: { phase: string; n: number; isError: boolean }[] = []
  const put = (phase: string, isError: boolean) => {
    const last = steps[steps.length - 1]
    // 驗證看的是最後一次的結果
    if (last?.phase === phase) { last.n += 1; last.isError = isError } else steps.push({ phase, n: 1, isError })
  }
  for (const h of items) {
    if (h.kind !== 'tool' || !h.phase) continue
    if (h.isEdit) put('修改', false)
    put(h.phase, h.isError)
  }
  return steps.map(s => `${s.phase}${s.n > 1 ? `×${s.n}` : ''}${s.phase === '驗證' ? (s.isError ? '✘' : '✔') : ''}`)
}

function timeText(p: Past, items: Item[], c: Ctx): string {
  let think = 0, tool = 0, wait = 0
  for (const h of items) {
    if (h.kind === 'think') think += h.ms
    else if (h.kind === 'tool') { tool += h.ms; wait += h.waitMs ?? 0 }
  }
  const parts = ([['思考', think], ['工具', tool], ['等你核准', wait]] as const).filter(x => x[1] >= 1000).map(([n, ms]) => `${n} ${fmt(ms)}`)
  return `${fmt((p.endedAt ?? c.now) - p.startedAt)}${parts.length > 0 ? `（${parts.join(' · ')}）` : ''}${p.isAborted ? '，被中斷' : ''}`
}

// ============================================================
// 注意：值得你追問或調整指示的事
// ============================================================
function notes(p: Past, c: Ctx): string[] {
  const { log } = p.use
  const out: string[] = []
  const failed = log.tally.filter(x => x.errors > 0).sort((x, y) => Number(y.isLastError) - Number(x.isLastError) || y.errors - x.errors)
  for (const t of failed.slice(0, 5))
    out.push(`✘ ${t.key}  用 ${t.calls} 次、失敗 ${t.errors} 次，${t.isLastError ? '最後仍失敗' : '後來成功'}${t.reason ? `：${t.reason}` : ''}`)
  if (failed.length > 5) out.push(`✘ 另有 ${failed.length - 5} 種工具失敗過`)

  // 還在跑的時候說「沒驗證」太早
  const check = log.checks[log.checks.length - 1]
  if (!c.isRunning) {
    if (log.codeAt !== undefined && !check) out.push('⚠ 改了程式碼，但沒看到執行測試或檢查')
    else if (check?.isError) out.push(`⚠ 最後一次檢查沒有通過：${check.name}`)
    else if (check && check.at < (log.codeAt ?? 0)) out.push(`⚠ 最後一次修改之後，沒有再執行測試或檢查（之前跑過 ${check.name}）`)
  }

  const visits = [log.visits, ...p.agents.map(a => a.use.log.visits)].flat().filter(v => !v.isError)
  if (visits.length > 0 && visits.every(v => v.by === 'WebSearch')) out.push('⚠ 只看了搜尋結果，沒有打開任何網頁')
  if (p.agents.some(a => a.isOpaque)) out.push('⚠ 有子代理在別處執行，紀錄不完整')
  for (const s of log.same.filter(x => x.n >= REPEAT_MIN).sort((x, y) => y.n - x.n).slice(0, 3)) out.push(`↻ 同樣的動作做了 ${s.n} 次：${s.what}`)
  return out.map(l => truncw(l, c.cols))
}

// ============================================================
// 各區塊
// ============================================================
const changedFiles = (u: Use) => uniq(u.created, u.edit, u.write, u.bash.news, u.bash.mods)
// 改之前先讀是必經的步驟，已列在更動的不重複列
const readFiles = (u: Use) => { const done = changedFiles(u); return uniq(u.read, u.bash.reads).filter(p => !done.includes(p)) }

// 只讀了一部分的標出比例；Bash 讀的看不出範圍，不標
function readName(p: string, u: Use, c: Ctx): string {
  const part = u.bash.reads.includes(p) ? undefined : u.log.parts.find(x => x.path === p)
  const seen = part?.ranges.reduce((n, [a, b]) => n + b - a + 1, 0) ?? 0
  const rate = part && part.total > 0 ? Math.floor((seen / part.total) * 100) : 100
  return shortPath(p, c.cwd, c.home) + (rate < 100 ? `(${Math.max(1, rate)}%)` : '')
}

function fileLines(u: Use, c: Ctx): string[] {
  const short = (p: string) => shortPath(p, c.cwd, c.home)
  const isInside = (p: string) => c.cwd !== '' && p.startsWith(`${c.cwd}/`)
  const reads = readFiles(u)
  const news = uniq(u.created, u.bash.news)
  const dels = u.bash.dels.filter(p => !news.includes(p))
  const mods = changedFiles(u).filter(p => !news.includes(p) && !dels.includes(p))
  const out: string[] = []
  const put = (label: string, list: string[], max = 3, count = true) => {
    if (list.length > 0) out.push(...wrapList(count ? `${label} ${list.length}` : label, list, c.cols, max))
  }
  put('讀取', reads.filter(isInside).map(p => readName(p, u, c)), 4)
  // 專案外的另外列：參考了你沒預期的東西，最常在這裡
  put('專案外', reads.filter(p => !isInside(p)).map(p => readName(p, u, c)), 4)
  put('查找', u.bash.searches.map(short), 2, false)
  put('新增', news.map(short))
  put('修改', mods.map(short), 4)
  put('刪除', dels.map(short))
  return out
}

const MAX_WEB = 8
function webLines(u: Use, c: Ctx): string[] {
  const out: string[] = []
  const named = u.log.visits.filter(v => v.what !== ''), others = u.log.visits.filter(v => v.what === '')
  for (const v of named.slice(0, MAX_WEB)) {
    const isSearch = v.by === 'WebSearch'
    const rest = v.found.length + v.more - 4
    const from = v.found.length > 0 ? ` → ${v.found.slice(0, 4).join(' ')}${rest > 0 ? ` +${rest}` : ''}` : ''
    out.push(pad(isSearch ? '搜尋' : '打開') + truncw(`${v.isError ? '✘ ' : ''}${isSearch ? `「${truncw(v.what, 40)}」` : v.what}${from}`, c.cols - LABEL))
  }
  if (named.length > MAX_WEB) out.push(pad('') + `其餘 ${named.length - MAX_WEB} 次未列`)
  // curl 與瀏覽器沒有單一的查詢內容，依工具彙整連到的網站
  for (const by of uniq(others.map(v => v.by))) {
    const [first, ...sites] = uniq(...others.filter(v => v.by === by).map(v => v.sites))
    out.push(...wrapList('連到', [`${by}：${first ?? '網址是變數，看不出來'}`, ...sites], c.cols, 2))
  }
  // 有用到、但沒留下網址的：瀏覽器只在既有的分頁操作，或明細沒有保留
  for (const w of u.web)
    if (!w.endsWith('(代理)') && !u.log.visits.some(v => v.by.split(' ').includes(w))) out.push(`${pad('用過')}${w}（沒有開啟網址的紀錄）`)
  return out
}

function mcpLines(u: Use, c: Ctx): string[] {
  const out: string[] = []
  const all = u.log.tally.filter(t => t.isMcp)
  for (const server of uniq(all.map(t => t.key.split(' ')[0]!))) {
    const list = all.filter(t => t.key.split(' ')[0] === server)
    const tool = (t: UseLog['tally'][number]) => t.key.slice(server.length + 1) || server
    const uses = list.map(t => `${tool(t)}${t.calls > 1 ? `×${t.calls}` : ''}${t.errors > 0 ? `(失敗${t.errors})` : ''}`)
    out.push(truncw(`${server}  ${uses.join('  ')}  ·  共 ${fmt(list.reduce((n, t) => n + t.ms, 0))}`, c.cols))
    for (const line of list.flatMap(t => t.inputs.map(i => `  ${tool(t)}  ${i}`)).slice(0, 5)) out.push(truncw(line, c.cols))
  }
  return out
}

function agentLines(agents: AgentLive[], c: Ctx): string[] {
  return agents.flatMap(a => {
    const reads = readFiles(a.use), edits = changedFiles(a.use), { visits, tally } = a.use.log
    const errors = tally.reduce((n, t) => n + t.errors, 0)
    const mark = a.status === 'failed' || a.status === 'stopped' ? '✘ ' : ''
    const head = `${mark}${a.type}${a.model ? `(${modelName(a.model)})` : ''}  ${a.desc}  ·  ${fmt((a.endedAt ?? c.now) - a.start)}`
    const list = (label: string, items: string[]) => (items.length > 0 ? wrapList(`  ${label}`, items, c.cols, 2) : [])
    return [
      truncw(`${head}${errors > 0 ? `  失敗 ${errors} 次` : ''}`, c.cols),
      ...list(`讀取 ${reads.length}`, reads.map(p => readName(p, a.use, c))),
      ...list(`更動 ${edits.length}`, edits.map(p => shortPath(p, c.cwd, c.home))),
      ...list('上網', uniq(visits.map(v => (v.by === 'WebSearch' ? `「${v.what}」` : v.sites.join(' '))))),
    ]
  })
}

export function digest(p: Past, items: Item[], c: Ctx): string[] {
  const u = p.use
  const out: string[] = [pad('耗時') + timeText(p, items, c)]
  const chain = chainOf(items)
  if (chain.length > 0) out.push(...wrapList('行為鏈', chain, c.cols, 4, ' → '))
  const slow = items.filter((h): h is Tool => h.kind === 'tool' && h.ms >= 5000).sort((x, y) => y.ms - x.ms).slice(0, 3)
  if (slow.length > 0) out.push(...wrapList('最耗時', slow.map(h => `${truncw(h.param || h.name, 30)} ${fmt(h.ms)}`), c.cols, 2))
  const check = u.log.checks[u.log.checks.length - 1]
  if (check && !check.isError && check.at >= (u.log.codeAt ?? 0)) out.push(pad('驗證') + truncw(`✔ ${check.name}`, c.cols - LABEL))

  const put = (title: string, rows: string[]) => { if (rows.length > 0) out.push('', `▍${title}`, ...rows) }
  put('注意', notes(p, c))
  put('檔案', fileLines(u, c))
  put('上網', webLines(u, c))
  put('MCP', mcpLines(u, c))
  if (u.skill.length > 0) put('自動觸發的 Skill', plainList(u.skill, c.cols, 2))
  put('子代理', agentLines(p.agents, c))
  if (c.rules.length > 0) put('自動載入的規則檔（每輪都在上下文裡）', plainList(c.rules.map(r => shortPath(r, c.cwd, c.home)), c.cols, 3))

  // 沒發生的也要說，才分得出「沒做」與「沒顯示」
  const none = [
    uniq(u.read, u.bash.reads, u.bash.searches).length === 0 && !u.others.some(x => x === 'Grep' || x === 'Glob') && '讀取本地檔案',
    u.web.length === 0 && '上網',
    !u.log.tally.some(t => t.isMcp) && u.mcp.length === 0 && 'MCP',
    u.skill.length === 0 && 'Skill',
    p.agents.length === 0 && '子代理',
  ].filter((x): x is string => typeof x === 'string')
  if (none.length > 0) out.push('', `沒偵測到：${none.join('、')}`)
  return out
}
