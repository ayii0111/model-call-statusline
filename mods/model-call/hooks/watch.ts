// 腳本改了哪些檔：python3、node 內部做的事從指令上看不到，Claude Code 也不是每次都附變動清單。
// 執行前後各看一次檔案的修改時間，有變的就是這個指令改的。
// 只看「本輪碰過的」與「指令裡提到的」，不掃整個專案。

import { isTemp } from './usage'
import type { BashFacts } from './bash-parse'
import type { EditDiff } from './usage'
import type { Use } from '../types'

const MAX_WATCH = 60

// 指令文字（含 heredoc 裡的腳本）中看起來像檔案的字
export function mentioned(command: string, cwd: string, home: string): string[] {
  const out = new Set<string>()
  for (const m of command.matchAll(/(?<![\w/.@~-])((?:~\/|\.{1,2}\/|\/)?(?:[\w@.-]+\/)*[\w@-][\w@.-]*\.[A-Za-z]\w{0,7})(?![\w/])/g)) {
    let p = m[1]!
    if (p.startsWith('~/')) p = home + p.slice(1)
    else if (!p.startsWith('/')) p = `${cwd}/${p}`
    const parts: string[] = []
    for (const x of p.split('/')) {
      if (x === '..') parts.pop()
      else if (x !== '.' && x !== '') parts.push(x)
    }
    // Windows 的路徑以磁碟代號開頭，沒有前面的斜線
    out.add(`${p.startsWith('/') ? '/' : ''}${parts.join('/')}`)
  }
  return [...out]
}

// 要留意的檔案；行為從指令上就看得出來的不必
export function toWatch(command: string, f: BashFacts, u: Use | undefined, cwd: string, home: string): string[] {
  if (!f.isOpaque) return []
  const known = u ? [...u.edit, ...u.write, ...u.bash.news, ...u.bash.mods, ...u.read, ...u.bash.reads] : []
  return [...new Set([...mentioned(command, cwd, home), ...known])].filter(p => !isTemp(p)).slice(0, MAX_WATCH)
}

// 修改時間；不在的是 null，查不到（被拒絕等）的不列
export type Times = Map<string, number | null>

export function changesOf(before: Times, after: Times): EditDiff {
  const d: Required<Pick<EditDiff, 'changedFiles' | 'createdFiles' | 'deletedFiles'>> = { changedFiles: [], createdFiles: [], deletedFiles: [] }
  for (const [p, old] of before) {
    const now = after.get(p)
    if (now === undefined || now === old) continue
    if (old === null) d.createdFiles.push(p)
    else if (now === null) d.deletedFiles.push(p)
    else d.changedFiles.push(p)
  }
  return d
}

// 這個 Bash 有沒有更動檔案，暫存區的不算
export function hasEdits(result: unknown, f: BashFacts | undefined): boolean {
  const d = (typeof result === 'object' && result !== null ? (result as { bashEditDiff?: EditDiff }).bashEditDiff : undefined) ?? {}
  return [...(f?.writes ?? []), ...(f?.deletes ?? []), ...(d.changedFiles ?? []), ...(d.createdFiles ?? []), ...(d.deletedFiles ?? []), ...(d.files ?? []).map(x => x.filePath)].some(p => !isTemp(p))
}

// 併進工具結果，後面就跟 Claude Code 自己附的清單同樣處理
export function withChanges(result: unknown, found: EditDiff): unknown {
  const rec = typeof result === 'object' && result !== null ? (result as { bashEditDiff?: EditDiff }) : {}
  const own = rec.bashEditDiff ?? {}
  const both = (k: 'changedFiles' | 'createdFiles' | 'deletedFiles') => [...new Set([...(own[k] ?? []), ...(found[k] ?? [])])]
  return { ...rec, bashEditDiff: { ...own, changedFiles: both('changedFiles'), createdFiles: both('createdFiles'), deletedFiles: both('deletedFiles') } }
}
