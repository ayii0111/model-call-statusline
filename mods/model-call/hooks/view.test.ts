import { expect, test } from 'claude-code/testing'

import { parseBash } from './bash-parse'
import { DEFAULTS, parseConfig } from './config'
import { dwidth, plainLine } from './layout'
import { SCREEN_MAX_AGE_MS, isLocked, parseMode } from './clock'
import { keepable, restored } from './keep'
import { panelSections } from './panel'
import type { CmdKind, Line } from '../types'
import { addBash, emptyUse, markResult, reasonOf, slowKind, slowLevel, useStart, webTools } from './usage'
import { alertLine, buildView, foldMerge, headLine, pickRow, pickRows, recordTable, rowLine, splitHead, stackView, useLine } from './view'
import type { Rows } from './view'
import type { Turn } from '../types'

const turn = (over: Partial<Turn> = {}): Turn => ({
  startedAt: 0, isRunning: true, lastEventAt: 0, attr: '', use: emptyUse(), fails: { total: 0, streaks: [] }, slowest: null,
  live: null, running: [], agents: [], bg: [], blocked: null, hist: [], ...over,
})
const run = (id: string, start: number) => ({ id, name: 'Bash', param: id, attr: '', start, genMs: 0, slow: 'run' as const })
const done = (id: string, at: number, ms: number) => ({ kind: 'tool' as const, id, name: 'Bash', param: id, attr: '', isError: false, ms, genMs: 0, at })

test('累計列：檔案數而不是次數，沒用到的不顯示', () => {
  const t = turn()
  t.use.edit = ['/a', '/b']
  t.use.web = ['WebSearch', 'curl']
  t.use.skill = ['zsh-rule']
  t.use.mcp = ['notion']
  t.use.bash = { calls: 9, acts: ['git', 'curl', 'git commit', 'docker', 'git push'], searches: ['/s'], hosts: [], reads: ['/c'], news: ['/d'], mods: [], dels: [],
    cmds: [{ name: 'grep', kind: 'read', files: ['/c'], dirs: ['/s'] }, { name: 'cat', kind: 'read', files: [], dirs: [] }, { name: 'echo>', kind: 'write', files: ['/d'], dirs: [] }] }
  expect(plainLine(headLine(t, DEFAULTS), 200)).toBe(
    '⏵⏵ model-call  Files: Read[grep×1檔1處 cat] Write[echo>×1檔] Edit×2檔 │ Web: WebSearch, curl │ Cmd: docker, git(commit push) │ Skills: zsh-rule │ MCPs: notion')
  // 沒上網就沒有 Web 區塊
  const only = turn()
  only.use.edit = ['/a']
  expect(plainLine(headLine(only, DEFAULTS), 200)).toBe('⏵⏵ model-call  Files: Edit×1檔')
  // 名稱固定顯示，用前綴的顏色；整輪沒用工具就寫明沒有另外查
  expect(headLine(turn({ isRunning: false }), DEFAULTS)).toEqual(
    [['⏵⏵ model-call', DEFAULTS.prefix], ['  ', DEFAULTS.dim], ['直接回覆', DEFAULTS.palette[0]!], ['(未額外查詢)', DEFAULTS.dim]])
  // 新的 session、第一次就中斷：後面補 -，與 Files: 標籤同色
  for (const t of [null, turn({ isRunning: false, isAborted: true })])
    expect(headLine(t, DEFAULTS)).toEqual([['⏵⏵ model-call', DEFAULTS.prefix], ['  ', DEFAULTS.dim], ['-', DEFAULTS.dim]])
  // 剛送出、還沒有內容：每秒換一格；有內容就不顯示
  const dots = (s: number) => plainLine(headLine(turn({ startedAt: 1000 }), DEFAULTS, 1000 + s * 1000), 99).slice('⏵⏵ model-call  '.length)
  expect([0, 1, 2, 3].map(dots)).toEqual(['.', '..', '...', '.'])
  const script = turn()
  script.use.bash.calls = 1
  expect(plainLine(headLine(script, DEFAULTS), 200)).toBe('⏵⏵ model-call  Cmd: script')
})

