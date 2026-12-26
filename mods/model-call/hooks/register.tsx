/*
## 指令功能概述:
model-call 在狀態列即時顯示本輪用了哪些工具、動了幾個檔案、當前步驟跑了多久，以及連續失敗與耗時異常。
以下兩個指令用來翻看調用紀錄與切換歷史區的展開／收合；兩者都不算新的一輪，不會洗掉當前的累計列。

## 所屬 plugin:
model-call (v2 開發中，plugins-hybrid marketplace)

## 指令用法:
- 指令抽象格式: /calls [輪數|all] | /fold [expand|collapse|auto]
- /calls: 列出最近 1 輪的工具調用紀錄
- /calls <輪數>: 列出最近 N 輪的調用紀錄（舊的在上）；resume 或重開後，之前的紀錄不會保留
- /calls all: 列出本 session 全部輪次的調用紀錄
- /fold: 在「展開」與「收合」之間切換，只用 toast 告知（對話進行中可用，適合綁熱鍵）
- /fold expand: 展開，狀態列還有空位時補上最近幾筆紀錄
- /fold collapse 或 auto: 收合（預設），最多 3 列
*/
// model-call —— 在狀態列顯示本輪調用了什麼（規格見 docs/需求規格.md）
//
// 事件來源：
//   prompt.submit / turn.start / turn.complete  —— 這一輪的起訖
//   turn.step（串流）                           —— 正在思考、回覆，或生成哪個工具的參數
//   tool.call                                    —— 工具的開始、結束、成敗
//   tool.run                                     —— 核准之後、真正開始執行的時間
//   skill.prompt                                 —— 歸屬的 skill
//
// 顯示：直接畫在 StatusLine 裡，接在 settings 的 statusLine 指令輸出下面。
// 只有自己這個 session 會重繪，所以 refreshInterval 維持 0 也能每秒跳秒數，不開任何程序。
// 計時器只在這一輪進行中才存在，閒置時完全不動。
//
// 退路：StatusLine 沒有被繪製時（舊版 CC 等），照舊寫 view/<session_id>.tsv，
// 由 statusline/model-call-view.sh 印出。能直接畫時把該檔清空，腳本就不會重複印。

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import { parseBash } from './bash-parse'
import type { BashFacts } from './bash-parse'
import { DEFAULTS, excluded, parseConfig } from './config'
import type { Config } from './config'
import { fitLine, hex, plainLine, tsvLine } from './layout'
import { add, addBash, emptyUse, failKey, isNotRun, isTemp, markResult, slowKind, slowLevel, webTools } from './usage'
import type { EditDiff } from './usage'
import { DIFF_TOOLS, buildView, foldMerge, pickRow, recordLine, splitTurns, stackView, toolLabel } from './view'
import type { Row } from './view'
import type { HistItem, Turn } from '../types'

// 欄位有變動時換 shape，舊版存的值就不會被拿來用
const turnAtom = atom({ plugin: 'model-call', key: 'turn' } as const, null, { shape: 'turn-3' })
const viewAtom = atom({ plugin: 'model-call', key: 'view' } as const, null, { shape: 'view-1' })

// 紀錄保留的筆數（含分隔線）。狀態列只看最近一輪，多留是給 /calls 往回翻。
const HIST_KEEP = 400
const COMMAND = 'calls'
const FOLD_COMMAND = 'fold'
const STREAM_THROTTLE_MS = 300
// 重繪的最短間隔；期間的變化合併到下一次
const VIEW_THROTTLE_MS = 250
// 查執行前後在不在的檔案數上限
const MAX_PROBE = 20

