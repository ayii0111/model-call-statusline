// 摘要要用的明細：上了哪些網站、各工具用幾次錯幾次、MCP 帶什麼參數、改完有沒有驗證。
// 記在 Use.log 裡，主線與子代理各一份；全是純函式，畫面在 digest.ts。

import type { BashFacts } from './bash-parse'
import { excluded } from './config'
import type { Config } from './config'
import { detailOf, isNotRun, isTemp, mcpTool, reasonOf, toolLabel, webTools } from './usage'
import type { EditDiff } from './usage'
import type { Phase, UseLog } from '../types'

const MAX_VISITS = 40
const MAX_TALLY = 40
const MAX_INPUTS = 3
const MAX_CHECKS = 10
const MAX_PARTS = 60
const MAX_SAME = 80
const MAX_SITES = 8
const INPUT_CHARS = 120
// 同樣的動作做了幾次才值得提
export const REPEAT_MIN = 3

const push = <T,>(list: T[], v: T, max: number) => { list.push(v); if (list.length > max) list.shift() }
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s)
const uniq = (l: string[]) => [...new Set(l.filter(x => x !== ''))]

export const emptyLog = (): UseLog => ({ visits: [], tally: [], checks: [], parts: [], same: [] })

// ============================================================
// 階段：把每次呼叫歸成一種行為，/calls 的行為鏈靠它
// ============================================================
const CHECK = /(^|[\s:/_.-])(tests?|pytest|vitest|jest|mocha|playwright|tsc|typecheck|lint|eslint|ruff|mypy|clippy|shellcheck|check|vet|verify|validate|build)(?=$|[\s:/_.-])/i
// 這些程式後面出現 test 之類的字，不代表在跑測試
const NOT_CHECK = ['git', 'gh', 'docker', 'brew', 'curl', 'wget', 'ssh', 'scp', 'rsync', 'open']
const SUBMIT = /^(git (commit|push|tag|merge|rebase)|gh (pr|release)-(create|merge|edit)|npm publish|cargo publish)$/

// 這個指令跑了什麼檢查；undefined = 沒有
export function checkOf(command: string, f: BashFacts | undefined): string | undefined {
  if (!f) return undefined
  const act = f.acts.find(a => !NOT_CHECK.includes(a.split(' ')[0] ?? '') && CHECK.test(a))
  if (act) return act
  for (const p of f.progs) {
    // 有動作名的（npm install）以動作為準，前面已經看過了
    if (NOT_CHECK.includes(p) || f.acts.some(a => a.startsWith(`${p} `))) continue
    // 只看到引號、管線或換行為止，參數文字裡的 test 不算
    const m = new RegExp(`(?:^|[\\s;&|(/])(${p.replace(/[.+]/g, '\\$&')}(?:[ \\t][^|;&\\n"'<>]*)?)`).exec(command)
    const text = m?.[1]?.trim()
    if (text && CHECK.test(text)) return cut(text, 60)
  }
  return undefined
}

export function phaseOf(name: string, command: string, f?: BashFacts): Phase | undefined {
  if (webTools(name, f).length > 0) return '上網'
  if (['Read', 'Grep', 'Glob'].includes(name)) return '查本地'
  if (['Edit', 'Write', 'NotebookEdit'].includes(name)) return '修改'
  if (name === 'Skill') return 'Skill'
  if (name === 'Agent' || name === 'Task') return '委派'
  if (name === 'AskUserQuestion' || name === 'ExitPlanMode') return '問你'
  if (name.startsWith('mcp__')) return 'MCP'
  if (name !== 'Bash' || !f) return undefined
  if (f.acts.some(a => SUBMIT.test(a))) return '提交'
  if (checkOf(command, f)) return '驗證'
  if ([...f.writes, ...f.deletes].some(p => !isTemp(p))) return '修改'
  // 只有查看：讀檔、搜尋，或 git status 這類沒有動作的 git
  const isViewing = f.progs.every(p => p === 'git') && f.acts.every(a => !a.includes(' ')) && !f.isOpaque
  return isViewing && (f.progs.length > 0 || f.reads.length + f.searches.length > 0) ? '查本地' : '執行'
}

