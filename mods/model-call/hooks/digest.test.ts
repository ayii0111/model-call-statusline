import { expect, test } from 'claude-code/testing'

import { parseBash } from './bash-parse'
import { DEFAULTS } from './config'
import { chainOf, digest, wrapList } from './digest'
import { addPast, keepable } from './keep'
import { dwidth } from './layout'
import { checkOf, compactLog, mergeLog, mergeRanges, phaseOf, record } from './log'
import { emptyUse, isTemp, setRoot, useEnd, useStart } from './usage'
import type { HistItem, Past, Phase, Turn, Use } from '../types'

type Item = Exclude<HistItem, { kind: 'divider' }>
const item = (phase: Phase, over: Partial<Extract<Item, { kind: 'tool' }>> = {}): Item =>
  ({ kind: 'tool', name: 'x', param: 'x', attr: '', isError: false, ms: 0, genMs: 0, at: 0, phase, ...over })
const ctx = { cwd: '/w', home: '/h', cols: 100, now: 0, isRunning: false, rules: [] as string[] }
const past = (use: Use, over: Partial<Past> = {}): Past => ({ startedAt: 0, endedAt: 60_000, use, agents: [], ...over })
let at = 0
// 模擬一次呼叫：累計與明細都記
function call(u: Use, name: string, args: Record<string, unknown>, over: { result?: unknown; error?: string } = {}): void {
  const facts = name === 'Bash' ? parseBash(String(args.command), '/w', '/h') : undefined
  const isError = over.error !== undefined
  useStart(u, name, args, facts, DEFAULTS.ex)
  useEnd(u, name, args, over.result ?? {}, isError, DEFAULTS.ex, facts && { facts, before: new Map(), after: new Map() })
  record(u.log, { name, args, result: over.result ?? {}, text: over.error ?? '', isError, ms: 1000, at: ++at, facts }, DEFAULTS.ex)
}
const show = (u: Use, items: Item[] = [], c: Partial<typeof ctx> = {}) => digest(past(u), items, { ...ctx, ...c })
const has = (lines: string[], s: string) => lines.some(l => l.includes(s))

test('階段：從工具與指令看出在做哪一種事', () => {
  const bash = (c: string) => phaseOf('Bash', c, parseBash(c, '/w'))
  expect(['cat a.md', 'grep -rn x src', 'git status', 'git diff'].map(bash)).toEqual(['查本地', '查本地', '查本地', '查本地'])
  expect(['npm test', 'npx tsc --noEmit', 'python3 -m pytest', 'bash test.sh', 'claude plugin test .', 'go vet ./...'].map(bash)).toEqual(Array(6).fill('驗證'))
  expect(['git commit -m "test"', 'git push'].map(bash)).toEqual(['提交', '提交'])
  expect(['echo x > a.ts', 'rm a.ts', 'curl https://example.com', 'docker compose up', 'npm install'].map(bash)).toEqual(['修改', '修改', '上網', '執行', '執行'])
  expect([phaseOf('Read', ''), phaseOf('mcp__notion__search', ''), phaseOf('mcp__claude-in-chrome__navigate', ''), phaseOf('TodoWrite', '')]).toEqual(['查本地', 'MCP', '上網', undefined])
  // 字面上有 test 但不是在跑測試
  expect(['cat test.ts', 'git log --grep test', 'python3 -c "print(1) # test"', 'npm install test-lib'].map(c => checkOf(c, parseBash(c, '/w')))).toEqual(Array(4).fill(undefined))
})

test('行為鏈：連續同類併成一段，驗證看最後的結果', () => {
  expect(chainOf([item('查本地'), item('查本地'), item('修改'), item('驗證', { isError: true }), item('修改'), item('驗證', { isError: true }), item('驗證')]))
    .toEqual(['查本地×2', '修改', '驗證✘', '修改', '驗證×2✔'])
})