test('內建工具：會留下影響的列在 ccActs，雜訊不列，沒見過的顯示原名', () => {
  const t = turn({ isRunning: false })
  t.use.others = ['AskUserQuestion', 'ToolSearch', 'TaskUpdate']
  expect(plainLine(headLine(t, DEFAULTS), 200)).toBe('⏵⏵ model-call  直接回覆(未額外查詢)')
  t.use.bash.acts = ['git commit']
  t.use.others.push('Grep', 'CronCreate', 'EnterWorktree', 'NewTool', 'PowerShell')
  expect(plainLine(headLine(t, DEFAULTS), 200)).toBe(
    '⏵⏵ model-call  Files: Read[Grep] │ Cmd: PowerShell, git(commit) │ ccActs: 建立排程, 切換 worktree, NewTool')
})

test('區塊顏色依出現順序取色盤，標籤與數字用暗灰', () => {
  const colorOf = (l: ReturnType<typeof headLine>, text: string) => l.find(s => s[0] === text)?.[1]
  const P = DEFAULTS.palette
  const t = turn()
  t.use.edit = ['/a']
  t.use.skill = ['zsh-rule']
  t.use.mcp = ['notion']
  const l = headLine(t, DEFAULTS)
  expect([colorOf(l, 'Edit'), colorOf(l, 'zsh-rule'), colorOf(l, 'notion')]).toEqual([P[0], P[1], P[2]])
  expect([colorOf(l, '×1檔'), colorOf(l, 'Skills: ')]).toEqual([DEFAULTS.dim, DEFAULTS.dim])
  // 程式名亮、動作暗，相鄰的程式才分得開
  const r = turn()
  r.use.bash.acts = ['git commit', 'claude', 'git push']
  expect(useLine(r.use, DEFAULTS).slice(1)).toEqual([['Cmd: ', DEFAULTS.dim], ['claude', P[0]], [', ', DEFAULTS.dim], ['git', P[0]], ['(commit push)', DEFAULTS.dim]])
  // 太多時先收掉只有名稱的，有動作的留著
  r.use.bash.acts = ['a', 'b', 'c', 'd', 'e', 'git push', 'gh pr-create']
  expect(plainLine(useLine(r.use, DEFAULTS), 99)).toBe('  Cmd: a, b, c, git(push), gh(pr-create) +2')
  // 沒有檔案區塊時，後面的往前遞補
  t.use.edit = []
  expect(colorOf(headLine(t, DEFAULTS), 'zsh-rule')).toBe(P[0])
})

test('Bash 的檔案記在實際的指令上', () => {
  const run = (c: string, before: [string, boolean][] = [], after: [string, boolean][] = [], diff?: object) => {
    const u = emptyUse()
    addBash(u, parseBash(c, '/w'), new Map(before), new Map(after), diff, false)
    return u.bash.cmds.map(x => `${{ write: '+', edit: '~', delete: '-', read: '' }[x.kind]}${x.name}:${x.files.length}:${x.dirs.length}`)
  }
  expect(run('cat a.md b.md | grep foo | head -5; cat a.md; sed -n 1,5p c.ts; rg foo src; ls')).toEqual(['cat:2:0', 'sed:1:0', 'rg:0:1', 'ls:0:1'])
  expect(run('cat *.md; cat /tmp/x')).toEqual(['cat:0:0'])
  expect(run("sed -i '' s/a/b/ c.ts; echo x > d; rm e", [['/w/c.ts', true], ['/w/d', false], ['/w/e', true]], [['/w/c.ts', true], ['/w/d', true], ['/w/e', false]]))
    .toEqual(['~sed -i:1:0', '+echo>:1:0', '-rm:1:0'])
  expect(run('mv a b', [['/w/a', true], ['/w/b', false]], [['/w/a', false], ['/w/b', true]], { createdFiles: ['/w/b'], deletedFiles: ['/w/a'] })).toEqual(['+mv:1:0'])
  // 腳本改的檔案，記在執行它的程式上；分不出是誰就寫 Bash
  expect(run('python3 gen.py', [], [], { changedFiles: ['/w/p', '/w/q'] })).toEqual(['~python3:2:0'])
  expect(run('python3 gen.py; npm run build', [], [], { changedFiles: ['/w/p'] })).toEqual(['~Bash:1:0'])
})

