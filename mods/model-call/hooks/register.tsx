// model-call —— 在提示框上方的 band 顯示本輪調用了什麼
//
// 這是 statusline-model-call 的 mod 版。由下往上長，與 CLI 的對話一樣：
//
//   ────────────────────────────────────────────
//    ✻ 思考  ·  8s                                                   ← 紀錄（舊的在上）
//    ✔ Read  model-call.sh  ·  1s
//    ● zsh-rule ▸ Write  review.py  ·  生成中 120 行  ·  12s         ← 進行中（● 每秒閃爍）
//   ────────────────────────────────────────────
//   ⏵⏵ model-call  🔧 Bash×3 Read×2 │ 🎯 zsh-rule │ 🪝 PreToolUse×3  [展開]   ← 本輪累計
//
// 差別在資料來源：舊版每秒解析整份 transcript，而 transcript 以「區塊」為單位
// 落地，Write 生成檔案內容的那段時間什麼都看不到。這裡全部改由事件驅動：
//   prompt.submit / turn.start / turn.complete  —— 這一輪的起訖
//   turn.step（串流）                           —— 正在思考、回覆，或生成哪個工具的參數
//   tool.call                                    —— 工具的開始、結束、成敗
//   skill.prompt                                 —— 歸屬的 skill
//   classic.*                                    —— settings 裡的 hook
//
// 設定沿用舊版的 ~/.claude/statusline-model-call/config.sh（排除清單、配色、筆數）。
// 展開收合改為純手動：點累計列尾端的按鈕切換，不再跟著 agent 忙閒自動收合，
// 也不再讀舊版的 fold 檔。

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { HistItem, Turn } from '../types'

const turnAtom = atom({ plugin: 'model-call', key: 'turn' } as const, null)
// 每秒加一，只在這一輪還在跑時推進，讓耗時與 loading 動畫跟著跳。
const tickAtom = atom({ plugin: 'model-call', key: 'tick' } as const, 0)
// 紀錄展開或收合：只由使用者點按鈕切換，不跟著 agent 忙閒走。
// 另存一份在 $.store，跨 session 保留上次的選擇。
const expandedAtom = atom({ plugin: 'model-call', key: 'isExpanded' } as const, true)
const STORE_EXPANDED = 'isExpanded'

const HIST_KEEP = 40
const STREAM_THROTTLE_MS = 300

// ============================================================
// 設定：預設值與舊版 model-call.sh 相同，config.sh 有寫就覆寫
// ============================================================
type Config = {
  prefix: string; spin: string; dim: string; sep: string
  tool: string; main: string; ok: string; err: string
  palette: string[]
  spinner: string[]
  showInflight: boolean; showLast: boolean
  maxlen: number; histLines: number; thinkMinSec: number
  ex: { hook: string[]; tool: string[]; skill: string[]; mcp: string[]; agent: string[] }
}

const DEFAULTS: Config = {
  prefix: '204;113;120', spin: '189;237;224', dim: '124;135;156', sep: '76;86;106',
  tool: '155;166;190', main: '220;223;228', ok: '140;173;145', err: '203;115;115',
  palette: ['237;194;196', '164;190;243', '199;217;183', '155;194;200', '190;183;164'],
  spinner: ['.  ', '.. ', '...', '   '],
  showInflight: true, showLast: true,
  maxlen: 0, histLines: 5, thinkMinSec: 1,
  ex: { hook: [], tool: [], skill: [], mcp: [], agent: [] },
}