test('上網：搜尋到的與真的打開的分開；只搜尋沒打開要提醒', () => {
  const u = emptyUse()
  const result = { query: 'q', results: [{ content: [{ title: 'a', url: 'https://www.github.com/a' }, { title: 'b', url: 'https://dev.to/b' }] }] }
  call(u, 'WebSearch', { query: 'bubbletea v2' }, { result })
  let out = show(u)
  expect(has(out, '搜尋      「bubbletea v2」 → github.com dev.to')).toBe(true)
  expect(has(out, '只看了搜尋結果')).toBe(true)
  call(u, 'WebFetch', { url: 'https://dev.to/b' })
  call(u, 'Bash', { command: 'curl -s https://api.example.com/x' })
  call(u, 'mcp__claude-in-chrome__browser_batch', { actions: [{ name: 'navigate', input: { url: 'https://104.com.tw/x', tabId: 1 } }] })
  out = show(u)
  expect(has(out, '打開      https://dev.to/b')).toBe(true)
  expect(has(out, '連到      curl：api.example.com')).toBe(true)
  expect(has(out, '連到      claude-in-chrome：104.com.tw')).toBe(true)
  expect(has(out, '只看了搜尋結果')).toBe(false)
  expect(out[out.length - 1]).toBe('沒偵測到：讀取本地檔案、Skill、子代理')
})

test('失敗：依工具彙整次數，看得出最後有沒有成功；沒執行的與 grep 沒找到不算', () => {
  const u = emptyUse()
  for (let i = 0; i < 2; i++) call(u, 'Bash', { command: 'docker compose up' }, { error: 'Exit code 1\nError: port already in use' })
  call(u, 'Bash', { command: 'docker ps' })
  call(u, 'Read', { file_path: '/w/none' }, { error: 'File does not exist.' })
  call(u, 'Bash', { command: 'grep x a.md' }, { error: 'Exit code 1' })
  call(u, 'Edit', { file_path: '/w/a.md' }, { error: "The user doesn't want to proceed with this tool use." })
  const notes = show(u).filter(l => l.startsWith('✘'))
  expect(notes).toEqual([
    '✘ Read  用 1 次、失敗 1 次，最後仍失敗：File does not exist.',
    '✘ Bash docker  用 3 次、失敗 2 次，後來成功：Error: port already in use',
  ])
})

test('改了程式碼之後有沒有驗證；文件不必，還在跑時不說', () => {
  const u = emptyUse()
  call(u, 'Edit', { file_path: '/w/README.md' })
  expect(has(show(u), '沒看到執行測試')).toBe(false)
  call(u, 'Edit', { file_path: '/w/a.ts' })
  expect(has(show(u), '改了程式碼，但沒看到執行測試或檢查')).toBe(true)
  expect(has(show(u, [], { isRunning: true }), '沒看到執行測試')).toBe(false)
  call(u, 'Bash', { command: 'npm test' })
  expect(has(show(u), '驗證      ✔ npm test')).toBe(true)
  call(u, 'Edit', { file_path: '/w/a.ts' })
  expect(has(show(u), '最後一次修改之後，沒有再執行')).toBe(true)
  call(u, 'Bash', { command: 'npm test' }, { error: 'Exit code 1\n1 failed' })
  expect(has(show(u), '最後一次檢查沒有通過：npm test')).toBe(true)
})

test('檔案：專案外的另外列，只讀一部分的標比例，改過的不重複列在讀取', () => {
  const u = emptyUse()
  const part = (startLine: number, numLines: number) => ({ result: { type: 'text', file: { startLine, numLines, totalLines: 200 } } })
  call(u, 'Read', { file_path: '/w/a.ts', offset: 1 }, part(1, 50))
  call(u, 'Read', { file_path: '/w/a.ts', offset: 40 }, part(40, 21))
  call(u, 'Read', { file_path: '/w/b.ts' }, part(1, 200))
  call(u, 'Read', { file_path: '/w/c.ts' })
  call(u, 'Edit', { file_path: '/w/c.ts' })
  call(u, 'Read', { file_path: '/h/.claude/notes.md' })
  const out = show(u, [], { rules: ['/h/.claude/CLAUDE.md', '/w/CLAUDE.md'] })
  expect(has(out, '讀取 2    a.ts(30%)  b.ts')).toBe(true)
  expect(has(out, '專案外 1  ~/.claude/notes.md')).toBe(true)
  expect(has(out, '修改 1    c.ts')).toBe(true)
  expect(has(out, '~/.claude/CLAUDE.md  CLAUDE.md')).toBe(true)
  expect(mergeRanges([[5, 9], [1, 4], [20, 30]])).toEqual([[1, 9], [20, 30]])
})