async function homeDir($: EngineInterface): Promise<string> {
  // Windows 從 PowerShell／cmd 啟動時通常沒有 HOME，改用 USERPROFILE（與 Git Bash 的 $HOME 同一個目錄）
  return (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE')) ?? ''
}

async function baseDir($: EngineInterface): Promise<string> {
  return (await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${await homeDir($)}/.claude`
}

async function loadConfig($: EngineInterface): Promise<Config> {
  try {
    return parseConfig(await $.fs.read(`${await baseDir($)}/statusline-model-call/config.sh`))
  } catch {
    return DEFAULTS
  }
}

// ============================================================
// 工具的主參數
// ============================================================
function mainParam(name: string, i: Record<string, unknown>): string {
  const str = (v: unknown) => (typeof v === 'string' ? v : '')
  if (str(i.description)) return str(i.description)
  if (name.startsWith('mcp__')) return name.split('__')[2] ?? ''
  if (['Read', 'Edit', 'Write', 'NotebookEdit'].includes(name))
    return (str(i.file_path) || str(i.notebook_path)).split(/[\\/]/).pop() ?? ''
  if (name === 'Grep' || name === 'Glob') return str(i.pattern)
  if (name === 'WebSearch' || name === 'ToolSearch') return str(i.query)
  if (name === 'WebFetch') return str(i.url).replace(/^https?:\/\//, '').split('/')[0] ?? ''
  if (name === 'Skill') return str(i.skill)
  if (name === 'Task' || name === 'Agent') return str(i.subagent_type)
  // 沒附說明的 Bash：顯示指令本身，總比空白好
  if (name === 'Bash') return str(i.command)
  return ''
}

// 串流中的參數是半截 JSON：撈出已完整的欄位，交給 mainParam 判斷。
// command 會比 description 先到，所以每次都重撈，等 description 出現就換掉。
const STREAM_KEYS = ['description', 'file_path', 'notebook_path', 'pattern', 'query', 'url', 'skill', 'subagent_type']

function streamParam(name: string, json: string): string {
  const got: Record<string, unknown> = {}
  for (const k of STREAM_KEYS) {
    const m = json.match(new RegExp(`"${k}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`))
    const raw = m?.[1]
    if (raw === undefined) continue
    try { got[k] = JSON.parse(`"${raw}"`) } catch { got[k] = raw }
  }
  return mainParam(name, got)
}

// Edit / Write 的增刪行數，取自結果的 structuredPatch。
// 新建的檔案 patch 可能是空的，那就整份內容都算新增。
function diffOf(name: string, result: unknown): { add: number; del: number } | undefined {
  if (!DIFF_TOOLS.includes(name) || typeof result !== 'object' || result === null) return undefined
  const r = result as { type?: string; content?: string; structuredPatch?: { lines?: string[] }[] }
  let plus = 0, minus = 0
  for (const hunk of r.structuredPatch ?? [])
    for (const l of hunk.lines ?? []) {
      if (l.startsWith('+')) plus += 1
      else if (l.startsWith('-')) minus += 1
    }
  if (plus === 0 && minus === 0 && r.type === 'create' && typeof r.content === 'string')
    plus = r.content.length === 0 ? 0 : r.content.replace(/\n$/, '').split('\n').length
  return { add: plus, del: minus }
}

// 這些檔案現在在不在；查不到（被拒絕等）的不列
async function probe($: EngineInterface, paths: string[]): Promise<Map<string, boolean>> {
  const found = new Map<string, boolean>()
  await Promise.all(paths.map(async p => {
    try { found.set(p, await $.fs.exists(p)) } catch {}
  }))
  return found
}

// ============================================================
// 狀態
// ============================================================
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T

// 新的一輪：累計歸零，紀錄則接續上一輪，中間插一條分隔線。
function freshTurn(now: number, prev: Turn | null): Turn {
  const hist = prev?.hist ?? []
  const last = hist[hist.length - 1]
  return {
    startedAt: now, isRunning: true, lastEventAt: now, attr: '',
    use: emptyUse(), fails: { total: 0, streaks: [] }, slowest: null,
    live: null, running: [], agents: [],
    hist: last === undefined || last.kind === 'divider' ? hist : [...hist, { kind: 'divider', at: now }],
  }
}

async function mut($: EngineInterface, fn: (t: Turn) => void) {
  const r = await update($, turnAtom, t => {
    if (t === null) return t
    const c = clone(t)
    fn(c)
    if (c.hist.length > HIST_KEEP) c.hist.splice(0, c.hist.length - HIST_KEEP)
    return c
  })
  void publish($)
  return r
}

// 工具參數的生成時間：串流裡量到，tool.call 開始時取走。只是過渡用，放模組變數即可。
const genMs = new Map<string, number>()

// ============================================================
// 被 settings hook 擋下的提問（見 prompt.submit 的說明）
// ============================================================
// block 比 prompt.submit 早到時，多久之內的都算同一次提問
const BLOCK_WINDOW_MS = 3000
let blockedAt = 0
// prompt.submit 開新一輪之前的樣子；turn.start 到了就清掉
let beforeSubmit: { turn: Turn | null } | null = null

// 擋下有兩種寫法：decision:"block"（block）與 continue:false（preventContinuation）。
// 後者輸入框會清空，/code 就是用這種。
async function onPromptBlock<R extends { block?: string; preventContinuation?: true }>($: EngineInterface, r: R): Promise<R> {
  if (r.block === undefined && r.preventContinuation !== true) return r
  if (beforeSubmit !== null) {
    const { turn } = beforeSubmit
    beforeSubmit = null
    await update($, turnAtom, () => turn)
    stopClock()
    void publish($, true)
  } else {
    blockedAt = Date.now()
  }
  return r
}

// ============================================================
// 顯示
// ============================================================
let row: Row | null = null
let lastPublish = 0
let isQueued = false
// StatusLine 有被繪製過 = 可以直接畫；否則寫檔給腳本印
let isDrawn = false
let writing: Promise<void> = Promise.resolve()

async function writeTsv($: EngineInterface, text: string): Promise<void> {
  const path = `${await baseDir($)}/statusline-model-call/view/${await $.session.id()}.tsv`
  writing = writing.then(() => $.fs.write(path, text)).catch(() => {})
  await writing
}

// fold 檔（/fold 與 fold.sh 寫的）：expanded 持續展開；temp:expanded 只到下一次提問。
async function isExpandedNow($: EngineInterface, t: Turn | null): Promise<boolean> {
  try {
    const path = `${await baseDir($)}/statusline-model-call/fold`
    const raw = (await $.fs.read(path)).split('\n')[0]?.trim() ?? ''
    if (raw === 'expanded') return true
    if (raw === 'temp:expanded') return t !== null && (await $.fs.stat(path)).mtimeMs > t.startedAt
  } catch {}
  return false
}

async function publish($: EngineInterface, force = false): Promise<void> {
  const now = Date.now()
  if (!force && now - lastPublish < VIEW_THROTTLE_MS) {
    // 太密：排一次補畫，期間的變化一起帶上
    if (!isQueued) {
      isQueued = true
      $.clock.after(VIEW_THROTTLE_MS, () => {
        isQueued = false
        void publish($, true)
      })
    }
    return
  }
  lastPublish = now
  try {
    const t = await read($, turnAtom)
    const cfg = await loadConfig($)
    row = pickRow(row, t, now)
    const view = buildView(t, row, cfg, await isExpandedNow($, t), now)
    if (!isDrawn) {
      await writeTsv($, stackView(view, 4).map(tsvLine).join('\n') + '\n')
      return
    }
    const old = await read($, viewAtom)
    if (JSON.stringify(old) !== JSON.stringify(view)) await update($, viewAtom, () => view)
  } catch {}
}

// 時鐘只在這一輪進行中才跑：每秒一次，讓秒數前進
let clock: { cancel: () => void } | null = null

function startClock($: EngineInterface): void {
  if (clock !== null) return
  clock = $.clock.every(1000, () => { void publish($, true) })
}

function stopClock(): void {
  clock?.cancel()
  clock = null
}

// ============================================================
// 註冊
// ============================================================
export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    // 重新載入時這一輪可能還在跑
    if ((await read($, turnAtom))?.isRunning === true) startClock($)
    await $.command.register({
      name: COMMAND,
      description: '列出最近幾輪對話的工具調用紀錄（預設 1 輪；all = 全部）',
      argumentHint: '[輪數|all]',
    }).catch(() => {})
    await $.command.register({
      name: FOLD_COMMAND,
      description: '切換狀態列歷史區的展開／收合',
      argumentHint: '[expand|collapse|auto]',
      // agent 回覆途中按熱鍵也要立刻切換，不排到這一輪結束後
      immediate: true,
    }).catch(() => {})
    return next(e)
  })

  // ---- 狀態列：接在 settings 的 statusLine 指令輸出下面 ----
  on('ui.render', { component: 'StatusLine' }, async ($, e, next) => {
    if (!isDrawn) {
      isDrawn = true
      // 腳本讀到空檔就什麼都不印；檔案不存在時它會印一列預設文字，所以要寫一份空的
      void writeTsv($, '').then(() => publish($, true))
    }
    // 腳本上次印的內容可能還留著，把自己的那一列濾掉
    const kept = (e.props.text ?? '').split('\n').filter(l => l !== '' && !l.includes('⏵⏵'))
    const below = await next({ ...e, props: { ...e.props, text: kept.length > 0 ? kept.join('\n') : null } })
    const view = await read($, viewAtom)
    if (view === null) return below
    const lines = stackView(view, e.props.maxRows - (e.props.isManaged ? 0 : kept.length))
    if (lines.length === 0) return below
    const { Box, Text } = $.ui.resolve(e)
    const cols = Math.max(20, e.props.columns - 2)
    return (
      <Box flexDirection="column">
        {below}
        {lines.map(l => (
          <Text wrap="truncate-end">
            {fitLine(l, cols).map(s => <Text color={hex(s[1])}>{s[0]}</Text>)}
          </Text>
        ))}
      </Box>
    )
  })

  // ---- /calls [N|all]：把最近 N 輪的紀錄印在對話裡 ----
  on('command.run', { command: COMMAND }, async ($, e) => {
    const arg = e.args.trim()
    const want = arg === '' ? 1 : arg === 'all' ? Infinity : /^\d+$/.test(arg) ? Number(arg) : NaN
    if (!(want >= 1)) return { text: `用法：/${COMMAND} [輪數|all]，例如 /${COMMAND} 3` }

    const t = await read($, turnAtom)
    const cfg = await loadConfig($)
    const turns = splitTurns(t?.hist ?? []).filter(x => x.items.length > 0)
    if (turns.length === 0) return { text: '這個 session 還沒有調用紀錄（resume 或重開後，之前的紀錄不會保留）。' }

    const shown = turns.slice(-Math.min(want, turns.length))
    const cols = Math.max(40, e.presentation.columns - 4)
    const pad = (n: number) => String(n).padStart(2, '0')
    const when = (ms: number) => {
      const d = new Date(ms)
      return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    }
    const out: string[] = []
    const note = want > turns.length && want !== Infinity ? `（只有 ${turns.length} 輪）` : ''
    out.push(`最近 ${shown.length} 輪的調用紀錄${note}，舊的在上`)
    shown.forEach((turn, i) => {
      const k = turns.length - shown.length + i + 1
      out.push('', `── 第 ${k} 輪 · ${when(turn.at)} ──`)
      const counts = new Map<string, number>()
      for (const h of turn.items) if (h.kind === 'tool') counts.set(toolLabel(h.name), (counts.get(toolLabel(h.name)) ?? 0) + 1)
      if (counts.size > 0) out.push(`🔧 ${[...counts].sort().map(([n, c]) => (c > 1 ? `${n}×${c}` : n)).join(' ')}`)
      const { merged } = foldMerge([turn.items])
      if (merged.length === 0) out.push('（沒有工具調用）')
      for (const h of merged) out.push(plainLine(recordLine(h, cfg), cols))
    })
    return { text: out.join('\n') }
  })

  // ---- /fold [expand|collapse|auto]：給 opt+z 之類的熱鍵綁；不留輸出列，只用 toast 告知 ----
  on('command.run', { command: FOLD_COMMAND }, async ($, e) => {
    const path = `${await baseDir($)}/statusline-model-call/fold`
    const arg = e.args.trim()
    const isOpen = arg === 'expand' || (arg !== 'collapse' && arg !== 'auto' && !(await isExpandedNow($, await read($, turnAtom))))
    await $.fs.write(path, `${isOpen ? 'expanded' : 'collapsed'}\n`)
    void publish($, true)
    $.ui.toast(`model-call：${isOpen ? '展開' : '收合'}`)
    return {}
  })

  // ---- 一輪的開始：閒置時送出的提問（不是插進進行中那一輪的） ----
  //
  // 被 settings hook 擋下的提問（/model-call-expand、/code 這種在本機做完就
  // block 的指令）不會有 turn.start / turn.complete。照常開一輪就會卡在
  // 「思考中」一直讀秒，上一輪的紀錄也白白被洗掉。
  //
  // 擋下的消息不會出現在 prompt.submit 的結果（drop 是空的），只有 classic hook
  // 的結果看得到，而且兩者誰先到不一定，所以兩邊都接：
  //   block 先到 —— 記下時間，prompt.submit 看到剛被擋過就不開新的一輪
  //   block 後到 —— 新的一輪已經開了，退回開之前的樣子
  // turn.start 一到就代表提問真的送出去了，不必再退。
  on('prompt.submit', async ($, e, next) => {
    const r = await next(e)
    const isBlocked = r.drop !== undefined || Date.now() - blockedAt < BLOCK_WINDOW_MS
    blockedAt = 0
    if (isBlocked) return r
    // /calls、/fold 只是翻看或切換顯示，不算新的一輪，否則累計列與紀錄會被它洗掉。
    const cmd = e.command?.name
    if (e.turnId === undefined && e.isMeta !== true && cmd !== COMMAND && cmd !== FOLD_COMMAND) {
      const now = Date.now()
      await update($, turnAtom, prev => {
        beforeSubmit = { turn: prev }
        return freshTurn(now, prev)
      })
      startClock($)
      void publish($)
    }
    return r
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      beforeSubmit = null
      const now = Date.now()
      // 沒經過 prompt.submit 就開始的一輪（例如背景任務喚醒）也要有紀錄。
      await update($, turnAtom, t => (t === null || !t.isRunning ? freshTurn(now, t) : t))
      startClock($)
      void publish($)
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
      stopClock()
      await mut($, t => {
        t.isRunning = false
        t.endedAt = Date.now()
        t.isAborted = e.isAborted
        t.live = null
        t.running = []
        t.agents = []
        t.lastEventAt = Date.now()
      })
    }
    return next(e)
  })

  // ---- 歸屬：本輪最近一次載入的 skill ----
  on('skill.prompt', async ($, e, next) => {
    await mut($, t => { t.attr = e.skill })
    return next(e)
  })

  // ---- 串流：只旁聽，每一段原樣往上交 ----
  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e)

    const cfg = await loadConfig($).catch(() => DEFAULTS)
    // 寫入排成一條鏈，不 await，串流不等它。
    let queue: Promise<unknown> = Promise.resolve()
    const push = (fn: (t: Turn) => void) => { queue = queue.then(() => mut($, fn)).catch(() => {}) }

    type Open = { index: number; kind: 'thinking' | 'text' | 'tool'; start: number; json: string; id?: string; name?: string; param: string }
    let open: Open | undefined
    let lastPush = 0
    // 這一步是否已經有區塊開始過。第一個區塊是思考時，從請求送出就算起：
    // 送出到第一個片段之間，遠端是在讀進整段對話（約 1.5 秒）再開始思考，
    // 而思考內容在 updates 顯示模式下常常最後才送來，從片段量會嚴重偏短。
    let hadBlock = false
    const stepStart = Date.now()

    const close = (now: number) => {
      const o = open
      open = undefined
      if (!o) return
      const ms = now - o.start
      if (o.kind === 'thinking') {
        if (ms >= cfg.thinkMinSec * 1000) push(t => { t.hist.push({ kind: 'think', ms, at: o.start }) })
      } else if (o.kind === 'text') {
        const chars = o.json.length
        if (chars > 0) push(t => { t.hist.push({ kind: 'reply', ms, chars, at: o.start }) })
      } else if (o.id !== undefined) genMs.set(o.id, ms)
    }

    const begin = (o: Open) => {
      close(o.start)
      open = o
      lastPush = o.start
      push(t => {
        t.live = { phase: o.kind, since: o.start, chars: 0, id: o.id, name: o.name }
        t.lastEventAt = o.start
      })
    }

    const see = (c: any) => {
      const now = Date.now()
      // 第一個區塊不是思考時，請求送出到它之間的那段也記成一筆思考
      if (!hadBlock && (c.kind === 'text' || c.kind === 'tool') && now - stepStart >= cfg.thinkMinSec * 1000)
        push(t => { t.hist.push({ kind: 'think', ms: now - stepStart, at: stepStart }) })
      if (c.kind === 'thinking' || c.kind === 'text') {
        if (!open || open.index !== c.index || open.kind !== c.kind) {
          const start = c.kind === 'thinking' && !hadBlock ? stepStart : now
          hadBlock = true
          begin({ index: c.index, kind: c.kind, start, json: '', param: '' })
        }
        // 文字的內容累積在 json，只用來數字數。
        if (c.kind === 'text' && open) {
          open.json += c.text ?? ''
          if (now - lastPush >= STREAM_THROTTLE_MS) {
            lastPush = now
            const chars = open.json.length
            push(t => { if (t.live?.phase === 'text') t.live.chars = chars })
          }
        }
      } else if (c.kind === 'tool') {
        hadBlock = true
        begin({ index: c.index, kind: 'tool', start: now, json: '', id: c.id, name: c.name, param: '' })
      } else if (c.kind === 'input' && open && open.index === c.index && open.kind === 'tool') {
        open.json += c.json
        if (now - lastPush < STREAM_THROTTLE_MS) return
        lastPush = now
        const p = streamParam(open.name ?? '', open.json)
        const chars = open.json.length
        // JSON 裡的換行是跳脫過的 \n，數它就是內容目前的行數。
        const lines = DIFF_TOOLS.includes(open.name ?? '') ? (open.json.match(/\\n/g)?.length ?? 0) + 1 : undefined
        push(t => {
          if (t.live?.phase === 'tool') { t.live.param = p; t.live.chars = chars; t.live.lines = lines }
        })
      } else if (c.kind === 'stop') {
        close(now)
        push(t => { t.live = null; t.lastEventAt = now })
      }
    }

    push(t => { t.live = { phase: 'request', since: stepStart, chars: 0 }; t.lastEventAt = stepStart })

    // 手動迭代而非 yield*：每一段經過時看一眼，同時拿到最後的回傳值。
    const it = next(e)[Symbol.asyncIterator]()
    let isDone = false
    try {
      while (true) {
        const r = await it.next()
        if (r.done) {
          isDone = true
          try { close(Date.now()); push(t => { t.live = null }) } catch {}
          return r.value
        }
        try { see(r.value) } catch {}
        yield r.value
      }
    } finally {
      // 被中斷（esc）時也要把底下的串流收掉。
      if (!isDone) {
        await it.return?.(undefined as any)
        try { close(Date.now()); push(t => { t.live = null }) } catch {}
      }
    }
  })

  // ---- 工具：進出之間記下成敗與動到的檔案 ----
  on('tool.call', async ($, e, next) => {
    const name = String(e.tool)
    const args = e as unknown as Record<string, unknown>
    const param = mainParam(name, args)
    const start = Date.now()

    // 子代理的工具不進主線的累計與紀錄，只更新它自己那一列「正在做什麼」。
    if (e.agentId !== undefined) {
      const aid = e.agentId
      // 上網是例外：第一列會寫「Web: None」，漏算子代理就成了誤報
      const webs = webTools(name, name === 'Bash' && typeof args.command === 'string' ? parseBash(args.command) : undefined)
      await mut($, t => {
        for (const w of webs) add(t.use.web, `${w}(代理)`)
        const a = t.agents.find(x => x.id === aid)
        if (a) { a.calls += 1; a.cur = { name, param, start }; a.lastEventAt = start }
      }).catch(() => {})
      const sr = await next(e)
      await mut($, t => {
        const a = t.agents.find(x => x.id === aid)
        if (a) { a.cur = null; a.lastEventAt = Date.now() }
      }).catch(() => {})
      return sr
    }

    const id = e.tool_use_id
    const gen = genMs.get(id) ?? 0
    genMs.delete(id)
    const str = (v: unknown) => (typeof v === 'string' ? v : '')
    let facts: BashFacts | undefined
    let touched: string[] = []
    let before = new Map<string, boolean>()

    try {
      const cfg = await loadConfig($)
      if (name === 'Bash') {
        const f = parseBash(str(args.command), await $.session.cwd(), await homeDir($))
        facts = f
        touched = [...new Set([...f.writes, ...f.deletes])].filter(p => !isTemp(p)).slice(0, MAX_PROBE)
        before = await probe($, touched)
      }
      await mut($, t => {
        const u = t.use
        const webs = excluded(name, cfg.ex.tool) ? [] : webTools(name, facts)
        for (const w of webs) add(u.web, w)
        if (webs.length > 0 && name !== 'Bash') {
          // 已列在上網區塊，不重複列到別處
        } else if (name.startsWith('mcp__')) {
          const server = toolLabel(name)
          if (!excluded(server, cfg.ex.mcp)) add(u.mcp, server)
        } else if (name === 'Skill') {
          const s = str(args.skill) || '?'
          if (!excluded(s, cfg.ex.skill)) add(u.skill, s)
        } else if (name === 'Agent' || name === 'Task') {
          const a = str(args.subagent_type) || 'general-purpose'
          if (!excluded(a, cfg.ex.agent)) add(u.agent, a)
        } else if (excluded(name, cfg.ex.tool)) {
          // 設定排除的工具：不計入累計列
        } else if (name === 'Bash') {
          u.bash.calls += 1
          for (const p of facts?.progs ?? []) add(u.bash.progs, p)
          for (const h of facts?.hosts ?? []) add(u.bash.hosts, h)
        } else if (!['Edit', 'Write', 'Read', 'NotebookEdit'].includes(name)) add(u.others, name)
        t.live = null
        t.running.push({ id, name, param, attr: t.attr, start, genMs: gen, slow: slowKind(name, facts) })
        t.lastEventAt = start
      })
    } catch {}

    const r = await next(e)

    try {
      const end = Date.now()
      const cfg = await loadConfig($)
      const isError = r.isError === true || r.deny !== undefined
      const text = r.deny ?? (typeof r.text === 'string' ? r.text : typeof r.result === 'string' ? r.result : '')
      const diff = isError ? undefined : diffOf(name, r.result)
      const after = touched.length > 0 ? await probe($, touched) : before
      const rec = typeof r.result === 'object' && r.result !== null ? (r.result as { bashEditDiff?: EditDiff }) : undefined
      await mut($, t => {
        const i = t.running.findIndex(x => x.id === id)
        const run = i >= 0 ? t.running.splice(i, 1)[0] : undefined
        t.agents = t.agents.filter(a => a.parentId !== id)
        t.lastEventAt = end
        const ms = end - (run?.execAt ?? start)
        const slow = slowKind(name, facts)
        const item: HistItem = { kind: 'tool', id, name, param, attr: run?.attr ?? t.attr, isError, ms, genMs: gen, at: start - gen, slow, ...diff }
        t.hist.push(item)
        if (!excluded(name, cfg.ex.tool)) {
          const file = str(args.file_path) || str(args.notebook_path)
          if (facts) addBash(t.use, facts, before, after, rec?.bashEditDiff, isError)
          else if (!isError && !isTemp(file)) {
            if (name === 'Edit' || name === 'NotebookEdit') add(t.use.edit, file)
            else if (name === 'Write') add(t.use.write, file)
            else if (name === 'Read') add(t.use.read, file)
          }
        }
        markResult(t.fails, failKey(name, facts), isError, text)
        if (!(isError && isNotRun(text)) && slowLevel(slow, ms, cfg.slow) === 2) t.slowest = { name, param, ms }
      })
    } catch {}
    return r
  })

  // ---- 核准之後、真正開始執行：「等你核准」到此為止，執行時間從這裡算 ----
  on('tool.run', async ($, e, next) => {
    if (e.agentId === undefined) {
      const id = e.tool_use_id
      const now = Date.now()
      await mut($, t => {
        const run = t.running.find(x => x.id === id)
        if (run) { run.execAt = now; delete run.waitingSince }
      }).catch(() => {})
    }
    return next(e)
  })

  // ---- 子代理：啟動時記下它的 id，之後它自己的 tool.call 才對得上 ----
  on('agent.spawn', async ($, e, next) => {
    const r = await next(e)
    try {
      const aid = r.agentId
      if (aid !== undefined) {
        const now = Date.now()
        await mut($, t => {
          // 只追主線直接派出的子代理（主線那次 Agent 呼叫在 running 裡）。
          if (!t.running.some(x => x.id === e.tool_use_id)) return
          t.agents.push({ id: aid, parentId: e.tool_use_id, type: e.subagentType, desc: e.description,
                          calls: 0, cur: null, lastEventAt: now })
        })
      }
    } catch {}
    return r
  })

  // ---- 權限對話框跳出：把對應的工具標成「等你核准」 ----
  // 這個事件沒有 tool_use_id，以工具名對回主線還沒開始執行、尚未標記的那一筆。
  on('classic.PermissionRequest', async ($, e, next) => {
    try {
      const now = Date.now()
      await mut($, t => {
        const r = t.running.find(x => x.name === e.tool_name && x.waitingSince === undefined && x.execAt === undefined)
        if (r) r.waitingSince = now
      })
    } catch {}
    return next(e)
  })

  // ---- 提問被 settings hook 擋下 ----
  on('classic.UserPromptSubmit', async ($, e, next) => onPromptBlock($, await next(e)))
  on('classic.UserPromptExpansion', async ($, e, next) => onPromptBlock($, await next(e)))

  // ---- 藏起每輪結尾的「✻ Cooked for 49s」 ----
  // 兩種情況照舊顯示：ctrl+o 的完整紀錄，以及它在提示「還在等背景代理」時。
  on('ui.render', { component: 'TurnDuration' }, async ($, e, next) => {
    if (e.props.isExpanded === true || e.props.waitingFor !== undefined) return next(e)
    const { Box } = $.ui.resolve(e)
    return <Box display="none" />
  })
}
