// 展開面板的內容：最近一輪動了哪些檔案、查了什麼、跑了什麼、哪裡出錯。純函式，畫面在 register.tsx。

import type { Config } from './config'
import { fmt } from './layout'
import { slowLevel, toolLabel, mcpTool } from './usage'
import { clockTime, curTurn, modelName, useLine } from './view'
import type { HistItem, Line, Turn, Use } from '../types'

export type Section = { key: string; title: string; count: number; isWarn: boolean; rows: Line[] }

type ToolItem = Extract<HistItem, { kind: 'tool' }>

// 專案內寫相對路徑，家目錄縮成 ~
export function shortPath(p: string, cwd: string, home: string): string {
  if (cwd && p === cwd) return '.'
  if (cwd && p.startsWith(`${cwd}/`)) return p.slice(cwd.length + 1)
  return home && p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p
}

// 增、改、刪、讀、查各一類；同一個檔案只列在最重要的那一類
export function fileRows(u: Use, C: Config, cwd: string, home: string): Line[] {
  const b = u.bash
  const isIn = (...lists: string[][]) => (p: string) => lists.some(l => l.includes(p))
  const uniq = (...lists: string[][]) => [...new Set(lists.flat())]
  const by = (p: string, isChange: boolean, isDir = false) => [
    ...(isChange ? [u.edit.includes(p) && 'Edit', u.write.includes(p) && 'Write'] : [u.read.includes(p) && !isDir && 'Read']),
    ...b.cmds.filter(c => (c.kind !== 'read') === isChange && (isDir ? c.dirs : c.files).includes(p)).map(c => c.name),
  ].filter(Boolean).join(' ')

  const news = uniq(u.created, b.news)
  const dels = b.dels.filter(p => !news.includes(p))
  const mods = uniq(u.edit, u.write, b.mods).filter(p => !isIn(news, dels)(p))
  const reads = uniq(u.read, b.reads).filter(p => !isIn(news, dels, mods)(p))
  const row = (mark: string, color: string, isChange: boolean, isDir = false) => (p: string): Line =>
    [[`${mark} `, color], [shortPath(p, cwd, home), C.main, 1], [`  ${by(p, isChange, isDir)}`, C.dim]]
  return [
    ...news.map(row('新增', C.ok, true)),
    ...mods.map(row('修改', C.warn, true)),
    ...dels.map(row('刪除', C.err, true)),
    ...reads.map(row('讀取', C.tool, false)),
    ...b.searches.map(row('查找', C.dim, false, true)),
  ]
}

export function panelSections(t: Turn | null, C: Config, cwd: string, home: string, now: number): Section[] {
  if (t === null) return []
  const tools = curTurn(t.hist).filter((h): h is ToolItem => h.kind === 'tool')
  const mark = (h: ToolItem): Line => [[h.isError ? '✘ ' : '✔ ', h.isError ? C.err : C.ok]]
  const time = (h: ToolItem): Line => {
    const level = slowLevel(h.slow, h.ms, C.slow)
    return [[`  ${fmt(h.ms)}`, level === 2 ? C.err : level === 1 ? C.warn : C.dim]]
  }
  const sections: Section[] = []
  const put = (key: string, title: string, rows: Line[], count = rows.length, isWarn = false) => {
    if (count > 0) sections.push({ key, title, count, isWarn, rows })
  }

  // 有問題的放最前面
  const failed = tools.filter(h => h.isError)
  put('fail', '失敗', failed.flatMap((h): Line[] => [
    [...mark(h), [`${toolLabel(h.name)}  `, C.tool], [h.param, C.main, 1], ...time(h)],
    ...(h.why ? [[['   ', C.dim], [h.why, C.err, 1]] as Line] : []),
  ]), failed.length, true)
  const slow = tools.filter(h => slowLevel(h.slow, h.ms, C.slow) > 0)
  put('slow', '耗時較久', slow.map((h): Line => [...mark(h), [`${toolLabel(h.name)}  `, C.tool], [h.param, C.main, 1], ...time(h)]), slow.length, true)

  put('files', '檔案', fileRows(t.use, C, cwd, home))

  const web = tools.filter(h => (h.web?.length ?? 0) > 0)
  put('web', 'Web', web.map((h): Line => [...mark(h), [`${h.web!.join(' ')}  `, C.tool], [h.detail || h.param, C.main, 1], ...time(h)]))

  // 每個指令兩列：說明與指令本身。腳本跑了什麼也在這裡看
  const runs = tools.filter(h => h.name === 'Bash')
  put('run', 'Cmd', runs.flatMap((h): Line[] => [
    [...mark(h), [h.param, C.main, 1], ...time(h)],
    ...(h.detail && h.detail !== h.param ? [[['   $ ', C.dim], [h.detail, C.dim, 1]] as Line] : []),
  ]), runs.length)

  const ext = tools.filter(h => h.name === 'Skill' || (h.name.startsWith('mcp__') && !h.web?.length))
  put('ext', 'Skills / MCPs', ext.map((h): Line => [
    ...mark(h),
    [h.name === 'Skill' ? `${h.param}  ` : `${toolLabel(h.name)} ${mcpTool(h.name)}  `, C.tool],
    [h.detail ?? '', C.main, 1], ...time(h),
  ]))

  put('agents', '子代理', t.agents.flatMap((a): Line[] => {
    const isLive = a.endedAt === undefined
    const icon = isLive ? '● ' : a.status === 'failed' || a.status === 'stopped' ? '✘ ' : '✔ '
    const use = useLine(a.use, C)
    return [
      [[icon, isLive ? C.spin : icon === '✘ ' ? C.err : C.ok], [`${a.type}  `, C.tool], [a.desc, C.main, 1],
        [`${a.model ? `  ${modelName(a.model)}` : ''}  ${fmt((a.endedAt ?? now) - a.start)}`, C.dim]],
      ...(a.isOpaque ? [[['   在別處執行，紀錄不完整', C.warn]] as Line] : use.length > 0 ? [[[' ', C.dim], ...use] as Line] : []),
      ...fileRows(a.use, C, cwd, home).map((l): Line => [['   ', C.dim], ...l]),
    ]
  }), t.agents.length)

  put('bg', '背景任務', t.bg.map((b): Line => [['⧗ ', C.spin], [b.name, C.main, 1], [`  ${clockTime(b.start)} 開始`, C.dim]]))
  return sections
}

// 沒動過的區塊用預設：檔案與失敗展開，其餘收合
export const isOpen = (open: Record<string, boolean>, key: string) => open[key] ?? (key === 'files' || key === 'fail')
