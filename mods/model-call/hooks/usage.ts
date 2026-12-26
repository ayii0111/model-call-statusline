// 本輪用了什麼、哪裡失敗、什麼算太久。全是純函式，方便單獨測試。

import type { BashFacts } from './bash-parse'
import type { Fails, SlowKind, Use } from '../types'

export const emptyUse = (): Use => ({
  edit: [], write: [], read: [], web: [], others: [], mcp: [], skill: [], agent: [],
  bash: { calls: 0, acts: [], searches: [], hosts: [], reads: [], news: [], mods: [], dels: [] },
})

export const add = (list: string[], v: string) => { if (v !== '' && !list.includes(v)) list.push(v) }
const drop = (list: string[], v: string) => { const i = list.indexOf(v); if (i >= 0) list.splice(i, 1) }

// 這次呼叫用什麼上網查資料；空陣列 = 沒有。
// Bash 直接寫程式名（curl），不加 Bash 前綴。git push、npm install 這類只是連網，不算查資料。
export function webTools(name: string, f?: BashFacts): string[] {
  if (name === 'WebSearch' || name === 'WebFetch') return [name]
  if (name === 'Bash') return f?.webs ?? []
  if (name.startsWith('mcp__') && /chrome|browser/i.test(name.split('__')[1] ?? '')) return [name.split('__')[1]!]
  return []
}

// 暫存區的檔案不計：多半是模型自己的中間產物，混進來會蓋掉真正動到的檔案
export const isTemp = (p: string) => /^(\/private)?\/(tmp|var\/folders)\/|[\\/]AppData[\\/]Local[\\/]Temp[\\/]/i.test(p)

// ============================================================
// Bash 改了哪些檔
//   before / after：指令文字裡要寫入的檔案，執行前後在不在（查不到就不列）
//   diff：Claude Code 附在結果裡的實際變動，連腳本改的都有，但不是每次都附
// ============================================================
export type EditDiff = {
  files?: { filePath: string; created?: true; deleted?: true }[]
  changedFiles?: string[]
  createdFiles?: string[]
  deletedFiles?: string[]
}

export function addBash(u: Use, f: BashFacts, before: Map<string, boolean>, after: Map<string, boolean>, diff: EditDiff | undefined, isError: boolean): void {
  const b = u.bash
  const created = (p: string) => { if (isTemp(p)) return; drop(b.dels, p); drop(b.mods, p); add(b.news, p) }
  const changed = (p: string) => { if (!isTemp(p) && !b.news.includes(p)) add(b.mods, p) }
  const deleted = (p: string) => {
    if (isTemp(p)) return
    // 本輪自己新增又刪掉的，等於沒發生
    if (b.news.includes(p)) { drop(b.news, p); return }
    drop(b.mods, p)
    add(b.dels, p)
  }
  if (!isError) for (const p of f.reads) if (!isTemp(p)) add(b.reads, p)
  // 搜尋沒找到也會回報失敗（grep 結束碼 1），但確實查過了
  for (const p of f.searches) if (!isTemp(p)) add(b.searches, p)
  for (const p of f.writes) {
    if (before.get(p) === false && after.get(p) === true) created(p)
    else if (before.get(p) === true && after.get(p) === true && !isError) changed(p)
  }
  for (const p of f.deletes) if (before.get(p) === true && after.get(p) === false) deleted(p)
  if (!diff) return
  const news = new Set([...(diff.createdFiles ?? []), ...(diff.files ?? []).filter(x => x.created).map(x => x.filePath)])
  const dels = new Set([...(diff.deletedFiles ?? []), ...(diff.files ?? []).filter(x => x.deleted).map(x => x.filePath)])
  for (const p of news) created(p)
  for (const p of dels) deleted(p)
  for (const p of [...(diff.changedFiles ?? []), ...(diff.files ?? []).map(x => x.filePath)])
    if (!news.has(p) && !dels.has(p)) changed(p)
}

// ============================================================
// 失敗
// ============================================================
// 用戶拒絕、或被新訊息打斷而沒執行的，不是失敗
const NOT_RUN = /^(<tool_use_error>)?\s*(This call has not run|The user doesn't want to|\[Request interrupted)/
const TELLING = /error|fail|not found|no such|denied|refused|cannot|can't|unable|already in use|timed? ?out|invalid|錯誤|失敗|無法|找不到|拒絕/i

export const isNotRun = (text: string) => NOT_RUN.test(text)

// 從錯誤訊息挑一行最能說明原因的
export function reasonOf(text: string): string {
  const lines = text.replace(/<\/?tool_use_error>/g, '').split('\n').map(l => l.trim()).filter(l => l !== '')
  const code = /^Exit code (\d+)$/.exec(lines[0] ?? '')
  const rest = code ? lines.slice(1) : lines
  return rest.find(l => TELLING.test(l)) ?? (code ? rest[rest.length - 1] : rest[0]) ?? (code ? `結束碼 ${code[1]}` : '')
}

// Bash 以程式區分：docker 失敗與 git 失敗分開算
export const failKey = (name: string, f?: BashFacts) => (f?.progs[0] !== undefined ? `${name} ${f.progs[0]}` : name)

export function markResult(fails: Fails, key: string, isError: boolean, text: string): void {
  if (isError && isNotRun(text)) return
  const i = fails.streaks.findIndex(s => s.key === key)
  const old = i >= 0 ? fails.streaks.splice(i, 1)[0] : undefined
  if (!isError) return
  fails.total += 1
  // 最近失敗的排在最後
  fails.streaks.push({ key, count: (old?.count ?? 0) + 1, reason: reasonOf(text).slice(0, 200) })
}

// ============================================================
// 超時
// ============================================================
// 本來就在等用戶的工具，不判斷超時
export const ASKS_USER = ['AskUserQuestion', 'ExitPlanMode']

export function slowKind(name: string, f?: BashFacts): SlowKind | undefined {
  if (ASKS_USER.includes(name)) return undefined
  if (name === 'Bash' && f) {
    if (f.isOpaque) return 'run'
    if (f.isOnline) return f.progs.every(p => p === 'curl' || p === 'wget') ? 'web' : 'run'
    return f.progs.length === 0 && f.reads.length + f.searches.length > 0 ? 'search' : 'run'
  }
  if (['Read', 'Grep', 'Glob'].includes(name)) return 'search'
  if (['Edit', 'Write', 'NotebookEdit'].includes(name)) return 'edit'
  if (name === 'WebSearch' || name === 'WebFetch') return 'web'
  if (name === 'Agent' || name === 'Task') return 'agent'
  if (name.startsWith('mcp__')) return /chrome|browser|computer/i.test(name) ? 'browser' : 'web'
  return 'run'
}

// 0 正常、1 變黃、2 變紅
export function slowLevel(kind: SlowKind | undefined, ms: number, limits: Record<SlowKind, [number, number]>): 0 | 1 | 2 {
  if (kind === undefined) return 0
  const [warn, bad] = limits[kind]
  return ms >= bad * 1000 ? 2 : ms >= warn * 1000 ? 1 : 0
}
