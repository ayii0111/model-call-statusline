// 組出要顯示的各列。狀態列與 /calls 共用紀錄列的排版。
//
//   ⏵⏵ model-call  Files: Read[cat×4檔 grep×2處] Edit×3檔[sed -i×1檔] │ Web: curl │ Cmd: git  ← 本輪累計
//   ● Bash  啟動資料庫容器  ·  48s                                                             ← 當前步驟
//   ✘ Bash docker 連續失敗 3 次：port already in use                                           ← 需要注意的事

import type { Config } from './config'
import { dwidth, fmt, kchars, table, truncw } from './layout'
import { ASKS_USER, slowLevel, toolLabel } from './usage'
import type { CmdKind, HistItem, Line, SlowKind, Turn, Use, View } from '../types'

export const DIFF_TOOLS = ['Edit', 'Write']
// 不到這麼久的步驟只計入累計列，不單獨顯示，避免一閃而過
const MIN_SHOW_MS = 1000
// 跑完的工具至少留這麼久，才讓給下一個步驟
const DWELL_MS = 3000

// claude-opus-5-6[1m] → opus-5-6
export const modelName = (m: string) => m.replace(/^.*claude-/, '').replace(/\[.*$/, '').replace(/-\d{8}$/, '')
export const clockTime = (at: number) => {
  const d = new Date(at)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

// ============================================================
// 累計列
// ============================================================
// 工具名與檔案數之間的記號；後面一律帶「檔」，不會誤看成次數
const TIMES = '×'
// 查找檔案的內建工具，歸在檔案區塊
const FINDERS = ['Grep', 'Glob']
// 也是跑終端指令的內建工具，與 Bash 的程式同列在 Cmd
const SHELLS = ['PowerShell']
// ccActs 不列的內建工具：用戶當下已看到，或只是模型自己的準備與待辦，結束後不留下影響
const QUIET = [...ASKS_USER, 'EnterPlanMode', 'ToolSearch', 'TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList', 'TodoWrite']
// ccActs 的顯示名稱；沒列到的（Claude Code 日後新增的）顯示原名，才不會默默漏掉
const ACT_NAMES = new Map([
  ['CronCreate', '建立排程'], ['CronDelete', '刪除排程'], ['ScheduleWakeup', '排定喚醒'], ['RemoteTrigger', '雲端排程'],
  ['EnterWorktree', '切換 worktree'], ['ExitWorktree', '離開 worktree'], ['SendMessage', '傳訊給 agent'], ['TaskStop', '停止背景任務'],
])

function few(items: string[], max: number): string[] {
  return items.length <= max ? items : [...items.slice(0, max), `+${items.length - max}`]
}

// 只有名稱的集中在前、帶括號的在後，讀起來才不會一長一短地跳。
// 放不下時先收掉只有名稱的：帶動作的才是真的改了東西
function plainFirst(items: string[], max: number): string[] {
  const acts = items.filter(x => x.includes('(')).slice(0, max)
  const plain = items.filter(x => !x.includes('(')).slice(0, max - acts.length)
  const hidden = items.length - acts.length - plain.length
  return [...plain, ...acts, ...(hidden > 0 ? [`+${hidden}`] : [])]
}

// 同一個程式只出現一次，動作收在括號裡：git(commit push) docker(up)
export function groupActs(acts: string[], web: string[]): string[] {
  const by = new Map<string, string[]>()
  for (const a of acts) {
    const [prog = '', ...rest] = a.split(' ')
    if (web.includes(prog)) continue
    const list = by.get(prog) ?? []
    if (rest.length > 0) list.push(rest.join(' '))
    by.set(prog, list)
  }
  return [...by].map(([prog, list]) => (list.length > 0 ? `${prog}(${few(list, 4).join(' ')})` : prog))
}

export function headLine(t: Turn | null, C: Config, now = 0): Line {
  // 名稱固定顯示，不為了省空間拿掉
  const name: Line = [['⏵⏵ model-call', C.prefix]]
  // 新的 session、還沒有任何一輪：補上 -，與 Files: 標籤同色
  const none: Line = [...name, ['  ', C.dim], ['-', C.dim]]
  if (t === null) return none
  const use = useLine(t.use, C)
  // 結束了卻沒有內容：答完的寫明這次沒有另外查；還沒答完就中斷的不算回覆。
  // 不寫根據是什麼（訓練資料或對話內容），mod 分不出來
  if (use.length === 0 && !t.isRunning)
    return t.isAborted ? none : [...name, ['  ', C.dim], ['直接回覆', C.palette[0] ?? C.tool], ['(未額外查詢)', C.dim]]
  // 剛送出、還沒有內容：每秒 . .. ... 循環，看得出有在跑
  if (use.length === 0 && t.isRunning) use.push(['  ', C.dim], ['.'.repeat(Math.max(0, Math.floor((now - t.startedAt) / 1000)) % 3 + 1), C.dim])
  return [...name, ...use]
}

// 執行中的子代理：另列一列，不與主線混算。多個同時在跑時顯示最近有動作的那個
export function agentLine(t: Turn | null, C: Config, now: number): Line | null {
  const live = (t?.agents ?? []).filter(a => a.endedAt === undefined).sort((x, y) => y.lastEventAt - x.lastEventAt)
  const a = live[0]
  if (!t || !a) return null
  const line: Line = [['🤖 ', C.dim], [a.type, C.tool]]
  // 與主線的模型不同才標
  if (a.model && t.model && modelName(a.model) !== modelName(t.model)) line.push([`(${modelName(a.model)})`, C.dim])
  if (live.length > 1) line.push([` +${live.length - 1}`, C.dim])
  // 閒置時不會每秒更新，改寫開始的時間
  line.push([t.isRunning ? ` ${fmt(now - a.start)}` : ` ${clockTime(a.start)} 開始`, C.dim])
  if (a.isOpaque) return [...line, ['  在別處執行，紀錄不完整', C.warn]]
  const use = useLine(a.use, C)
  return use.length > 0 ? [...line, ...use] : [...line, ['  ', C.dim], [a.desc, C.main, 1]]
}

// 用了什麼，分區塊
export function useLine(u: Use, C: Config): Line {
  const line: Line = []
  const b = u.bash
  const groups: Line[] = []
  // 區塊顏色依「實際出現的順序」由前往後取，不綁定類別，相鄰的區塊才會用到色盤裡相鄰的顏色。
  // 名稱用區塊的顏色，標籤與數字一律暗灰，不搶區塊的顏色。
  const nextColor = () => C.palette[groups.length % Math.max(1, C.palette.length)] ?? C.tool

  // 本地檔案：分讀取、新增、修改、刪除四類，同類的 Bash 指令收在方括號裡。
  // 括號外是內建工具動到的檔案數，括號內是各指令的（同一檔只算一次）。
  const files: Line = []
  const fileColor = nextColor()
  type Cmd = Use['bash']['cmds'][number]
  // 檔案數與目錄數：grep×2檔3處；路徑展不開時只有指令名
  const amount = (c: Cmd) => (c.files.length > 0 ? `${c.files.length}檔` : '') + (c.dirs.length > 0 ? `${c.dirs.length}處` : '')
  const group = (label: string, n: number, kind: CmdKind, max = Infinity, tools: string[] = []) => {
    const inner = [...tools.map(name => ({ name, count: '' })), ...b.cmds.filter(c => c.kind === kind).map(c => ({ name: c.name, count: amount(c) }))]
    if (n === 0 && inner.length === 0) return
    files.push([files.length === 0 ? 'Files: ' : ' ', C.dim], [label, fileColor])
    if (n > 0) files.push([`${TIMES}${n}檔`, C.dim])
    if (inner.length === 0) return
    files.push(['[', C.dim])
    inner.slice(0, max).forEach((x, i) => {
      if (i > 0) files.push([' ', C.dim])
      files.push([x.name, fileColor])
      if (x.count !== '') files.push([`${TIMES}${x.count}`, C.dim])
    })
    files.push([inner.length > max ? ` +${inner.length - max}]` : ']', C.dim])
  }
  // 次序固定：先讀才寫是正常流程，有沒有讀檔也最重要，所以讀取放第一；刪除放最後。
  // 讀取的括號內最多 4 個，會更動檔案的全部列出
  group('Read', u.read.length, 'read', 4, u.others.filter(x => FINDERS.includes(x)))
  group('Write', u.write.length, 'write')
  group('Edit', u.edit.length, 'edit')
  group('Delete', 0, 'delete')
  if (files.length > 0) groups.push(files)

  // 上網依第一次使用的順序排列；沒有就整區不顯示
  const acts = u.others.filter(x => ![...FINDERS, ...SHELLS, ...QUIET].includes(x)).map(x => ACT_NAMES.get(x) ?? x)
  const rest: [string, string[]][] = [
    ['Web: ', u.web],
    ['Cmd: ', plainFirst([...groupActs(b.acts, u.web), ...u.others.filter(x => SHELLS.includes(x))], 5)],
    ['Skills: ', u.skill], ['MCPs: ', groupActs(u.mcp, [])], ['Agents: ', u.agent], ['ccActs: ', few(acts, 5)],
  ]
  for (const [label, items] of rest) {
    if (items.length === 0) continue
    // 與檔案區塊同樣明暗交錯：名稱用區塊的顏色，括號裡的動作與 +N 用暗灰，才分得出一個一個的程式
    const color = nextColor()
    const g: Line = [[label, C.dim]]
    items.forEach((x, i) => {
      // 相鄰的名稱同色，只隔空白會看成一個詞（claude uv），所以加逗號
      if (i > 0) g.push([x.startsWith('+') ? ' ' : ', ', C.dim])
      const at = x.startsWith('+') ? 0 : x.indexOf('(')
      if (at !== 0) g.push([at < 0 ? x : x.slice(0, at), color])
      if (at >= 0) g.push([x.slice(at), C.dim])
    })
    groups.push(g)
  }
  // 整輪只跑了腳本：至少說明有執行東西，不要看起來像什麼都沒做
  if (groups.length === 0 && b.calls > 0) groups.push([['Cmd: ', C.dim], ['script', nextColor()]])
  groups.forEach((g, i) => {
    line.push(i > 0 ? [' │ ', C.sep] : ['  ', C.dim])
    line.push(...g)
  })
  return line
}

// ============================================================
// 當前步驟：決定要顯示哪一個
//
// 規則：不到 1 秒的不顯示；跑完的工具至少留 3 秒；等你核准的立刻顯示。
// 狀態（Row）由呼叫的一方保存，每次更新時把上一次的傳進來。
// ============================================================
export type Row = {
  key: string
  state: 'live' | 'wait' | 'done'
  kind: 'tool' | 'gen' | 'think' | 'reply'
  name: string
  param: string
  attr: string
  ms: number
  doneAt: number
  size?: string
  model?: string   // 思考用的模型與深度
  isError?: boolean
  slow?: SlowKind
  add?: number
  del?: number
}

export const curTurn =(hist: HistItem[]) => {
  let i = hist.length - 1
  while (i >= 0 && hist[i]!.kind !== 'divider') i--
  return hist.slice(i + 1)
}

function doneRow(h: Extract<HistItem, { kind: 'tool' }>, now: number): Row {
  return { key: `t:${h.id ?? h.at}`, state: 'done', kind: 'tool', name: h.name, param: h.param, attr: h.attr, ms: h.ms, doneAt: now, isError: h.isError, slow: h.slow, add: h.add, del: h.del }
}

function candidate(t: Turn, now: number): Row | null {
  const blank = { name: '', param: '', attr: '', doneAt: 0 }
  // 等核准的優先：要用戶動作才會繼續
  const r = t.running.find(x => x.waitingSince !== undefined) ?? t.running[0]
  if (r) {
    const isWaiting = r.waitingSince !== undefined
    const ms = now - (r.waitingSince ?? r.execAt ?? r.start)
    if (!isWaiting && ms < MIN_SHOW_MS) return null
    return { key: `t:${r.id}`, state: isWaiting ? 'wait' : 'live', kind: 'tool', name: r.name, param: r.param, attr: r.attr, ms, doneAt: 0, slow: r.slow }
  }
  const l = t.live
  if (!l || now - l.since < MIN_SHOW_MS) return null
  const ms = now - l.since
  if (l.phase === 'tool') {
    const size = l.lines !== undefined ? `${l.lines} 行` : `${kchars(l.chars)} 字`
    return { ...blank, key: `t:${l.id ?? l.since}`, state: 'live', kind: 'gen', name: l.name ?? '', param: l.param ?? '', attr: t.attr, ms, size }
  }
  if (l.phase === 'text') return { ...blank, key: `r:${l.since}`, state: 'live', kind: 'reply', ms, size: `${kchars(l.chars)} 字` }
  return { ...blank, key: `k:${l.since}`, state: 'live', kind: 'think', ms, slow: 'think',
    model: t.model ? [modelName(t.model), t.effort].filter(Boolean).join(' ') : undefined }
}

// 顯示中的那一步結束了：工具換成結果，其餘停在最後的秒數。還在跑的（同時跑好幾個）繼續讀秒
function settle(r: Row, t: Turn, now: number): Row {
  if (r.state === 'done') return r
  const h = curTurn(t.hist).find(x => x.kind === 'tool' && `t:${x.id}` === r.key)
  if (h?.kind === 'tool') return doneRow(h, now)
  const x = t.running.find(x => `t:${x.id}` === r.key)
  return x ? { ...r, ms: now - (x.waitingSince ?? x.execAt ?? x.start) } : { ...r, state: 'done', doneAt: now }
}

// 兩列：cur 是當前步驟，old 是它前一個顯示過的步驟，排在上面
export type Rows = { old: Row | null; cur: Row | null }

export function pickRows(prev: Rows, t: Turn | null, now: number): Rows {
  const cur = pickRow(prev.cur, t, now)
  // 收工後只留一列：接著要輸入下一個指令，狀態列太高會擠掉上面的回覆
  if (t === null || cur === null || !t.isRunning) return { old: null, cur }
  let old = prev.old
  // 連續兩次思考（中間的工具太短沒顯示）時，前一次思考不往上移，留著更早的動作才有資訊
  if (prev.cur && prev.cur.key !== cur.key && !(prev.cur.kind === 'think' && cur.kind === 'think')) old = prev.cur
  if (old) old = settle(old, t, now)
  // 上一輪的動作不留到這一輪
  if (old && (old.key === cur.key || (old.state === 'done' && old.doneAt < t.startedAt))) old = null
  return { old, cur }
}

export function pickRow(prev: Row | null, t: Turn | null, now: number): Row | null {
  if (t === null) return null
  const items = curTurn(t.hist)
  if (!t.isRunning) {
    // 收工後固定顯示最後一次工具；整輪沒有工具就不佔位置
    const last = [...items].reverse().find(h => h.kind === 'tool')
    return last?.kind === 'tool' ? doneRow(last, now) : null
  }
  const c = candidate(t, now)
  const cur = prev && prev.key !== c?.key ? settle(prev, t, now) : prev
  if (!c) return cur
  if (!cur || c.key === cur.key || c.state === 'wait') return c
  const isHeld = cur.kind === 'tool' && cur.state === 'done' && now - cur.doneAt < DWELL_MS
  return isHeld ? cur : c
}

export function rowLine(r: Row, C: Config, now: number): Line {
  const isLive = r.state !== 'done'
  const blink = Math.floor(now / 1000) % 2 === 0 ? '●' : ' '
  const mark = isLive ? blink : r.isError ? '✘' : r.kind === 'tool' ? '✔' : r.kind === 'reply' ? '✎' : '✻'
  const markC = isLive ? C.spin : r.isError ? C.err : r.kind === 'tool' ? C.ok : C.spin
  const level = r.state === 'wait' ? 0 : slowLevel(r.slow, r.ms, C.slow)
  const timeC = level === 2 ? C.err : level === 1 ? C.warn : C.dim
  const line: Line = [[mark, markC], [' ', C.dim]]
  const label = r.kind === 'think' ? (isLive ? '思考中' : '思考') : r.kind === 'reply' ? (isLive ? '回覆中' : '回覆') : ''
  if (label) {
    line.push([label, C.tool])
    if (r.model) line.push([`  ${r.model}`, C.dim])
  } else {
    if (r.state === 'wait') line.push(['等你核准', C.warn], [' ▸ ', C.sep])
    else if (isLive && ASKS_USER.includes(r.name)) line.push(['等你回答', C.warn], [' ▸ ', C.sep])
    else if (r.attr) line.push([r.attr.split(':').pop() ?? r.attr, C.dim], [' ▸ ', C.sep])
    line.push([toolLabel(r.name), C.tool])
    const param = C.maxlen > 0 ? truncw(r.param, C.maxlen) : r.param
    if (param) line.push(['  ', C.dim], [param, C.main, 1])
    if (r.add !== undefined || r.del !== undefined)
      line.push(['  ', C.dim], [`+${r.add ?? 0}`, C.ok], [' ', C.dim], [`−${r.del ?? 0}`, C.err])
  }
  if (r.size && isLive) line.push(['  ·  ', C.sep], [r.kind === 'gen' ? `生成中 ${r.size}` : r.size, C.dim])
  line.push(['  ·  ', C.sep], [fmt(r.ms), timeC])
  return line
}

// ============================================================
// 需要注意的事：連續失敗優先，其次嚴重超時；留到這一輪結束後、下一輪開始前
// ============================================================
// 還在跑的背景任務。閒置時也會留著，所以寫開始的時間，不讀秒
export function bgLine(t: Turn | null, C: Config): Line | null {
  const last = t?.bg[t.bg.length - 1]
  if (!t || !last) return null
  return [['⧗ ', C.spin], [`背景 ${t.bg.length}`, C.tool], ['  ', C.dim], [last.name, C.main, 1], ['  ·  ', C.sep], [`${clockTime(last.start)} 開始`, C.dim]]
}

export function alertLine(t: Turn | null, C: Config): Line | null {
  if (t === null) return null
  if (t.blocked) return [['⛔ ', C.err], [toolLabel(t.blocked.name), C.err], [' 被 hook 擋下：', C.err], [t.blocked.reason, C.main, 1]]
  const s = [...t.fails.streaks].reverse().find(x => x.count >= 2)
  if (s) {
    const line: Line = [['✘ ', C.err], [s.key, C.err], [` 連續失敗 ${s.count} 次`, C.err]]
    if (s.reason) line.push(['：', C.dim], [s.reason, C.main, 1])
    return line
  }
  if (!t.slowest) return null
  const line: Line = [['⚠ ', C.warn], [toolLabel(t.slowest.name), C.tool]]
  if (t.slowest.param) line.push(['  ', C.dim], [t.slowest.param, C.main, 1])
  return [...line, [' 耗時異常 ', C.warn], [fmt(t.slowest.ms), C.err]]
}

export function buildView(t: Turn | null, { old, cur: row }: Rows, C: Config, isExpanded: boolean, now: number): View {
  let past: Line[] = []
  if (isExpanded && t !== null) {
    const { merged } = foldMerge([curTurn(t.hist)])
    past = merged.filter(h => !(h.kind === 'tool' && row?.key === `t:${h.id}`)).slice(-C.histLines).map(h => recordLine(h, C))
  }
  // 提醒與背景任務共用最後一列；兩者都有時，背景只寫數量
  const warn = alertLine(t, C)
  const alert: Line | null = warn && t && t.bg.length > 0 ? [...warn, [`  ⧗ 背景 ${t.bg.length}`, C.dim]] : warn ?? bgLine(t, C)
  const draw = (r: Row | null) => (r && C.showInflight ? rowLine(r, C, now) : null)
  // 展開歷史時，前一個動作已經在歷史裡
  return { head: headLine(t, C, now), past, agent: agentLine(t, C, now), old: isExpanded ? null : draw(old), row: draw(row), alert }
}

// 第一列放不下時折成兩列：盡量填滿第一列，在最後一個放得下的項目後面折。
// 一個項目不拆開：git(push commit) 整個留在同一列，標籤也跟著後面的項目走。
// 第二列對齊名稱後面，還是放不下就由排版截斷。
export function splitHead(l: Line, cols: number): Line[] {
  let width = 0, at = -1
  l.forEach(([text], i) => {
    // 項目之間的間隔都是獨立的一段；逗號留在第一列的行尾，要算進寬度
    const isGap = text === ' │ ' || text === ' ' || text === ', '
    if (i > 1 && isGap && width + (text === ', ' ? 1 : 0) <= cols) at = i
    width += dwidth(text)
  })
  if (width <= cols || at < 0) return [l]
  const [gap, color] = l[at]!
  const first: Line = gap === ', ' ? [...l.slice(0, at), [',', color]] : l.slice(0, at)
  const indent = dwidth(l[0]![0]) + 2
  return [first, [[' '.repeat(indent), color], ...l.slice(at + 1)]]
}

// 依可用列數取捨，由上到下排好。
// 放不下時依序捨：歷史、前一個動作、第一列的折行、子代理、提醒、當前步驟
export function stackView(v: View, room: number, cols = Infinity): Line[] {
  if (room < 1) return []
  const row = room >= 2 ? v.row : null
  const alert = room >= (row ? 3 : 2) ? v.alert : null
  let left = room - 1 - (row ? 1 : 0) - (alert ? 1 : 0)
  const agent = left > 0 ? v.agent : null
  if (agent) left--
  const head = left > 0 ? splitHead(v.head, cols) : [v.head]
  left -= head.length - 1
  const old = left > 0 ? v.old : null
  if (old) left--
  return [...head, ...(left > 0 ? v.past.slice(-left) : []), ...(agent ? [agent] : []), ...(old ? [old] : []), ...(row ? [row] : []), ...(alert ? [alert] : [])]
}

// ============================================================
// 紀錄列（/calls 與展開時）
// ============================================================
type Item = Exclude<HistItem, { kind: 'divider' }>
export type Merged = Item & { count: number; think: number }

// 依分隔線切成一輪一輪，舊的在前；at = 這一輪開始的時間（分隔線的時間）。
export function splitTurns(hist: HistItem[]): { at: number; items: Item[] }[] {
  const all = [...hist].sort((x, y) => x.at - y.at)
  const turns: { at: number; items: Item[] }[] = [{ at: all[0]?.at ?? 0, items: [] }]
  for (const h of all) {
    if (h.kind === 'divider') turns.push({ at: h.at, items: [] })
    else turns[turns.length - 1]!.items.push(h)
  }
  return turns
}

// 思考後面接著工具或回覆：秒數併進下一行，不另佔一列；沒接在思考後面的回覆不畫。
// 同一輪裡對同一個檔案的 Edit / Write 合併成一行，次數、增刪行數、耗時加總。
export function foldMerge(segs: HistItem[][]): { merged: Merged[] } {
  const merged: Merged[] = []
  for (const seg of segs) {
    const byFile = new Map<string, Merged>()
    let carry: Extract<HistItem, { kind: 'think' }> | null = null
    for (const h of seg) {
      if (h.kind === 'divider') continue
      if (h.kind === 'think') {
        if (carry) merged.push({ ...carry, count: 1, think: 0 })
        carry = h
        continue
      }
      const think: number = carry?.ms ?? 0
      const hadThink = carry !== null
      carry = null
      if (h.kind === 'reply' && !hadThink) continue
      const one: Merged = { ...h, count: 1, think }
      if (one.kind === 'tool' && DIFF_TOOLS.includes(one.name) && one.param !== '') {
        const key = `${one.name}\u0000${one.param}`
        const m = byFile.get(key)
        if (m?.kind === 'tool') {
          m.count += 1
          m.add = (m.add ?? 0) + (one.add ?? 0)
          m.del = (m.del ?? 0) + (one.del ?? 0)
          m.ms += one.ms
          m.genMs += one.genMs
          m.think += think
          m.isError = m.isError || one.isError
          m.at = one.at   // 排在最後一次修改的位置
          continue
        }
        byFile.set(key, one)
      }
      merged.push(one)
    }
    if (carry) merged.push({ ...carry, count: 1, think: 0 })
  }
  merged.sort((x, y) => x.at - y.at)
  return { merged }
}

// 思考 + 生成 + 執行；不到一秒的段落省略，只剩最後一段時就只寫秒數。
function timeTail(think: number, gen: number, exec: string, label = '執行'): string {
  const pre = [think >= 1000 ? `思考 ${fmt(think)}` : '', gen >= 1000 ? `生成 ${fmt(gen)}` : ''].filter(s => s !== '')
  return pre.length === 0 ? exec : [...pre, `${label} ${exec}`].join(' + ')
}

// /calls 的表格；思考與生成不到一秒的留空
export function recordTable(items: Merged[], C: Config, cols: number): string[] {
  const sec = (ms: number) => (ms >= 1000 ? fmt(ms) : '')
  // 階段只在換的時候寫，看得出從哪裡開始做另一件事
  let phase = ''
  const rows = items.map(h => {
    if (h.kind === 'think') return ['', '✻ 思考', '', '', '', '', fmt(h.ms), '', '']
    if (h.kind === 'reply') return ['', '✎ 回覆', '', `${kchars(h.chars)} 字`, '', '', sec(h.think), '', fmt(h.ms)]
    const hasDiff = h.add !== undefined || h.del !== undefined
    const isNew = h.phase !== undefined && h.phase !== phase
    phase = h.phase ?? phase
    return [
      isNew ? phase : '',
      `${h.isError ? '✘' : '✔'} ${toolLabel(h.name)}${h.count > 1 ? `×${h.count}` : ''}`,
      h.attr.split(':').pop() ?? '', C.maxlen > 0 ? truncw(h.param, C.maxlen) : h.param,
      hasDiff ? `+${h.add ?? 0}` : '', hasDiff ? `−${h.del ?? 0}` : '', sec(h.think), sec(h.genMs), fmt(h.ms),
    ]
  })
  return table([['階段', '  工具', 'Skill', '對象', '增', '刪', '思考', '生成', '執行'], ...rows], cols, { right: [4, 5, 6, 7, 8], flex: 3 })
}

export function recordLine(h: Merged, C: Config): Line {
  if (h.kind === 'think') return [['✻', C.spin], [' ', C.dim], ['思考', C.tool], ['  ·  ', C.sep], [fmt(h.ms), C.dim]]
  if (h.kind === 'reply')
    return [['✎', C.tool], [' ', C.dim], ['回覆', C.tool], ['  ', C.dim], [`${kchars(h.chars)} 字`, C.main], ['  ·  ', C.sep], [timeTail(h.think, 0, fmt(h.ms), '回覆'), C.dim]]
  const line: Line = [[h.isError ? '✘' : '✔', h.isError ? C.err : C.ok], [' ', C.dim]]
  if (h.attr) line.push([h.attr.split(':').pop() ?? h.attr, C.dim], [' ▸ ', C.sep])
  line.push([toolLabel(h.name), C.tool])
  if (h.count > 1) line.push([`×${h.count}`, C.dim])
  const param = C.maxlen > 0 ? truncw(h.param, C.maxlen) : h.param
  if (param) line.push(['  ', C.dim], [param, C.main, 1])
  if (h.add !== undefined || h.del !== undefined)
    line.push(['  ', C.dim], [`+${h.add ?? 0}`, C.ok], [' ', C.dim], [`−${h.del ?? 0}`, C.err])
  line.push(['  ·  ', C.sep], [timeTail(h.think, h.genMs, fmt(h.ms)), C.dim])
  return line
}