// 只認 config.sh 用得到的兩種寫法：NAME=值 與 NAME=( "a" "b" )。
function parseConfig(src: string): Config {
  const text = src.split('\n').map(l => (/^\s*#/.test(l) ? '' : l.replace(/\s+#.*$/, ''))).join('\n')
  const arrays: Record<string, string[]> = {}
  for (const m of text.matchAll(/^\s*(\w+)=\(([\s\S]*?)\)/gm)) {
    const name = m[1]
    if (name === undefined) continue
    arrays[name] = [...(m[2] ?? '').matchAll(/"([^"]*)"|'([^']*)'/g)].map(x => x[1] ?? x[2] ?? '')
  }
  const scalars: Record<string, string> = {}
  for (const m of text.matchAll(/^\s*(\w+)=(?!\()("([^"]*)"|'([^']*)'|(\S+))/gm)) {
    const name = m[1]
    if (name === undefined) continue
    scalars[name] = m[3] ?? m[4] ?? m[5] ?? ''
  }
  const s = (k: string, d: string) => scalars[k] ?? d
  const n = (k: string, d: number) => (scalars[k] !== undefined && /^\d+$/.test(scalars[k]!) ? Number(scalars[k]) : d)
  const a = (k: string, d: string[]) => arrays[k] ?? d
  return {
    prefix: s('C_PREFIX', DEFAULTS.prefix), spin: s('C_SPIN', DEFAULTS.spin),
    dim: s('C_DIM', DEFAULTS.dim), sep: s('C_SEP', DEFAULTS.sep),
    tool: s('C_TOOL', DEFAULTS.tool), main: s('C_MAIN', DEFAULTS.main),
    ok: s('C_OK', DEFAULTS.ok), err: s('C_ERR', DEFAULTS.err),
    palette: a('PALETTE', DEFAULTS.palette).filter(x => x.length > 0),
    spinner: a('SPINNER_FRAMES', DEFAULTS.spinner),
    showInflight: s('SHOW_INFLIGHT', '1') !== '0', showLast: s('SHOW_LAST', '1') !== '0',
    maxlen: n('INFLIGHT_MAXLEN', 0), histLines: n('HISTORY_LINES', 5), thinkMinSec: n('THINK_MIN_SEC', 1),
    ex: {
      hook: a('EXCLUDE_HOOK', []), tool: a('EXCLUDE_TOOL', []), skill: a('EXCLUDE_SKILL', []),
      mcp: a('EXCLUDE_MCP', []), agent: a('EXCLUDE_AGENT', []),
    },
  }
}

async function baseDir($: EngineInterface): Promise<string> {
  return (await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${await $.env.get('HOME')}/.claude`
}

async function loadConfig($: EngineInterface): Promise<Config> {
  try {
    return parseConfig(await $.fs.read(`${await baseDir($)}/statusline-model-call/config.sh`))
  } catch {
    return DEFAULTS
  }
}

// 純關鍵字比對，含有任一個即排除。
const excluded = (s: string, list: string[]) => list.some(k => s.includes(k))

// ============================================================
// 主參數：與舊版 jq 的 mainparam 同一套優先序
// ============================================================
function mainParam(name: string, i: Record<string, unknown>): string {
  const str = (v: unknown) => (typeof v === 'string' ? v : '')
  if (str(i.description)) return str(i.description)
  if (name.startsWith('mcp__')) return name.split('__')[2] ?? ''
  if (['Read', 'Edit', 'Write', 'NotebookEdit'].includes(name))
    return (str(i.file_path) || str(i.notebook_path)).split('/').pop() ?? ''
  if (name === 'Grep' || name === 'Glob') return str(i.pattern)
  if (name === 'WebSearch' || name === 'ToolSearch') return str(i.query)
  if (name === 'WebFetch') return str(i.url).replace(/^https?:\/\//, '').split('/')[0] ?? ''
  if (name === 'Skill') return str(i.skill)
  if (name === 'Task' || name === 'Agent') return str(i.subagent_type)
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
const DIFF_TOOLS = ['Edit', 'Write']

function diffOf(name: string, result: unknown): { add: number; del: number } | undefined {
  if (!DIFF_TOOLS.includes(name) || typeof result !== 'object' || result === null) return undefined
  const r = result as { type?: string; content?: string; structuredPatch?: { lines?: string[] }[] }
  let add = 0, del = 0
  for (const hunk of r.structuredPatch ?? [])
    for (const l of hunk.lines ?? []) {
      if (l.startsWith('+')) add += 1
      else if (l.startsWith('-')) del += 1
    }
  if (add === 0 && del === 0 && r.type === 'create' && typeof r.content === 'string')
    add = r.content.length === 0 ? 0 : r.content.replace(/\n$/, '').split('\n').length
  return { add, del }
}

// MCP 顯示 server 段，其餘就是工具名本身。
const toolLabel = (name: string) => (name.startsWith('mcp__') ? name.split('__')[1] ?? name : name)

// ============================================================
// 狀態寫入
// ============================================================
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T

// 新的一輪：累計歸零，紀錄則接續上一輪，中間插一條分隔線。
// 上一輪什麼都沒留下（或結尾已經是分隔線）就不必再插。
function freshTurn(now: number, prev: Turn | null): Turn {
  const hist = prev?.hist ?? []
  const last = hist[hist.length - 1]
  return {
    startedAt: now, isRunning: true, lastEventAt: now, attr: '',
    counts: { builtin: [], skill: [], mcp: [], agent: [], hook: [], think: 0 },
    live: null, running: [], agents: [],
    hist: last === undefined || last.kind === 'divider' ? hist : [...hist, { kind: 'divider', at: now }],
  }
}

function mut($: EngineInterface, fn: (t: Turn) => void) {
  return update($, turnAtom, t => {
    if (t === null) return t
    const c = clone(t)
    fn(c)
    if (c.hist.length > HIST_KEEP) c.hist.splice(0, c.hist.length - HIST_KEEP)
    return c
  })
}

// 工具參數的生成時間：串流裡量到，tool.call 開始時取走。只是過渡用，放模組變數即可。
const genMs = new Map<string, number>()
// ============================================================
// settings hook 的計數
//
// mod 看得到 classic.<Event> 被觸發，但看不到「設定裡有沒有 hook 真的跑了」。
// 所以讀 settings 的 hooks，事件有對應、matcher 也吻合時，依指令條數計次。
// 舊版的排除規則比對「指令全文 + 事件名」，這裡照做。
// ============================================================
type HookEntry = { matcher?: string; hooks?: { command?: string }[] }

async function hookHits($: EngineInterface, event: string, tool: string | undefined, ex: string[]): Promise<number> {
  let all: Record<string, HookEntry[]> | undefined
  try { all = (await $.settings.read({ key: 'hooks' })) as Record<string, HookEntry[]> | undefined } catch { return 0 }
  let n = 0
  for (const entry of all?.[event] ?? []) {
    const m = entry.matcher ?? ''
    if (tool !== undefined && m !== '' && m !== '*') {
      let hit = false
      try { hit = new RegExp(`^(?:${m})$`).test(tool) } catch { hit = m === tool }
      if (!hit) continue
    }
    for (const h of entry.hooks ?? []) if (!excluded(`${h.command ?? ''} ${event}`, ex)) n += 1
  }
  return n
}

async function countHook($: EngineInterface, event: string, tool?: string) {
  try {
    const cfg = await loadConfig($)
    const n = await hookHits($, event, tool, cfg.ex.hook)
    if (n > 0) await mut($, t => { for (let k = 0; k < n; k++) t.counts.hook.push(event) })
  } catch {}
}

// ============================================================
// 顯示寬度（CJK、全形、emoji 佔兩欄），與舊版相同的區段
// ============================================================
function cw(c: number): number {
  return (c >= 0x1100 && c <= 0x115f) || (c >= 0x231a && c <= 0x231b) || (c >= 0x23e9 && c <= 0x23f3)
    || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff)
    || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6)
    || (c >= 0x1f300 && c <= 0x1faff) || (c >= 0x20000 && c <= 0x3fffd) ? 2 : 1
}
const dwidth = (s: string) => [...s].reduce((w, ch) => w + cw(ch.codePointAt(0) ?? 0), 0)

function truncw(s: string, w: number): string {
  if (dwidth(s) <= w) return s
  if (w < 1) return ''
  let out = '', used = 0
  for (const ch of s) {
    const c = cw(ch.codePointAt(0) ?? 0)
    if (used + c > w - 1) break
    out += ch; used += c
  }
  return out + '…'
}

const fmt = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60}s`
}
const kchars = (n: number) => (n >= 1000 ? `${Math.floor(n / 100) / 10}k` : `${n}`)

// "R;G;B" → "#rrggbb"
const hex = (rgb: string) =>
  '#' + rgb.split(';').map(x => Math.max(0, Math.min(255, Number(x) || 0)).toString(16).padStart(2, '0')).join('')

// 一行 = 一串 [文字, 顏色]
type Seg = [string, string]
type Line = Seg[]

// 聚合成 "名稱×次數"（次數為 1 時省略），依名稱排序，與舊版 group_by 一致。
function tally(items: string[], c: string, dim: string): Line {
  const counts = new Map<string, number>()
  for (const x of [...items].sort()) counts.set(x, (counts.get(x) ?? 0) + 1)
  const out: Line = []
  let first = true
  for (const [name, k] of counts) {
    if (!first) out.push([' ', dim])
    first = false
    out.push([name, c])
    if (k > 1) out.push([`×${k}`, dim])
  }
  return out
}

// ============================================================
// 註冊
// ============================================================
export const register: Register = on => {
  // ---- 計時：這一輪在跑時每秒推進 tick，band 讀了它就會跟著重畫 ----
  on('session.start', async ($, e, next) => {
    try {
      const saved = await $.store.get(STORE_EXPANDED)
      if (typeof saved === 'boolean') await update($, expandedAtom, () => saved)
    } catch {}
    $.clock.every(1000, () => {
      void (async () => {
        const t = await read($, turnAtom)
        if (t?.isRunning) await update($, tickAtom, n => n + 1)
      })().catch(() => {})
    })
    return next(e)
  })

  // ---- 一輪的開始：閒置時送出的提問（不是插進進行中那一輪的） ----
  on('prompt.submit', async ($, e, next) => {
    if (e.turnId === undefined && e.isMeta !== true) {
      const now = Date.now()
      const cmd = e.command?.name
      const cfg = cmd !== undefined ? await loadConfig($) : DEFAULTS
      await update($, turnAtom, prev => {
        const t = freshTurn(now, prev)
        if (cmd !== undefined && !excluded(cmd, cfg.ex.skill)) t.counts.skill.push(cmd)
        return t
      })
    }
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      const now = Date.now()
      await update($, turnAtom, t => {
        // 沒經過 prompt.submit 就開始的一輪（例如背景任務喚醒）也要有紀錄。
        if (t === null || !t.isRunning) return freshTurn(now, t)
        return t
      })
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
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
      if (o.kind === 'thinking') {
        const ms = now - o.start
        if (ms >= cfg.thinkMinSec * 1000) {
          push(t => {
            t.hist.push({ kind: 'think', ms, at: o.start })
            t.counts.think += 1
          })
        }
      } else if (o.kind === 'text') {
        const ms = now - o.start, chars = o.json.length
        if (chars > 0) push(t => { t.hist.push({ kind: 'reply', ms, chars, at: o.start }) })
      } else if (o.kind === 'tool' && o.id !== undefined) {
        genMs.set(o.id, now - o.start)
      }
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

    // 第一個區塊不是思考（直接寫文字或呼叫工具）時，請求送出到它之間
    // 那段「思考中」沒有區塊可以收尾，進行中那一列會憑空消失。
    // 把這段也記成一筆思考，消失的那一列就有紀錄頂上，列數不會忽多忽少。
    const recordPreamble = (now: number) => {
      const ms = now - stepStart
      if (ms < cfg.thinkMinSec * 1000) return
      push(t => {
        t.hist.push({ kind: 'think', ms, at: stepStart })
        t.counts.think += 1
      })
    }

    const see = (c: any) => {
      const now = Date.now()
      if (!hadBlock && (c.kind === 'text' || c.kind === 'tool')) recordPreamble(now)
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
        const p = streamParam(open.name ?? '', open.json)
        const isNewParam = p !== open.param
        open.param = p
        if (isNewParam || now - lastPush >= STREAM_THROTTLE_MS) {
          lastPush = now
          const chars = open.json.length
          // JSON 裡的換行是跳脫過的 \n，數它就是內容目前的行數。
          const lines = DIFF_TOOLS.includes(open.name ?? '') ? (open.json.match(/\\n/g)?.length ?? 0) + 1 : undefined
          push(t => {
            if (t.live?.phase === 'tool') { t.live.param = p; t.live.chars = chars; t.live.lines = lines }
          })
        }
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

  // ---- 工具：進出之間就是執行時間，結果帶成敗 ----
  on('tool.call', async ($, e, next) => {
    // 子代理的工具不進主線的累計與紀錄，只更新它自己那一列「正在做什麼」。
    if (e.agentId !== undefined) {
      const aid = e.agentId
      const sname = String(e.tool)
      const sparam = mainParam(sname, e as unknown as Record<string, unknown>)
      const sstart = Date.now()
      await mut($, t => {
        const a = t.agents.find(x => x.id === aid)
        if (a) { a.calls += 1; a.cur = { name: sname, param: sparam, start: sstart }; a.lastEventAt = sstart }
      }).catch(() => {})
      const sr = await next(e)
      await mut($, t => {
        const a = t.agents.find(x => x.id === aid)
        if (a) { a.cur = null; a.lastEventAt = Date.now() }
      }).catch(() => {})
      return sr
    }

    const name = String(e.tool)
    const id = e.tool_use_id
    const args = e as unknown as Record<string, unknown>
    const param = mainParam(name, args)
    const start = Date.now()
    const gen = genMs.get(id) ?? 0
    genMs.delete(id)

    try {
      const cfg = await loadConfig($)
      await mut($, t => {
        if (name.startsWith('mcp__')) {
          const server = name.split('__')[1] ?? name
          if (!excluded(server, cfg.ex.mcp)) t.counts.mcp.push(server)
        } else if (name === 'Skill') {
          const s = typeof args.skill === 'string' ? args.skill : '?'
          if (!excluded(s, cfg.ex.skill)) t.counts.skill.push(s)
        } else if (name === 'Agent' || name === 'Task') {
          const a = typeof args.subagent_type === 'string' ? args.subagent_type : 'general-purpose'
          if (!excluded(a, cfg.ex.agent)) t.counts.agent.push(a)
        } else if (!excluded(name, cfg.ex.tool)) {
          t.counts.builtin.push(name)
        }
        t.live = null
        t.running.push({ id, name, param, attr: t.attr, start, genMs: gen })
        t.lastEventAt = start
      })
    } catch {}

    const r = await next(e)

    try {
      const end = Date.now()
      const isError = r.isError === true || r.deny !== undefined
      const diff = isError ? undefined : diffOf(name, r.result)
      await mut($, t => {
        const i = t.running.findIndex(x => x.id === id)
        const run = i >= 0 ? t.running.splice(i, 1)[0] : undefined
        t.agents = t.agents.filter(a => a.parentId !== id)
        const item: HistItem = {
          kind: 'tool', name, param, attr: run?.attr ?? t.attr, isError,
          ms: end - start, genMs: gen, at: start - gen, ...diff,
        }
        t.hist.push(item)
        t.lastEventAt = end
      })
    } catch {}
    return r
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
  // 這個事件沒有 tool_use_id，以工具名對回主線還在跑、尚未標記的那一筆。
  // 核准之後的事件抓不到，所以標記會一直留到這個工具跑完為止。
  on('classic.PermissionRequest', async ($, e, next) => {
    try {
      const now = Date.now()
      await mut($, t => {
        const r = t.running.find(x => x.name === e.tool_name && x.waitingSince === undefined)
        if (r) r.waitingSince = now
      })
    } catch {}
    return next(e)
  })

  // ---- settings 裡的 hook ----
  // hook 必須寫成函式字面值（validate 的規定），共用的部分放在 countHook。
  on('classic.UserPromptSubmit', async ($, e, next) => { await countHook($, 'UserPromptSubmit'); return next(e) })
  on('classic.PreToolUse', async ($, e, next) => { await countHook($, 'PreToolUse', String(e.tool)); return next(e) })
  on('classic.PostToolUse', async ($, e, next) => { await countHook($, 'PostToolUse', e.tool_name); return next(e) })
  on('classic.Stop', async ($, e, next) => { await countHook($, 'Stop'); return next(e) })
  on('classic.Notification', async ($, e, next) => { await countHook($, 'Notification'); return next(e) })

  // ---- 藏起每輪結尾的「✻ Cooked for 49s」 ----
  // 這一輪做了什麼、花多久，band 已經有了，那一行只是佔版面。
  // 兩種情況照舊顯示：ctrl+o 的完整紀錄，以及它在提示「還在等背景代理」時。
  on('ui.render', { component: 'TurnDuration' }, async ($, e, next) => {
    if (e.props.isExpanded === true || e.props.waitingFor !== undefined) return next(e)
    const { Box } = $.ui.resolve(e)
    return <Box display="none" />
  })

  // ---- 繪製 ----
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)

    const t = await read($, turnAtom)
    const tick = await read($, tickAtom)
    const isExpanded = await read($, expandedAtom)
    const cfg = await loadConfig($)
    // 左邊留白，與 statusLine 的縮排對齊，不貼著終端機邊緣。
    const PAD = 2
    const cols = e.props.bodyColumns - PAD
    const now = Date.now()
    const C = {
      prefix: hex(cfg.prefix), spin: hex(cfg.spin), dim: hex(cfg.dim), sep: hex(cfg.sep),
      tool: hex(cfg.tool), main: hex(cfg.main), ok: hex(cfg.ok), err: hex(cfg.err),
    }
    // 由下往上長，與 CLI 的對話一樣：舊的紀錄在上、新的貼著底部，
    // 當前那一行在紀錄下方，本輪累計固定在最底下。
    const lines: Line[] = []

    // ---- 累計列（最後才放進 lines，排在最底） ----
    // 前綴 ⏵⏵ model-call 另外畫成按鈕，這裡只放它後面的部分。
    const line1: Line = [['  ', C.dim]]
    const segs = t === null ? [] : [
      { emoji: '🔧', items: t.counts.builtin },
      { emoji: '🎯', items: t.counts.skill },
      { emoji: '🔌', items: t.counts.mcp },
      { emoji: '🤖', items: t.counts.agent },
      { emoji: '🪝', items: t.counts.hook },
      { emoji: '💭', items: Array<string>(t.counts.think).fill('思考') },
    ].filter(s => s.items.length > 0)
    segs.forEach((s, i) => {
      if (i > 0) line1.push([' ', C.dim], ['│', C.sep], [' ', C.dim])
      line1.push([`${s.emoji} `, C.dim], ...tally(s.items, hex(cfg.palette[i % cfg.palette.length] ?? cfg.dim), C.dim))
    })
    const isRunning = t?.isRunning === true
    if (segs.length === 0) line1.push(['-', C.dim])
    // 開合狀態只是標示；要切換是點左邊的 ⏵⏵ model-call。
    line1.push(['  ', C.dim], [isExpanded ? '[展開]' : '[收合]', C.dim])

    // 共用排版：<記號> <歸屬 ▸> <工具>  <主參數>  <+增 −刪>  ·  <尾巴>
    // 主參數吃掉剩下的寬度，放不下才截斷。
    const row = (mark: string, markC: string, attr: string, name: string, param: string, tail: string,
                 diff?: { add?: number; del?: number }, count = 1): Line => {
      const a = attr.includes(':') ? attr.split(':').pop() ?? attr : attr
      const tool = toolLabel(name)
      const times = count > 1 ? `×${count}` : ''
      const hasDiff = diff?.add !== undefined || diff?.del !== undefined
      const plus = `+${diff?.add ?? 0}`, minus = `−${diff?.del ?? 0}`
      const rest = `${mark} ${a ? `${a} ▸ ` : ''}${tool}${times}  ${hasDiff ? `  ${plus} ${minus}` : ''}${tail ? `  ·  ${tail}` : ''}`
      let room = cols - dwidth(rest)
      if (cfg.maxlen > 0 && cfg.maxlen < room) room = cfg.maxlen
      const m = truncw(param, room)
      const out: Line = [[mark, markC], [' ', C.dim]]
      if (a) out.push([a, C.dim], [' ▸ ', C.sep])
      out.push([tool, C.tool])
      if (times) out.push([times, C.dim])
      if (m) out.push(['  ', C.dim], [m, C.main])
      if (hasDiff) out.push(['  ', C.dim], [plus, C.ok], [' ', C.dim], [minus, C.err])
      if (tail) out.push(['  ·  ', C.sep], [tail, C.dim])
      return out
    }
    // 進行中那一列（工具、思考都一樣）用一個閃爍的點，每秒亮暗交替，
    // 結束時原地換成紀錄的圖示：工具 ● → ✔ / ✘，思考 ● → ✻。
    // 紀錄列的圖示一律「前面一格 + 單寬符號」，● 與 ✔ 在同一欄。
    const LIVE = tick % 2 === 0 ? ' ●' : '  '
    const phaseRow = (label: string, since: number): Line =>
      [[LIVE, C.spin], [' ', C.dim], [label, C.dim], ['  ·  ', C.sep], [fmt(now - since), C.dim]]
    // 工具那一行的耗時：思考 + 生成 + 執行。思考 = 呼叫這個工具之前的那段思考，
    // 生成 = 模型把參數寫出來的時間，執行 = 工具實際跑的時間。
    // 不到一秒的段落省略；只剩最後一段時就只寫秒數。文字回覆的最後一段叫「回覆」。
    const timeTail = (think: number, gen: number, exec: string, label = '執行') => {
      const pre = [think >= 1000 ? `思考 ${fmt(think)}` : '', gen >= 1000 ? `生成 ${fmt(gen)}` : ''].filter(s => s !== '')
      return pre.length === 0 ? exec : [...pre, `${label} ${exec}`].join(' + ')
    }
    // 還在等工具跑完的那段思考，由當前列帶著（見歷史段的說明）。
    let pendingThink = 0

    // ---- 歷史：展開時 histLines 筆，收合時 1 筆；舊的在上、新的在下 ----
    if (t !== null && cfg.showLast) {
      // 以輪（LLM 一次回覆到停止）為單位。分隔線就是輪的邊界。
      //   收工時：只顯示剛結束的這一輪。
      //   進行中：上一輪的先留著，這一輪的接在下面長；等這一輪停止才清掉上一輪。
      // 不在送出提問、或這一輪第一筆紀錄出現時就整批換掉，切換只發生在
      // 回覆停止這個本來就預期畫面會變的時間點。
      const all = [...t.hist].sort((x, y) => x.at - y.at)
      const segs: Exclude<HistItem, { kind: 'divider' }>[][] = [[]]
      for (const h of all) {
        if (h.kind === 'divider') segs.push([])
        else segs[segs.length - 1]!.push(h)
      }
      const cur = segs[segs.length - 1] ?? []
      const prev = [...segs.slice(0, -1)].reverse().find(s => s.length > 0) ?? []
      const shownSegs = isRunning ? [prev, cur] : [[...segs].reverse().find(s => s.length > 0) ?? []]

      // 思考後面接著工具或文字回覆：思考的秒數併進下一行（思考 + 生成 + 執行、
      // 思考 + 回覆），不另佔一列。後面什麼都沒接的思考（被中斷等）才單獨成 ✻ 一列。
      // 沒接在思考後面的文字回覆不畫：它不是調用，只是順口說明。
      // 這一輪最後一段思考若還在等它的工具或回覆結束，先交給當前列帶著（pendingThink），
      // 結束時當前列原地變成紀錄，秒數一路跟著，不會先冒出 ✻ 再縮掉。
      type Merged = Exclude<HistItem, { kind: 'divider' }> & { count: number; think: number }
      const hasLiveNext = t.running[0] !== undefined || t.live?.phase === 'tool' || t.live?.phase === 'text'
      const folded = shownSegs.map((seg, si) => {
        const out: Merged[] = []
        let carry: Extract<HistItem, { kind: 'think' }> | null = null
        for (const h of seg) {
          if (h.kind === 'think') {
            if (carry) out.push({ ...carry, count: 1, think: 0 })
            carry = h
            continue
          }
          if (h.kind !== 'reply' || carry) out.push({ ...h, count: 1, think: carry?.ms ?? 0 })
          carry = null
        }
        if (carry) {
          if (isRunning && si === shownSegs.length - 1 && hasLiveNext) pendingThink = carry.ms
          else out.push({ ...carry, count: 1, think: 0 })
        }
        return out
      })

      // 同一輪裡對同一個檔案的 Edit / Write 合併成一行：次數、增刪行數、耗時加總。
      // 一行一行列出來只看得出「一直在改同一個檔」，合成一行反而有代表性。
      // 合併只在同一輪之內，不跨輪。
      const merged: Merged[] = []
      for (const seg of folded) {
        const byFile = new Map<string, Merged>()
        for (const h of seg) {
          if (h.kind === 'tool' && DIFF_TOOLS.includes(h.name) && h.param !== '') {
            const key = `${h.name}\u0000${h.param}`
            const m = byFile.get(key)
            if (m && m.kind === 'tool') {
              m.count += 1
              m.add = (m.add ?? 0) + (h.add ?? 0)
              m.del = (m.del ?? 0) + (h.del ?? 0)
              m.ms += h.ms
              m.genMs += h.genMs
              m.think += h.think
              m.isError = m.isError || h.isError
              m.at = h.at   // 排在最後一次修改的位置
              continue
            }
            byFile.set(key, h)
          }
          merged.push(h)
        }
      }

      // 收合 = 完全不顯示紀錄（只留當前列與累計列）。
      const n = isExpanded ? cfg.histLines : 0
      for (const h of n === 0 ? [] : merged.sort((x, y) => x.at - y.at).slice(-n)) {
        if (h.kind === 'think') {
          // 💭 是雙寬 emoji，與 ✔ ● 對不齊，紀錄列改用單寬的 ✻（CC 自己的思考動畫也是它）。
          lines.push([[' ✻', C.spin], [' ', C.dim], ['思考', C.tool], ['  ·  ', C.sep], [fmt(h.ms), C.dim]])
        } else if (h.kind === 'reply') {
          lines.push(row(' ✔', C.ok, '', '回覆', `${kchars(h.chars)} 字`, timeTail(h.think, 0, fmt(h.ms), '回覆')))
        } else {
          const tail = timeTail(h.think, h.genMs, fmt(h.ms))
          // 圖示都是單寬，前面補一格，讓工具名與其他列對齊。
          lines.push(row(h.isError ? ' ✘' : ' ✔', h.isError ? C.err : C.ok, h.attr, h.name, h.param, tail,
                         { add: h.add, del: h.del }, h.count))
        }
      }
    }

    // ---- 當前：貼在紀錄下方 ----
    // 進行中的這一列結束時，會原地變成最新的一筆紀錄（工具 → ✔、思考 → ✻），
    // 一進一出列數不變，所以不需要另外佔位。
    if (t !== null && cfg.showInflight && isRunning) {
      const cur = t.running[0]
      const lv = t.live
      if (cur?.waitingSince !== undefined)
        lines.push(row(LIVE, C.spin, '等你核准', cur.name, cur.param, timeTail(pendingThink, 0, fmt(now - cur.waitingSince)).replace('執行 ', '等 ')))
      // 與結束後的紀錄同一種寫法，結束時只換圖示、秒數停住。
      else if (cur) lines.push(row(LIVE, C.spin, cur.attr, cur.name, cur.param, timeTail(pendingThink, cur.genMs, fmt(now - cur.start))))
      else if (lv?.phase === 'tool') {
        const size = lv.lines !== undefined ? `${lv.lines} 行` : `${kchars(lv.chars)} 字`
        const think = pendingThink >= 1000 ? `思考 ${fmt(pendingThink)} + ` : ''
        lines.push(row(LIVE, C.spin, t.attr, lv.name ?? '', lv.param ?? '', `${think}生成中 ${size}  ·  ${fmt(now - lv.since)}`))
      }
      else if (lv?.phase === 'thinking') lines.push(phaseRow('思考中', lv.since))
      // 回覆中：接在思考後面的，由思考中那一列原地轉成回覆中，帶著思考秒數，
      // 結束時再原地變成 ✔ 回覆。沒接在思考後面的不顯示：它不是調用。
      else if (lv?.phase === 'text') {
        if (pendingThink > 0)
          lines.push(row(LIVE, C.spin, '', '回覆中', `${kchars(lv.chars)} 字`, timeTail(pendingThink, 0, fmt(now - lv.since), '回覆')))
      }
      // 請求送出後、第一個片段到之前，遠端已經在讀對話、開始思考，一併算思考中。
      else if (lv?.phase === 'request') lines.push(phaseRow('思考中', lv.since))
      else lines.push(phaseRow('思考中', t.lastEventAt))

      // 子代理各佔一列，貼在當前列下方：它是誰、在做哪件事、此刻用哪個工具。
      //   ↳ 🤖 Explore  找出設定檔 ▸ Grep  turn.step  ·  3s  ·  第 12 次
      for (const a of t.agents) {
        const head: Line = [['  ↳ ', C.sep], ['🤖 ', C.dim], [a.type, C.tool]]
        if (a.desc) head.push(['  ', C.dim], [a.desc, C.dim])
        if (a.cur) {
          const label = toolLabel(a.cur.name)
          const tail = `  ·  ${fmt(now - a.cur.start)}  ·  第 ${a.calls} 次`
          const used = dwidth(head.map(s => s[0]).join('') + ` ▸ ${label}  ` + tail)
          const p = truncw(a.cur.param, cols - used)
          head.push([' ▸ ', C.sep], [label, C.tool])
          if (p) head.push(['  ', C.dim], [p, C.main])
          head.push(['  ·  ', C.sep], [fmt(now - a.cur.start), C.dim], ['  ·  ', C.sep], [`第 ${a.calls} 次`, C.dim])
        } else {
          head.push(['  ·  ', C.sep], [`思考中 ${fmt(now - a.lastEventAt)}`, C.dim])
          if (a.calls > 0) head.push(['  ·  ', C.sep], [`已用 ${a.calls} 次工具`, C.dim])
        }
        lines.push(head)
      }
    }

    // 高度不夠時自己挑：band 與提示框共用畫面底部（最多半個終端機高），
    // 輸入多行時留給 band 的列數會變少。超出的話 CC 只顯示最上面幾列，
    // 最重要的累計列反而被擠掉，所以由下往上保留：累計列、當前列、
    // 再來才是紀錄，紀錄從最舊的開始捨棄。
    // 上緣的邊界線、累計列上方的分隔線各佔一列。空間不夠時先讓出上緣線，
    // 再讓出分隔線；紀錄與當前列至少要有一列，分隔線才有意義。
    const hasBorder = e.props.maxRows >= 2
    const hasSep = lines.length > 0 && e.props.maxRows >= 3
    const room = Math.max(0, e.props.maxRows - 1 - (hasBorder ? 1 : 0) - (hasSep ? 1 : 0))
    const shown = room === 0 ? [] : lines.slice(-room)
    const rule = (key: string) => draw([['─'.repeat(Math.max(0, cols)), C.sep]], key)

    const { Box, Button, Text } = $.ui.resolve(e)
    const draw = (l: Line, key: string) => (
      <Text key={key} wrap="truncate-end">
        {l.map(([s, c], j) => <Text key={`s${j}`} color={c}>{s}</Text>)}
      </Text>
    )

    // 開合：點 ⏵⏵ model-call 本身就切換（全螢幕版面才收得到點擊）。
    // 用 plain 拿掉 [ ] 外框，平常看起來與文字無異；滑鼠指著時會反白，
    // 那是引擎對 Button 的固定行為，關不掉。
    const toggle = async () => {
      const v = await update($, expandedAtom, x => !x)
      await $.store.set(STORE_EXPANDED, v).catch(() => {})
    }

    return (
      <Box flexDirection="column" paddingLeft={PAD}>
        {hasBorder && rule('border')}
        {shown.map((l, i) => draw(l, `l${i}`))}
        {hasSep && shown.length > 0 && rule('sep')}
        <Box flexDirection="row">
          <Box flexShrink={0}>
            <Button key="fold" plain onPress={toggle}>
              <Text color={C.prefix}>⏵⏵ model-call</Text>
            </Button>
          </Box>
          <Box flexShrink={1}>{draw(line1, 'sum')}</Box>
        </Box>
      </Box>
    )
  })
}