// ============================================================
// 網站
// ============================================================
export function hostOf(url: string): string {
  const h = /^(?:https?:\/\/)?([^/:?#\s"']+)/i.exec(url)?.[1] ?? ''
  return h.replace(/^www\./i, '').toLowerCase()
}

// 打開了哪些網站，與搜尋結果裡出現哪些網站，分開記：看過摘要不等於讀過那一頁
function sitesOf(name: string, args: Record<string, unknown>, result: unknown, f?: BashFacts): { sites: string[]; found: string[] } {
  if (name === 'Bash') return { sites: uniq((f?.hosts ?? []).map(hostOf)), found: [] }
  const urls = (v: unknown): string[] => {
    try { return [...(JSON.stringify(v) ?? '').matchAll(/"url"\s*:\s*"(https?:\/\/[^"\\]+)"/g)].map(m => hostOf(m[1]!)) } catch { return [] }
  }
  if (name === 'WebSearch') return { sites: [], found: uniq(urls(result)) }
  if (name === 'WebFetch') return { sites: uniq([hostOf(typeof args.url === 'string' ? args.url : '')]), found: [] }
  return { sites: uniq(urls(args)), found: [] }   // 瀏覽器類 MCP，含一次送多個動作的
}

// ============================================================
// 記錄
// ============================================================
// 說明文件與設定檔改了不必跑測試；沒有副檔名的無從判斷，不提
const NOT_CODE = /\.(mdx?|txt|rst|csv|tsv|json|jsonc|ya?ml|toml|lock|svg|png|jpe?g|gif|webp|ico|pdf|log|env|ini|conf)$/i
const isCode = (p: string) => !isTemp(p) && /[^/\\]\.\w+$/.test(p) && !NOT_CODE.test(p)

function hash(s: string): string {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0
  return `${h.toString(36)}.${s.length}`
}

export type Call = {
  name: string
  args: Record<string, unknown>
  result: unknown
  text: string       // 失敗時的訊息
  isError: boolean
  ms: number
  at: number         // 結束的時間
  facts?: BashFacts
}

export function record(log: UseLog, c: Call, ex: Config['ex']): void {
  const { name, args, facts } = c
  const isMcp = name.startsWith('mcp__')
  if (isMcp ? excluded(toolLabel(name), ex.mcp) : excluded(name, ex.tool)) return
  if (c.isError && isNotRun(c.text)) return   // 你拒絕或打斷的，沒有執行過
  const reason = c.isError ? cut(reasonOf(c.text), 160) : ''
  // grep 沒找到時結束碼是 1，不是出錯
  const isMiss = name === 'Bash' && reason === '結束碼 1' && (facts?.via ?? []).some(v => /^([ef]?grep|rg|ag)$/.test(v.cmd))
  const isError = c.isError && !isMiss
  const command = typeof args.command === 'string' ? args.command : ''
  const detail = detailOf(name, args)

  // 各工具的次數與失敗；Bash 以程式區分
  const key = isMcp ? `${toolLabel(name)} ${mcpTool(name)}`.trim()
    : name === 'Bash' ? `Bash ${facts?.progs[0] ?? facts?.via[0]?.cmd ?? ''}`.trim() : name
  let t = log.tally.find(x => x.key === key)
  if (!t) push(log.tally, t = { key, isMcp, calls: 0, errors: 0, reason: '', isLastError: false, ms: 0, inputs: [] }, MAX_TALLY)
  t.calls += 1
  t.ms += c.ms
  t.isLastError = isError
  if (isError) { t.errors += 1; t.reason = reason }
  const input = cut(detail, INPUT_CHARS)
  if (isMcp && input !== '' && t.inputs.length < MAX_INPUTS && !t.inputs.includes(input)) t.inputs.push(input)

  // 上網；瀏覽器類只記有打開網址的，點擊與捲動不算一次
  const by = webTools(name, facts)
  if (by.length > 0) {
    const { sites, found } = sitesOf(name, args, c.result, facts)
    if (!isMcp || sites.length > 0)
      push(log.visits, {
        by: by.join(' '), what: name === 'WebSearch' || name === 'WebFetch' ? input : '',
        sites: sites.slice(0, MAX_SITES), found: found.slice(0, MAX_SITES), more: Math.max(0, found.length - MAX_SITES), isError,
      }, MAX_VISITS)
  }

  // Read 讀了哪幾行：只讀一部分的要看得出來
  if (name === 'Read' && !isError && typeof args.file_path === 'string' && !isTemp(args.file_path)) {
    const path = args.file_path
    const r = (c.result as { file?: { startLine?: unknown; numLines?: unknown; totalLines?: unknown } } | undefined)?.file
    if (typeof r?.startLine === 'number' && typeof r.numLines === 'number' && typeof r.totalLines === 'number') {
      let p = log.parts.find(x => x.path === path)
      if (!p) push(log.parts, p = { path, total: 0, ranges: [] }, MAX_PARTS)
      p.total = r.totalLines
      p.ranges = mergeRanges([...p.ranges, [r.startLine, r.startLine + r.numLines - 1]])
    }
  }

  // 改了程式碼之後有沒有驗證
  const diff = (c.result as { bashEditDiff?: EditDiff } | null | undefined)?.bashEditDiff
  // 腳本改的檔案看的是實際變動，指令最後失敗也算（改完接著跑測試沒過）
  const byScript = [...(diff?.changedFiles ?? []), ...(diff?.createdFiles ?? []), ...(diff?.files ?? []).map(x => x.filePath)]
  const byTool = ['Edit', 'Write', 'NotebookEdit'].includes(name) ? [String(args.file_path ?? args.notebook_path ?? '')] : facts?.writes ?? []
  if (byScript.some(isCode) || (!isError && byTool.some(isCode))) log.codeAt = c.at
  const check = name === 'Bash' ? checkOf(command, facts) : undefined
  if (check) push(log.checks, { name: check, isError, at: c.at }, MAX_CHECKS)

  // 一模一樣的動作；比對完整內容，只存雜湊
  const isRead = name === 'Read'
  if (detail === '' && !isRead) return
  const h = hash(`${name}\n${name === 'Bash' ? command : isRead ? JSON.stringify([args.file_path, args.offset, args.limit]) : detail}`)
  const s = log.same.find(x => x.h === h)
  if (s) { s.n += 1; return }
  const what = name === 'Bash' ? String(args.description ?? detail) : isRead ? String(args.file_path).split(/[\\/]/).pop() ?? '' : detail
  push(log.same, { h, what: cut(`${toolLabel(name)}  ${what}`, 80), n: 1 }, MAX_SAME)
}

export function mergeRanges(list: [number, number][]): [number, number][] {
  const out: [number, number][] = []
  for (const [a, b] of [...list].sort((x, y) => x[0] - y[0])) {
    const last = out[out.length - 1]
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b)
    else out.push([a, b])
  }
  return out
}

// 存起來的只留有用的：沒重複的動作不必記
export const compactLog = (l: UseLog): UseLog => ({ ...l, same: l.same.filter(s => s.n >= REPEAT_MIN) })

export function mergeLog(a: UseLog, b: UseLog): UseLog {
  const tally = a.tally.map(t => ({ ...t }))
  for (const t of b.tally) {
    const m = tally.find(x => x.key === t.key)
    if (!m) { tally.push(t); continue }
    m.calls += t.calls
    m.errors += t.errors
    m.ms += t.ms
    m.reason = t.reason || m.reason
    m.isLastError = t.isLastError
    m.inputs = uniq([...m.inputs, ...t.inputs]).slice(0, MAX_INPUTS)
  }
  const parts = a.parts.map(p => ({ ...p }))
  for (const p of b.parts) {
    const m = parts.find(x => x.path === p.path)
    if (m) { m.total = p.total; m.ranges = mergeRanges([...m.ranges, ...p.ranges]) } else parts.push(p)
  }
  const same = a.same.map(s => ({ ...s }))
  for (const s of b.same) {
    const m = same.find(x => x.h === s.h)
    if (m) m.n += s.n; else same.push(s)
  }
  const codeAt = b.codeAt ?? a.codeAt
  return {
    visits: [...a.visits, ...b.visits].slice(-MAX_VISITS), checks: [...a.checks, ...b.checks].slice(-MAX_CHECKS),
    tally, parts, same, ...(codeAt === undefined ? {} : { codeAt }),
  }
}