test('檔案分四類，同類的指令收在括號裡，讀取超過 4 個才收合', () => {
  const u = emptyUse()
  const c = (name: string, kind: CmdKind, files: string[], dirs: string[] = []) => ({ name, kind, files, dirs })
  u.edit = ['/a']
  u.read = ['/b']
  u.others = ['Grep']
  u.bash.cmds = [c('ls', 'read', [], ['/x', '/y']), c('grep', 'read', ['/a'], ['/x', '/y']), c('cat', 'read', ['/a']), c('fd', 'read', [], ['/x']), c('head', 'read', ['/a']),
    c('sed -i', 'edit', ['/a', '/b']), c('rm', 'delete', ['/c'])]
  expect(plainLine(useLine(u, DEFAULTS), 200)).toBe('  Files: Read×1檔[Grep ls×2處 grep×1檔2處 cat×1檔 +2] Edit×1檔[sed -i×2檔] Delete[rm×1檔]')
})

test('第一列太長時折成兩列，填滿第一列、在項目之間折；沒有空位就維持一列', () => {
  const t = turn()
  t.use.read = ['/a']
  t.use.edit = ['/a']
  t.use.bash.cmds = [{ name: 'cat', kind: 'read', files: ['/a'], dirs: [] }, { name: 'ls', kind: 'read', files: [], dirs: ['/'] }]
  t.use.web = ['WebSearch']
  t.use.skill = ['zsh-rule']
  const head = headLine(t, DEFAULTS)
  const at = (cols: number, room = 4) => stackView({ head, past: [], agent: null, old: null, row: [['r', '']], alert: null }, room, cols).map(l => plainLine(l, cols))
  expect(at(200)).toEqual(['⏵⏵ model-call  Files: Read×1檔[cat×1檔 ls×1處] Edit×1檔 │ Web: WebSearch │ Skills: zsh-rule', 'r'])
  expect(at(80)).toEqual(['⏵⏵ model-call  Files: Read×1檔[cat×1檔 ls×1處] Edit×1檔 │ Web: WebSearch', '                Skills: zsh-rule'.slice(1), 'r'])
  expect(at(54)[0]).toBe('⏵⏵ model-call  Files: Read×1檔[cat×1檔 ls×1處]')
  expect(at(54)[1]).toMatch(/^ {15}Edit×1檔 │ Web/)
  // 方括號裡的指令之間也能折
  expect(at(42)[0]).toBe('⏵⏵ model-call  Files: Read×1檔[cat×1檔')
  expect(at(42)[1]).toMatch(/^ {15}ls×1處\] Edit×1檔/)
  expect(at(80, 2)).toHaveLength(2)
  // 區塊中間也能折：逗號留在行尾，帶括號的整個移到下一列
  const r = turn()
  r.use.edit = ['/a']
  r.use.bash.acts = ['claude', 'mrepo', 'git push', 'git commit', 'gh release-create']
  const run = (cols: number) => splitHead(headLine(r, DEFAULTS), cols).map(l => plainLine(l, 99))
  const first = '⏵⏵ model-call  Files: Edit×1檔 │ Cmd: claude, mrepo,'
  const second = ' '.repeat(15) + 'git(push commit), gh(release-create)'
  for (const cols of [dwidth(first), dwidth(first) + 15]) expect(run(cols)).toEqual([first, second])
  // 逗號放不下就提早一項折
  expect(run(dwidth(first) - 1)[0]).toBe('⏵⏵ model-call  Files: Edit×1檔 │ Cmd: claude,')
})

test('保存的只有最近一輪且有大小上限；還原後沒有還在跑的東西', () => {
  const t = turn({ bg: [{ id: 'b', name: 'x', start: 0 }], running: [run('r', 0)], hist: [done('舊', 1, 5), { kind: 'divider', at: 2 }, done('新', 3, 5)] })
  t.use.edit = ['/a']
  const k = keepable(t)!
  expect(k.hist.map(h => h.kind === 'tool' && h.param)).toEqual(['新'])
  const r = restored(k)
  expect([r.isRunning, r.bg.length, r.running.length, r.use.edit]).toEqual([false, 0, 0, ['/a']])
  const big = keepable(turn({ hist: Array.from({ length: 300 }, (_, i) => ({ ...done(`${i}`, i, 5), detail: 'x'.repeat(200) })) }))!
  expect(JSON.stringify(big).length <= 20_000).toBe(true)
  expect(big.hist[big.hist.length - 1]).toMatchObject({ param: '299' })
})

