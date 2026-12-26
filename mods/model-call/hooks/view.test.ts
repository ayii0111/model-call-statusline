import { expect, test } from 'claude-code/testing'

import { parseBash } from './bash-parse'
import { DEFAULTS, parseConfig } from './config'
import { plainLine } from './layout'
import { addBash, emptyUse, markResult, reasonOf, slowKind, slowLevel, webTools } from './usage'
import { alertLine, headLine, pickRow, rowLine, stackView } from './view'
import type { Turn } from '../types'

const turn = (over: Partial<Turn> = {}): Turn => ({
  startedAt: 0, isRunning: true, lastEventAt: 0, attr: '', use: emptyUse(), fails: { total: 0, streaks: [] }, slowest: null,
  live: null, running: [], agents: [], hist: [], ...over,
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
    cmds: [{ name: 'grep', isChange: false, files: ['/c'], dirs: ['/s'] }, { name: 'cat', isChange: false, files: [], dirs: [] }, { name: 'echo>', isChange: true, files: ['/d'], dirs: [] }] }
  expect(plainLine(headLine(t, DEFAULTS), 200)).toBe(
    '⏵⏵ model-call  Edit×2檔 echo>×1檔 grep×1檔1處 cat │ Web: WebSearch curl │ Run: git(commit push) docker │ Skills: zsh-rule │ MCPs: notion')
  // 沒上網就沒有 Web 區塊
  const only = turn()
  only.use.edit = ['/a']
  expect(plainLine(headLine(only, DEFAULTS), 200)).toBe('⏵⏵ model-call  Edit×1檔')
  // 名稱固定顯示，用前綴的顏色；還沒有內容時也不出現「…」
  for (const t of [null, turn(), turn({ isRunning: false })])
    expect(headLine(t, DEFAULTS)).toEqual([['⏵⏵ model-call', DEFAULTS.prefix]])
  const script = turn()
  script.use.bash.calls = 1
  expect(plainLine(headLine(script, DEFAULTS), 200)).toBe('⏵⏵ model-call  Run: script')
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
  // 沒有檔案區塊時，後面的往前遞補
  t.use.edit = []
  expect(colorOf(headLine(t, DEFAULTS), 'zsh-rule')).toBe(P[0])
})

test('Bash 的檔案記在實際的指令上', () => {
  const run = (c: string, before: [string, boolean][] = [], after: [string, boolean][] = [], diff?: object) => {
    const u = emptyUse()
    addBash(u, parseBash(c, '/w'), new Map(before), new Map(after), diff, false)
    return u.bash.cmds.map(x => `${x.isChange ? '!' : ''}${x.name}:${x.files.length}:${x.dirs.length}`)
  }
  expect(run('cat a.md b.md | grep foo | head -5; cat a.md; sed -n 1,5p c.ts; rg foo src; ls')).toEqual(['cat:2:0', 'sed:1:0', 'rg:0:1', 'ls:0:1'])
  expect(run('cat *.md; cat /tmp/x')).toEqual(['cat:0:0'])
  expect(run("sed -i '' s/a/b/ c.ts; echo x > d; rm e", [['/w/c.ts', true], ['/w/d', false], ['/w/e', true]], [['/w/c.ts', true], ['/w/d', true], ['/w/e', false]]))
    .toEqual(['!sed -i:1:0', '!echo>:1:0', '!rm:1:0'])
  expect(run('mv a b', [['/w/a', true], ['/w/b', false]], [['/w/a', false], ['/w/b', true]], { createdFiles: ['/w/b'], deletedFiles: ['/w/a'] })).toEqual(['!mv:1:0'])
  // 腳本改的檔案，記在執行它的程式上；分不出是誰就寫 Bash
  expect(run('python3 gen.py', [], [], { changedFiles: ['/w/p', '/w/q'] })).toEqual(['!python3:2:0'])
  expect(run('python3 gen.py; npm run build', [], [], { changedFiles: ['/w/p'] })).toEqual(['!Bash:1:0'])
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

test('空間不夠時，先捨歷史，再捨提醒', () => {
  const v = { head: [['h', '']] as [string, string][], past: [[['p', '']]] as [string, string][][], row: [['r', '']] as [string, string][], alert: [['a', '']] as [string, string][] }
  const text = (n: number) => stackView(v, n).map(l => l[0]![0]).join('')
  expect([0, 1, 2, 3, 4].map(text)).toEqual(['', 'h', 'hr', 'hra', 'hpra'])
})