test('暫存區的檔案不計，但專案本身在暫存區時要計', () => {
  expect(isTemp('/private/tmp/x/a.ts')).toBe(true)
  setRoot('/private/tmp/x')
  expect([isTemp('/private/tmp/x/a.ts'), isTemp('/private/tmp/y/a.ts')]).toEqual([false, true])
  setRoot('')
})

test('MCP：依服務列出各工具次數、失敗與參數；重複的動作要提醒', () => {
  const u = emptyUse()
  for (let i = 0; i < 3; i++) call(u, 'mcp__notion__notion-search', { query: '規格' })
  call(u, 'mcp__notion__notion-fetch', { id: 'p1' }, { error: 'not found' })
  const out = show(u)
  expect(has(out, 'notion  search×3  fetch(失敗1)  ·  共 4s')).toBe(true)
  expect(has(out, '  search  query=規格')).toBe(true)
  expect(has(out, '↻ 同樣的動作做了 3 次：notion  query=規格')).toBe(true)
})

test('耗時與等核准；每一列都不超過寬度', () => {
  const u = emptyUse()
  for (let i = 0; i < 40; i++) call(u, 'Read', { file_path: `/w/src/some/long/path/file-${i}.ts` })
  const items = Array.from({ length: 30 }, (_, i) => item(i % 2 ? '修改' : '驗證', { ms: 7000, param: '跑測試', waitMs: 100 }))
  const out = show(u, items, { cols: 60 })
  expect(out[0]).toBe('耗時      1m0s（工具 3m30s · 等你核准 3s）')
  expect(out.filter(l => dwidth(l) > 60)).toEqual([])
  expect(has(out, '+')).toBe(true)
  expect(wrapList('x', ['aa', 'bb'], 80)).toEqual(['x         aa  bb'])
  // 所有項目不是列出來就是算進 +N
  const wrapped = wrapList('', Array.from({ length: 50 }, (_, i) => `item${i}`), 50, 2)
  const listed = wrapped.join(' ').match(/item\d+/g)!.length
  expect(listed + Number(/\+(\d+)$/.exec(wrapped[1]!)![1])).toBe(50)
})

test('保存：同一輪只留一份，明細太大時捨明細、留累計', () => {
  const u = emptyUse()
  call(u, 'Read', { file_path: '/w/a.ts' })
  const t: Turn = { startedAt: 5, isRunning: false, endedAt: 9, lastEventAt: 9, attr: '', use: u, fails: { total: 0, streaks: [] }, slowest: null, live: null, blocked: null, running: [], agents: [], bg: [], hist: [] }
  expect(addPast(addPast([], t), t).length).toBe(1)
  expect(Array.from({ length: 15 }).reduce<Past[]>((l, _, i) => addPast(l, { ...t, startedAt: i }), []).length).toBe(10)
  expect(compactLog(u.log).same).toEqual([])
  for (let i = 0; i < 80; i++) call(u, `mcp__s__tool${i % 40}`, { b: i, a: 'x'.repeat(200) })
  for (let i = 0; i < 40; i++) call(u, 'WebFetch', { url: `https://example.com/${'y'.repeat(200)}${i}` })
  const kept = keepable(t)
  expect([kept?.use.read, kept?.use.log.tally]).toEqual([['/w/a.ts'], []])
  const both = mergeLog(u.log, u.log)
  expect(both.tally.find(x => x.key === 'WebFetch')?.calls).toBe(80)
})