test('什麼算上網查資料', () => {
  const bash = (c: string) => webTools('Bash', parseBash(c, '/w'))
  expect(bash('curl -s https://example.com')).toEqual(['curl'])
  expect(bash('curl -s http://localhost:3000; git push')).toEqual([])
  expect(bash('git clone https://github.com/a/b')).toEqual([])
  expect(bash('python3 fetch.py https://example.com')).toEqual(['python3'])
  expect(webTools('mcp__claude-in-chrome__navigate')).toEqual(['claude-in-chrome'])
  expect(webTools('mcp__notion__search')).toEqual([])
})

test('太短的步驟不顯示；跑完的工具留 3 秒才換', () => {
  expect(pickRow(null, turn({ running: [run('a', 1000)] }), 1500)).toBe(null)
  const a = pickRow(null, turn({ running: [run('a', 1000)] }), 3000)
  expect(a?.key).toBe('t:a')
  // a 跑完，b 已經跑了 1 秒多，但 a 剛結束
  const t = turn({ hist: [done('a', 1000, 2500)], running: [run('b', 3500)] })
  const held = pickRow(a, t, 4600)
  expect([held?.key, held?.state]).toEqual(['t:a', 'done'])
  expect(pickRow(held, t, 7700)?.key).toBe('t:b')
})

test('等核准立刻顯示，開始執行後就不再是等核准', () => {
  const w = pickRow(null, turn({ running: [{ ...run('a', 1000), waitingSince: 1100 }] }), 1200)
  expect(w?.state).toBe('wait')
  expect(plainLine(rowLine(w!, DEFAULTS, 0), 80).includes('等你核准')).toBe(true)
  const r = pickRow(w, turn({ running: [{ ...run('a', 1000), execAt: 9000 }] }), 11000)
  expect([r?.state, r?.ms]).toEqual(['live', 2000])
})

test('收工後停在最後一次工具，不會留下「思考中」', () => {
  const think = pickRow(null, turn({ live: { phase: 'thinking', since: 0, chars: 0 } }), 2000)
  expect(think?.kind).toBe('think')
  expect(pickRow(think, turn({ isRunning: false, hist: [done('a', 1, 10)] }), 3000)?.key).toBe('t:a')
  expect(pickRow(think, turn({ isRunning: false }), 3000)).toBe(null)
})

test('連續失敗 2 次才提醒，成功一次就歸零，沒執行的不算', () => {
  const t = turn()
  markResult(t.fails, 'Bash docker', true, 'Exit code 1\nstarting\nError: port already in use')
  expect(alertLine(t, DEFAULTS)).toBe(null)
  markResult(t.fails, 'Bash docker', true, 'Exit code 1\nstarting\nError: port already in use')
  markResult(t.fails, 'Bash git', false, '')
  expect(plainLine(alertLine(t, DEFAULTS)!, 80)).toBe('✘ Bash docker 連續失敗 2 次：Error: port already in use')
  markResult(t.fails, 'Bash docker', false, '')
  expect(alertLine(t, DEFAULTS)).toBe(null)
  markResult(t.fails, 'Read', true, "The user doesn't want to proceed with this tool use.")
  expect(t.fails.total).toBe(2)
  expect(reasonOf('Exit code 1')).toBe('結束碼 1')
})

test('超時：依類型分門檻，可用 config.sh 調整', () => {
  expect(slowKind('Bash', parseBash('grep -rn x src', '/w'))).toBe('search')
  expect(slowKind('Bash', parseBash('docker compose up', '/w'))).toBe('run')
  expect(slowKind('Bash', parseBash('curl https://example.com', '/w'))).toBe('web')
  expect(slowKind('AskUserQuestion')).toBe(undefined)
  expect([4, 6, 21].map(s => slowLevel('search', s * 1000, DEFAULTS.slow))).toEqual([0, 1, 2])
  expect(parseConfig('SLOW_RUN="10 20"').slow.run).toEqual([10, 20])
})

