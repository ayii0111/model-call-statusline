/*
## 指令功能概述:
model-call 在狀態列即時顯示本輪用了哪些工具、動了幾個檔案、當前步驟跑了多久，以及連續失敗與耗時異常。
/model-call 開啟展開面板，看最近一輪動了哪些檔案、查了什麼、跑了什麼、哪裡出錯，並可切換每秒更新。
另外兩個指令用來翻看調用紀錄與切換歷史區的展開／收合。三者都不算新的一輪，不會洗掉當前的累計列。

## 所屬 plugin:
model-call (plugins-hybrid marketplace)

## 指令用法:
- 指令抽象格式: /model-call [on|off|auto] | /calls [輪數|all] [sum|log] | /fold [expand|collapse|auto]
- /model-call: 開啟展開面板；區塊標題可用滑鼠點擊展開／收合，Esc 關閉
- /model-call auto: 每秒更新，螢幕上鎖時暫停（預設）；上鎖狀態來自 process-cost-trace，沒安裝就一直更新
- /model-call on: 一律每秒更新
- /model-call off: 不每秒更新，只在有新動作時更新。on／off／auto 對所有 session 有效
- /calls: 最近 1 輪的逐筆紀錄與摘要；摘要在最下面，整理參考了什麼、上了哪些網站、哪裡出錯
- /calls <輪數>: 最近 N 輪（舊的在上）；resume 後只保留最後一輪
- /calls all: 本 session 全部輪次；摘要只留最近 10 輪
- /calls sum: 只看摘要；/calls log: 只看逐筆紀錄。可與輪數併用，例如 /calls 3 sum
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
import { isLocked, parseMode, screenFile } from './clock'
import type { TickMode } from './clock'
import { DEFAULTS, parseConfig } from './config'
import type { Config } from './config'
import { digest } from './digest'
import { addPast, keepable, mergeAborted, restored } from './keep'
import { fitLine, hex, tsvLine } from './layout'
import { phaseOf, record } from './log'
import { isOpen, panelSections } from './panel'
import { add, detailOf, emptyUse, failKey, isNotRun, isTemp, markResult, reasonOf, setRoot, slowKind, slowLevel, useEnd, useStart, webTools } from './usage'
import { DIFF_TOOLS, buildView, foldMerge, pickRows, recordTable, splitTurns, stackView } from './view'
import type { Rows } from './view'
import { changesOf, hasEdits, toWatch, withChanges } from './watch'
import type { Times } from './watch'
import type { HistItem, Past, Turn } from '../types'

// 欄位有變動時換 shape，舊版存的值就不會被拿來用
const turnAtom = atom({ plugin: 'model-call', key: 'turn' } as const, null, { shape: 'turn-8' })
// 最近一輪的副本，跟著對話保存；resume 時由引擎帶回來
const savedAtom = atom({ plugin: 'model-call', key: 'saved' } as const, null, { shape: 'turn-8' })
// 已結束的幾輪的累計，給 /calls 往回看；不放在 turn 裡，免得每次更新都要複製
const pastAtom = atom({ plugin: 'model-call', key: 'past' } as const, [], { shape: 'past-1' })
// 自動載入的規則檔（CLAUDE.md 等），整個 session 都在上下文裡
const rulesAtom = atom({ plugin: 'model-call', key: 'rules' } as const, [], { shape: 'rules-1' })
const MAX_RULES = 40
const viewAtom = atom({ plugin: 'model-call', key: 'view' } as const, null, { shape: 'view-3' })
// 面板各區塊的展開狀態
const panelAtom = atom({ plugin: 'model-call', key: 'panel' } as const, {}, { shape: 'panel-1' })

// 紀錄保留的筆數（含分隔線）。狀態列只看最近一輪，多留是給 /calls 往回翻。
const HIST_KEEP = 400
const COMMAND = 'calls'
const FOLD_COMMAND = 'fold'
const PANEL_COMMAND = 'model-call'
const PANE = 'model-call'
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

const textOf = (r: { text?: unknown; result?: unknown }) => (typeof r.text === 'string' ? r.text : typeof r.result === 'string' ? r.result : '')

// 這些檔案現在在不在；查不到（被拒絕等）的不列
async function probe($: EngineInterface, paths: string[]): Promise<Map<string, boolean>> {
  const found = new Map<string, boolean>()
  await Promise.all(paths.map(async p => {
    try { found.set(p, await $.fs.exists(p)) } catch {}
  }))
  return found
}

async function addRules($: EngineInterface, paths: string[]): Promise<void> {
  await update($, rulesAtom, l => [...new Set([...l, ...paths])].slice(0, MAX_RULES)).catch(() => {})
}

// 這些檔案的修改時間，見 watch.ts
async function timesOf($: EngineInterface, paths: string[]): Promise<Times> {
  const out: Times = new Map()
  await Promise.all(paths.map(async p => {
    try { out.set(p, (await $.fs.exists(p)) ? (await $.fs.stat(p)).mtimeMs : null) } catch {}
  }))
  return out
}

// ============================================================
// 狀態
// ============================================================
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T

// 新的一輪：累計歸零，紀錄則接續上一輪，中間插一條分隔線。
function freshTurn(now: number, prev: Turn | null): Turn {
  // 面板只看最近一輪，舊的詳細內容不留，狀態才不會越來越大
  const hist = (prev?.hist ?? []).map(h => {
    if (h.kind !== 'tool') return h
    const { detail: _d, why: _w, ...rest } = h
    return rest
  })
  const last = hist[hist.length - 1]
  return {
    startedAt: now, isRunning: true, lastEventAt: now, attr: '',
    use: emptyUse(), fails: { total: 0, streaks: [] }, slowest: null,
    live: null, running: [], model: prev?.model, effort: prev?.effort, blocked: null,
    // 還在背景跑的，跨輪保留
    agents: (prev?.agents ?? []).filter(a => a.endedAt === undefined), bg: prev?.bg ?? [],
    hist: last === undefined || last.kind === 'divider' ? hist : [...hist, { kind: 'divider', at: now }],
  }
}

// 不是用戶提問開始的（背景任務或子代理結束後自動喚醒）：接續原本那一輪，
// 不然用戶那次提問的累計與面板內容，會在他還沒看之前就被洗掉。
const wake = (now: number, prev: Turn | null): Turn =>
  prev === null ? freshTurn(now, prev) : { ...prev, isRunning: true, endedAt: undefined, isAborted: undefined, live: null, running: [], lastEventAt: now }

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
// 用戶這次提問之前的紀錄；這一輪被中斷時用來救回，正常結束就丟掉
let lastTurn: Turn | null = null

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
const NO_ROWS: Rows = { old: null, cur: null }
let rows = NO_ROWS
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
  // 螢幕上鎖，沒有人在看：不重畫；解鎖或這一輪結束時會補上
  if (isDark && clock !== null) return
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
    rows = pickRows(rows, t, now)
    const view = buildView(t, rows, cfg, await isExpandedNow($, t), now)
    if (!isDrawn) {
      await writeTsv($, stackView(view, 4).map(tsvLine).join('\n') + '\n')
      return
    }
    const old = await read($, viewAtom)
    if (JSON.stringify(old) !== JSON.stringify(view)) await update($, viewAtom, () => view)
  } catch {}
}

// 時鐘只在這一輪進行中才跑：每秒一次，讓秒數前進。
// 上鎖時改成每 5 秒看一次解鎖了沒，不重畫；設成 off 就完全不跑。
let clock: { cancel: () => void } | null = null
let isDark = false
const CHECK_EVERY = 5

const modeFile = async ($: EngineInterface) => `${await baseDir($)}/statusline-model-call/tick`

async function tickMode($: EngineInterface): Promise<TickMode> {
  try { return parseMode(await $.fs.read(await modeFile($))) } catch { return 'auto' }
}

async function isScreenLocked($: EngineInterface): Promise<boolean> {
  try {
    const path = screenFile(await homeDir($))
    return isLocked(await $.fs.read(path), (await $.fs.stat(path)).mtimeMs, Date.now())
  } catch { return false }
}

function startClock($: EngineInterface): void {
  if (clock !== null) return
  isDark = false
  let beat = 0
  const run = (ms: number) => {
    const mine = $.clock.every(ms, () => { void tick() })
    clock = mine
    // 等待期間這一輪可能結束了，或時鐘已經換成別的
    const isStale = () => clock !== mine
    const tick = async () => {
      if (ms > 1000 || beat++ % CHECK_EVERY === 0) {
        const mode = await tickMode($)
        const dark = mode === 'auto' && (await isScreenLocked($))
        if (isStale()) return
        if (mode === 'off') { mine.cancel(); isDark = false; clock = { cancel: () => {} }; return }
        if (dark !== isDark) {
          isDark = dark
          mine.cancel()
          run(dark ? CHECK_EVERY * 1000 : 1000)
        }
      }
      if (!isDark) await publish($, true)
    }
  }
  run(1000)
}

function stopClock(): void {
  clock?.cancel()
  clock = null
  isDark = false
}

// ============================================================
// 註冊
// ============================================================
export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    // 重新載入時這一輪可能還在跑
    if ((await read($, turnAtom))?.isRunning === true) startClock($)
    await $.command.register({
      name: PANEL_COMMAND,
      description: '開啟面板：最近一輪動了哪些檔案、查了什麼、跑了什麼（on／off／auto 切換每秒更新）',
      argumentHint: '[on|off|auto]',
      immediate: true,
    }).catch(() => {})
    await $.command.register({
      name: COMMAND,
      description: '這一輪參考了什麼、上了哪些網站、哪裡出錯，以及逐筆紀錄（sum 只看摘要，log 只看紀錄）',
      argumentHint: '[輪數|all] [sum|log]',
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

  // ---- resume：引擎把保存的那一份寫回來（換 session、倒回也是），用它還原畫面 ----
  on('state.set', { plugin: 'model-call', key: 'saved' }, async ($, e, next) => {
    const r = await next(e)
    if (next.origin.plugin === 'model-call') return r   // 自己存的
    try {
      const t = await read($, savedAtom)
      if (t !== null) {
        rows = NO_ROWS
        await update($, turnAtom, () => restored(t))
        void publish($, true)
      }
    } catch {}
    return r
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
    const cols = Math.max(20, e.props.columns - 2)
    const lines = stackView(view, e.props.maxRows - (e.props.isManaged ? 0 : kept.length), cols)
    if (lines.length === 0) return below
    const { Box, Text } = $.ui.resolve(e)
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

  // ---- /model-call [on|off|auto]：開面板，或切換每秒更新 ----
  on('command.run', { command: PANEL_COMMAND }, async ($, e) => {
    const arg = e.args.trim()
    if (arg === '') {
      const r = await $.ui.open({ id: PANE, title: 'model-call', focus: true, closeOnEscape: true, rows: 14, columns: 64 })
      return r.isPlaced ? {} : { text: '目前的畫面放不下面板，請把視窗拉寬，或用 /calls 查看。' }
    }
    if (arg !== 'on' && arg !== 'off' && arg !== 'auto') return { text: `用法：/${PANEL_COMMAND} 開啟面板；/${PANEL_COMMAND} on｜off｜auto 切換每秒更新` }
    await $.fs.write(await modeFile($), `${arg}\n`)
    // 進行中的這一輪立刻套用
    if (clock !== null) { stopClock(); startClock($) }
    return { text: { on: '每秒更新：一律開啟', off: '每秒更新：關閉，只在有新動作時更新', auto: '每秒更新：自動，螢幕上鎖時暫停' }[arg] }
  })

  // ---- 面板：點區塊標題展開／收合 ----
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const t = await read($, turnAtom)
    const open = await read($, panelAtom)
    const cfg = await loadConfig($)
    const sections = panelSections(t, cfg, await $.session.cwd(), await homeDir($), Date.now())
    const cols = Math.max(20, e.props.bodyColumns - 3)
    if (sections.length === 0) return <Box><Text dimColor>最近一輪還沒有調用任何工具。</Text></Box>
    const areAllOpen = sections.every(s => isOpen(open, s.key))
    const setAll = () => update($, panelAtom, () => Object.fromEntries(sections.map(s => [s.key, !areAllOpen])))
    return (
      <Box flexDirection="column">
        <Button key="all" hotkey="a" plain dimColor onPress={setAll}>{areAllOpen ? '全部收合' : '全部展開'}</Button>
        <Box flexDirection="column" overflowY="scroll" paddingRight={3}>
          {sections.map(s => {
            const isShown = isOpen(open, s.key)
            return (
              <Box flexDirection="column">
                <Button key={s.key} label={s.title} plain onPress={() => update($, panelAtom, o => ({ ...o, [s.key]: !isShown }))}>
                  <Text bold color={s.isWarn ? hex(cfg.err) : hex(cfg.prefix)}>{`${isShown ? '▾' : '▸'} ${s.title} ${s.count}`}</Text>
                </Button>
                {isShown && s.rows.map(l => (
                  <Text wrap="truncate-end">{fitLine([['  ', cfg.dim], ...l], cols).map(x => <Text color={hex(x[1])}>{x[0]}</Text>)}</Text>
                ))}
              </Box>
            )
          })}
        </Box>
      </Box>
    )
  })

  // ---- /calls [N|all] [sum|log]：把最近 N 輪的紀錄與摘要印在對話裡 ----
  // 摘要放在紀錄下面：終端機印完停在最底，先看到的就是它
  on('command.run', { command: COMMAND }, async ($, e) => {
    const words = e.args.trim().split(/\s+/).filter(w => w !== '')
    const mode = words.find(w => w === 'sum' || w === 'log')
    const rest = words.filter(w => w !== mode)
    const arg = rest[0] ?? ''
    const want = arg === '' ? 1 : arg === 'all' ? Infinity : /^\d+$/.test(arg) ? Number(arg) : NaN
    if (!(want >= 1) || rest.length > 1) return { text: `用法：/${COMMAND} [輪數|all] [sum|log]，例如 /${COMMAND} 3 sum` }

    const t = await read($, turnAtom)
    const cfg = await loadConfig($)
    const turns = splitTurns(t?.hist ?? []).filter(x => x.items.length > 0)
    if (turns.length === 0) return { text: '這個 session 還沒有調用紀錄（resume 後只保留最後一輪）。' }

    const shown = turns.slice(-Math.min(want, turns.length))
    const [cwd, home, rules] = [await $.session.cwd(), await homeDir($), await read($, rulesAtom)]
    const pasts: Past[] = [...(await read($, pastAtom)).filter(p => p.startedAt !== t?.startedAt), ...(t === null ? [] : [t])]
      .sort((x, y) => x.startedAt - y.startedAt)
    const used = new Set<number>()
    // 指令的輸出會縮排 5 欄，再留一點餘裕
    const cols = Math.max(40, e.presentation.columns - 8)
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
      if (mode !== 'sum') {
        const { merged } = foldMerge([turn.items])
        if (merged.length === 0) out.push('（沒有工具調用）')
        else out.push('', ...recordTable(merged, cfg, cols), '')
      }
      if (mode === 'log') return
      // 這一輪的累計：開始時間不晚於這批紀錄的，取最近的一份
      const lastAt = turn.items[turn.items.length - 1]!.at
      const p = pasts.filter(x => x.startedAt <= lastAt).pop()
      if (p === undefined || used.has(p.startedAt)) { out.push('（這一輪的摘要已不保留）'); return }
      used.add(p.startedAt)
      out.push(...digest(p, turn.items, {
        cwd, home, cols, now: Date.now(), isRunning: t?.isRunning === true && p.startedAt === t.startedAt,
        rules: i === shown.length - 1 ? rules : [],   // 每輪都一樣，只列一次
      }))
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
    // 背景任務結束的通知
    if (e.origin?.kind === 'task-notification') {
      const ids = [...e.text.matchAll(/<task-id>([^<]+)<\/task-id>/g)].map(m => m[1])
      await mut($, t => {
        t.bg = t.bg.filter(b => !ids.includes(b.id))
        for (const a of t.agents) if (ids.includes(a.id)) a.endedAt ??= Date.now()
      }).catch(() => {})
    }
    const r = await next(e)
    const isBlocked = r.drop !== undefined || Date.now() - blockedAt < BLOCK_WINDOW_MS
    blockedAt = 0
    if (isBlocked) return r
    // 自己的指令只是翻看或切換顯示，不算新的一輪，否則累計列與紀錄會被它洗掉。
    const cmd = e.command?.name
    if (e.turnId === undefined && e.isMeta !== true && (cmd === undefined || ![COMMAND, FOLD_COMMAND, PANEL_COMMAND].includes(cmd))) {
      const now = Date.now()
      await update($, turnAtom, prev => {
        beforeSubmit = { turn: prev }
        const isWake = e.origin?.kind === 'task-notification'
        lastTurn = isWake ? null : prev
        return isWake ? wake(now, prev) : freshTurn(now, prev)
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
      await update($, turnAtom, t => (t === null || !t.isRunning ? wake(now, t) : t))
      startClock($)
      void publish($)
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
      stopClock()
      const prev = lastTurn
      lastTurn = null
      await mut($, t => {
        // 先標中斷再合併：回到上一次的樣子時，標記也要是上一次的
        t.isAborted = e.isAborted
        if (e.isAborted && prev !== null) Object.assign(t, clone(mergeAborted(prev, t)))
        t.isRunning = false
        t.endedAt = Date.now()
        t.live = null
        t.running = []
        t.lastEventAt = Date.now()
      })
      try {
        const t = await read($, turnAtom)
        const kept = t === null ? null : keepable(t)
        await update($, savedAtom, () => kept, { lasts: 'transcript' })
        if (t !== null) await update($, pastAtom, list => addPast(list, t))
      } catch {}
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
    if (e.agentId !== undefined) {
      const { agentId, model } = e
      void mut($, t => {
        const a = t.agents.find(x => x.id === agentId)
        if (a) { a.model = model; a.lastEventAt = Date.now() }
      }).catch(() => {})
      return yield* next(e)
    }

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

    push(t => {
      t.live = { phase: 'request', since: stepStart, chars: 0 }
      t.model = e.model
      t.effort = e.effort === undefined ? undefined : String(e.effort)
      t.lastEventAt = stepStart
    })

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

    const str = (v: unknown) => (typeof v === 'string' ? v : '')
    let facts: BashFacts | undefined
    let touched: string[] = []
    let before = new Map<string, boolean>()
    let times: Times = new Map()
    const inspect = async () => {
      const cwd = await $.session.cwd()
      setRoot(cwd)
      if (name !== 'Bash') return
      const f = parseBash(str(args.command), cwd, await homeDir($))
      facts = f
      touched = [...new Set([...f.writes, ...f.deletes])].filter(p => !isTemp(p)).slice(0, MAX_PROBE)
      before = await probe($, touched)
      const t = await read($, turnAtom)
      const use = e.agentId === undefined ? t?.use : t?.agents.find(x => x.id === e.agentId)?.use
      times = await timesOf($, toWatch(str(args.command), f, use, cwd, await homeDir($)).filter(p => !touched.includes(p)))
    }
    // 執行後的檔案狀態；不是 Bash 就沒有
    const bashAfter = async () => (facts ? { facts, before, after: touched.length > 0 ? await probe($, touched) : before } : undefined)
    // 工具結果，補上腳本改掉的檔案
    const resultOf = async (result: unknown) => (times.size > 0 ? withChanges(result, changesOf(times, await timesOf($, [...times.keys()]))) : result)

    // 子代理的工具不進主線的累計與紀錄，記在它自己的統計裡。
    if (e.agentId !== undefined) {
      const aid = e.agentId
      try {
        const cfg = await loadConfig($)
        await inspect()
        await mut($, t => {
          // 上網是例外：第一列沒有 Web 區塊就代表沒上網，漏算子代理會誤導
          for (const w of webTools(name, facts)) add(t.use.web, `${w}(代理)`)
          const a = t.agents.find(x => x.id === aid)
          if (a) { useStart(a.use, name, args, facts, cfg.ex); a.lastEventAt = start }
        })
      } catch {}
      const sr = await next(e)
      try {
        const cfg = await loadConfig($)
        const isError = sr.isError === true || sr.deny !== undefined
        const [bash, result] = [await bashAfter(), await resultOf(sr.result)]
        await mut($, t => {
          const a =t.agents.find(x => x.id === aid)
          if (!a) return
          const end = Date.now()
          useEnd(a.use, name, args, result, isError, cfg.ex, bash)
          record(a.use.log, { name, args, result, text: sr.deny ?? textOf(sr), isError, ms: end - start, at: end, facts }, cfg.ex)
          a.lastEventAt = end
        })
      } catch {}
      return sr
    }

    const id = e.tool_use_id
    const gen = genMs.get(id) ?? 0
    genMs.delete(id)

    try {
      const cfg = await loadConfig($)
      await inspect()
      await mut($, t => {
        useStart(t.use, name, args, facts, cfg.ex)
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
      const text = r.deny ?? textOf(r)
      const diff = isError ? undefined : diffOf(name, r.result)
      const [bash, result] = [await bashAfter(), await resultOf(r.result)]
      const rec = typeof r.result === 'object' && r.result !== null ? (r.result as { backgroundTaskId?: unknown; status?: unknown }) : undefined
      const web = webTools(name, facts)
      const detail = detailOf(name, args)
      await mut($, t => {
        const i = t.running.findIndex(x => x.id === id)
        const run = i >= 0 ? t.running.splice(i, 1)[0] : undefined
        // 前景的子代理到這裡就結束了；丟到背景的要等它自己回報
        if (rec?.status !== 'async_launched' && rec?.status !== 'remote_launched')
          for (const a of t.agents) if (a.parentId === id && !a.isOpaque) a.endedAt ??= end
        const task = str(rec?.backgroundTaskId)
        if (task !== '') t.bg.push({ id: task, name: param, start })
        // 手動停掉的背景任務
        if (!isError && (name === 'TaskStop' || name === 'KillShell')) {
          const stopped = str(args.task_id) || str(args.shell_id)
          t.bg = t.bg.filter(b => b.id !== stopped)
        }
        // 被 hook 擋下：別的外掛攔的在 deny；settings 裡的 hook 由 classic 事件記錄
        if (r.deny !== undefined && !isNotRun(r.deny)) t.blocked = { name, reason: reasonOf(r.deny).slice(0, 200) }
        else if (!isError && t.blocked?.name === name) t.blocked = null
        t.lastEventAt = end
        const ms = end - (run?.execAt ?? start)
        const slow = slowKind(name, facts)
        const item: HistItem = { kind: 'tool', id, name, param, attr: run?.attr ?? t.attr, isError, ms, genMs: gen, at: start - gen, slow, ...diff }
        if (detail !== '') item.detail = detail
        if (web.length > 0) item.web = web
        const phase = phaseOf(name, str(args.command), facts)
        if (phase) item.phase = phase
        // 同一個指令改了檔又跑測試時，行為鏈兩段都要有
        if (name === 'Bash' && hasEdits(result, facts)) { if (phase === '執行') item.phase = '修改'; else if (phase !== '修改') item.isEdit = true }
        if (run?.waitMs) item.waitMs = run.waitMs
        if (isError) item.why = reasonOf(text).slice(0, 200)
        t.hist.push(item)
        useEnd(t.use, name, args, result, isError, cfg.ex, bash)
        record(t.use.log, { name, args, result, text, isError, ms, at: end, facts }, cfg.ex)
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
        if (!run) return
        if (run.waitingSince !== undefined) run.waitMs = now - run.waitingSince
        run.execAt = now
        delete run.waitingSince
      }).catch(() => {})
    }
    return next(e)
  })

  // ---- 子代理：啟動時記下它的 id，之後它自己的 tool.call 才對得上 ----
  on('agent.spawn', async ($, e, next) => {
    const r = await next(e)
    try {
      if (r.deny === undefined) {
        const now = Date.now()
        // 沒有 agentId：在別處執行，內部的工具不會有事件，只能標明紀錄不完整
        const isOpaque = r.agentId === undefined
        await mut($, t => {
          t.agents.push({ id: r.agentId ?? e.tool_use_id, parentId: e.tool_use_id, type: e.subagentType, desc: e.description,
                          model: r.model, isOpaque, start: now, use: emptyUse(), lastEventAt: now })
        })
      }
    } catch {}
    return r
  })

  // ---- 子代理結束：背景的也會在這裡回報 ----
  on('agent.report', async ($, e, next) => {
    await mut($, t => {
      const a = t.agents.find(x => x.id === e.agentId)
      if (a) { a.endedAt = Date.now(); a.status = e.status }
    }).catch(() => {})
    return next(e)
  })

  // ---- settings 裡的 hook 擋下工具或不讓結束 ----
  // 只看得到「擋下」。hook 自己執行出錯但沒擋的，引擎不會告訴 mod。
  on('classic.PreToolUse', async ($, e, next) => {
    const r = await next(e)
    const reason = r.deny
    if (reason !== undefined) await mut($, t => { t.blocked = { name: String(e.tool), reason: reasonOf(reason).slice(0, 200) } }).catch(() => {})
    return r
  })
  on('classic.PostToolUse', async ($, e, next) => {
    const r = await next(e)
    const reason = r.block
    if (reason !== undefined) await mut($, t => { t.blocked = { name: e.tool_name, reason: reasonOf(reason).slice(0, 200) } }).catch(() => {})
    return r
  })

  // ---- 這一輪要結束時，引擎會列出還在跑的背景任務：以它為準，補上漏掉的、移除已經沒有的 ----
  on('classic.Stop', async ($, e, next) => {
    const r = await next(e)
    try {
      const tasks = e.background_tasks
      await mut($, t => {
        if (r.block !== undefined) t.blocked = { name: '結束回覆', reason: reasonOf(r.block).slice(0, 200) }
        if (!tasks) return
        const ids = new Set(tasks.map(x => x.id))
        t.bg = t.bg.filter(b => ids.has(b.id))
        for (const a of t.agents) if (!ids.has(a.id)) a.endedAt ??= Date.now()
        for (const x of tasks)
          if (x.type !== 'subagent' && !t.bg.some(b => b.id === x.id)) t.bg.push({ id: x.id, name: x.description, start: Date.now() })
      })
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

  // ---- 自動載入的規則檔：不是工具讀的，但每輪都在上下文裡 ----
  // 開場載入的（CLAUDE.md、@ 引用、記憶）在 prompt.context；讀到子目錄才載入的在 InstructionsLoaded
  on('prompt.context', async ($, e, next) => {
    const r = await next(e)
    await addRules($, (r.instructionFiles ?? e.instructionFiles ?? []).map(f => f.path))
    return r
  })
  on('classic.InstructionsLoaded', async ($, e, next) => {
    await addRules($, [e.file_path])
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