test('Bash 動到的檔案：新增、修改、刪除，暫存區不計', () => {
  const u = emptyUse()
  const f = parseBash('echo a > new.txt; echo b >> old.txt; echo c > /tmp/x; rm gone.txt', '/w')
  addBash(u, f, new Map([['/w/new.txt', false], ['/w/old.txt', true], ['/w/gone.txt', true]]),
    new Map([['/w/new.txt', true], ['/w/old.txt', true], ['/w/gone.txt', false]]), undefined, false)
  expect([u.bash.news, u.bash.mods, u.bash.dels]).toEqual([['/w/new.txt'], ['/w/old.txt'], ['/w/gone.txt']])
  // 腳本改的檔案，靠 Claude Code 附的變動清單補上
  addBash(u, parseBash('python3 gen.py', '/w'), new Map(), new Map(), { changedFiles: ['/w/p.py', '/w/q.py'], createdFiles: ['/w/q.py'] }, false)
  expect([u.bash.news, u.bash.mods]).toEqual([['/w/new.txt', '/w/q.py'], ['/w/old.txt', '/w/p.py']])
})

test('思考標出模型與深度，MCP 依服務彙整', () => {
  const r = pickRow(null, turn({ model: 'claude-opus-5-6[1m]', effort: 'high', live: { phase: 'thinking', since: 0, chars: 0 } }), 3000)
  expect(plainLine(rowLine(r!, DEFAULTS, 0), 80)).toBe('● 思考中  opus-5-6 high  ·  3s')
  const u = emptyUse()
  useStart(u, 'mcp__claude_ai_Notion__notion-search', {}, undefined, DEFAULTS.ex)
  useStart(u, 'mcp__claude_ai_Notion__notion-fetch', {}, undefined, DEFAULTS.ex)
  expect(plainLine(useLine(u, DEFAULTS), 80)).toBe('  MCPs: claude_ai_Notion(search fetch)')
})

test('提醒：被 hook 擋下最優先；背景任務沒有提醒時才獨佔一列', () => {
  const t = turn({ bg: [{ id: 'b', name: '跑伺服器', start: 0 }] })
  expect(plainLine(buildView(t, { old: null, cur: null }, DEFAULTS, false, 0).alert!, 80)).toMatch(/^⧗ 背景 1  跑伺服器  ·  \d\d:\d\d 開始$/)
  t.blocked = { name: 'Bash', reason: '不准' }
  expect(plainLine(buildView(t, { old: null, cur: null }, DEFAULTS, false, 0).alert!, 80)).toBe('⛔ Bash 被 hook 擋下：不准  ⧗ 背景 1')
})

test('面板：檔案分增改刪讀查，失敗附原因，跑過的腳本看得到指令', () => {
  const t = turn({ hist: [
    { ...done('跑測試', 1, 60_000), slow: 'run', detail: 'python3 t.py', isError: true, why: 'Error: x' },
    { ...done('查', 2, 10), name: 'WebSearch', web: ['WebSearch'], detail: 'claude mod' },
  ] })
  t.use.edit = ['/w/src/a.ts', '/w/new.ts']
  t.use.write = ['/w/new.ts']
  t.use.created = ['/w/new.ts']
  t.use.read = ['/w/src/a.ts', '/h/x.md']
  t.use.bash.dels = ['/w/old']
  t.use.bash.searches = ['/w']
  t.use.bash.cmds = [{ name: 'rm', kind: 'delete', files: ['/w/old'], dirs: [] }, { name: 'rg', kind: 'read', files: [], dirs: ['/w'] }]
  const s = panelSections(t, DEFAULTS, '/w', '/h', 0)
  const rows = (k: string) => s.find(x => x.key === k)!.rows.map(l => plainLine(l, 100))
  expect(s.map(x => `${x.title} ${x.count}`)).toEqual(['失敗 1', '耗時較久 1', '檔案 5', 'Web 1', 'Cmd 1'])
  expect(rows('files')).toEqual(['新增 new.ts  Edit Write', '修改 src/a.ts  Edit', '刪除 old  rm', '讀取 ~/x.md  Read', '查找 .  rg'])
  expect(rows('fail')).toEqual(['✘ Bash  跑測試  1m0s', '   Error: x'])
  expect(rows('run')).toEqual(['✘ 跑測試  1m0s', '   $ python3 t.py'])
  expect(rows('web')).toEqual(['✔ WebSearch  claude mod  0s'])
})

test('上鎖判斷：檔案太舊或內容不明，一律當作有人在看', () => {
  expect(isLocked('locked\n', 0, 60_000)).toBe(true)
  expect(isLocked('locked\n', 0, SCREEN_MAX_AGE_MS + 1)).toBe(false)
  expect(isLocked('unlocked\n', 0, 0)).toBe(false)
  expect(['on\n', 'off', '', 'xx'].map(parseMode)).toEqual(['on', 'off', 'auto', 'auto'])
})

test('空間不夠時，先捨歷史，再捨提醒', () => {
  const l = (s: string): Line => [[s, '']]
  const v = { agent: null as Line | null, head: l('h'), past: [l('p')], old: l('o'), row: l('r'), alert: l('a') }
  const text = (n: number) => stackView(v, n).map(l => l[0]![0]).join('')
  expect([0, 1, 2, 3, 4, 5].map(text)).toEqual(['', 'h', 'hr', 'hra', 'hora', 'hpora'])
  v.agent = l('g')
  expect(text(4)).toBe('hgra')
})

test('兩列動作：換新的時舊的往上移，連續思考不佔兩列，上一輪的不留', () => {
  const think = (since: number) => ({ phase: 'thinking' as const, since, chars: 0 })
  const show = (r: Rows) => [r.old, r.cur].map(x => x && `${x.key} ${x.state}`)
  let r = pickRows({ old: null, cur: null }, turn({ running: [run('a', 1000)] }), 3000)
  expect(show(r)).toEqual([null, 't:a live'])
  const hist = [done('a', 1000, 2500)]
  r = pickRows(r, turn({ hist }), 3500)
  // 剛跑完的留 3 秒，之後換成思考，它往上移
  r = pickRows(r, turn({ hist, live: think(3600) }), 7000)
  expect(show(r)).toEqual(['t:a done', 'k:3600 live'])
  // 中間的工具太短沒顯示：前一次思考不往上移
  r = pickRows(r, turn({ hist, live: think(8000) }), 9500)
  expect(show(r)).toEqual(['t:a done', 'k:8000 live'])
  r = pickRows(r, turn({ hist, running: [run('b', 10000)] }), 12000)
  expect(show(r)).toEqual(['k:8000 done', 't:b live'])
  // 收工後只留最後一次工具
  r = pickRows(r, turn({ isRunning: false, hist: [...hist, done('b', 10000, 3000)] }), 13000)
  expect(show(r)).toEqual([null, 't:b done'])
  // 新的一輪：上一輪的動作不往上移
  r = pickRows(r, turn({ startedAt: 20000, live: think(20000) }), 22000)
  expect(show(r)).toEqual([null, 'k:20000 live'])
})

test('/calls 表格：欄位對齊，空欄省略，太窄時只縮對象', () => {
  const { merged } = foldMerge([[
    { kind: 'think', ms: 5000, at: 1 }, { kind: 'reply', ms: 100, chars: 60, at: 2 },
    { ...done('找出要改的位置', 3, 100) },
    { ...done('view.ts', 4, 100), name: 'Edit', genMs: 3000, add: 8, del: 4 },
    { ...done('提交發布 0.7.1，移除重裝並核對', 5, 28_000), genMs: 4000 },
  ]])
  expect(recordTable(merged, DEFAULTS, 100)).toEqual([
    '  工具  對象                            增  刪  思考  生成  執行',
    '────────────────────────────────────────────────────────────────',
    '✎ 回覆  60 字                                     5s          0s',
    '✔ Bash  找出要改的位置                                        0s',
    '✔ Edit  view.ts                         +8  −4          3s    0s',
    '✔ Bash  提交發布 0.7.1，移除重裝並核對                  4s   28s',
  ])
  const narrow = recordTable(merged, DEFAULTS, 50)
  expect(Math.max(...narrow.map(dwidth))).toBe(50)
  expect(narrow[5]).toMatch(/^✔ Bash  提交發布 .*…/)
})
