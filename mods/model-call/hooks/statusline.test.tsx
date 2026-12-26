import { expect, mock, test } from 'claude-code/testing'

// 從事件一路到畫面：模擬引擎送出工具事件，檢查狀態列畫出什麼
const BUTY = '⬢ buty'

async function setup($: any, on: any, results: (e: any) => any = () => ({ result: {} }), readFile: (path: string) => string = () => '') {
  const files = new Set<string>(['/w/old.txt'])
  const writes: Record<string, string> = {}
  const clock = mock.clock(on)
  mock.env(on, { HOME: '/h' })
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('command.register', () => ({ value: { command: 'x' } }))
  on('fs.read', (_: unknown, e: any) => ({ value: readFile(e.path) }))
  on('fs.exists', (_: unknown, e: any) => ({ value: files.has(e.path) }))
  on('fs.write', (_: unknown, e: any) => { writes[e.path] = String(e.content ?? e.data ?? e.text ?? ''); return { value: undefined } })
  on('tool.call', (_: unknown, e: any) => results({ ...e, files }))
  on('turn.start', (_: unknown, e: any) => e)
  on('turn.complete', (_: unknown, e: any) => ({ text: e.answer ?? '' }))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const lines = async (maxRows = 5): Promise<string[]> => {
    await clock.advance(300)
    const ui = await $.ui.mount({
      plugin: 'model-call', component: 'StatusLine', surface: 'terminal',
      props: { text: `${BUTY}\n⏵⏵ model-call  -`, isManaged: false, isWorking: true, maxRows, columns: 120 },
    })
    await clock.advance(300)
    const all: { text: string }[] = await ui.findAll({ type: 'Text' })
    await ui.unmount()
    // 外層 Text 含整列文字；裡面的分段文字是它的一部分，略過
    const out: string[] = []
    let rest = ''
    for (const x of all) {
      if (rest !== '' && rest.startsWith(x.text)) { rest = rest.slice(x.text.length); continue }
      out.push(x.text)
      rest = x.text
    }
    return out
  }
  return { clock, files, writes, lines }
}

const begin = ($: any) => $.turn.start({ turnId: 't1', text: 'hi' })

test('檔案數、上網工具與 Bash 拆解顯示在第一列', async ($, on) => {
  const s = await setup($, on, e => {
    if (e.command?.includes('new.txt')) e.files.add('/w/new.txt')
    return { result: {}, text: '' }
  })
  await begin($)
  await $.tool.call({ tool: 'Edit', file_path: '/w/a.ts', old_string: 'a', new_string: 'b' })
  await $.tool.call({ tool: 'Edit', file_path: '/w/a.ts', old_string: 'b', new_string: 'c' })
  await $.tool.call({ tool: 'WebFetch', url: 'https://example.com', prompt: 'x' })
  await $.tool.call({ tool: 'Bash', command: 'echo x > new.txt; echo y >> old.txt; cat b.md; git status' })
  await $.tool.call({ tool: 'WebSearch', query: 'x', mode: 'standard', agentId: 'a1' })
  const all = await s.lines()
  expect(all.some(l => l.includes('⏵⏵ model-call  Files: Read[cat×1檔] Write[echo>×1檔] Edit×1檔[echo>×1檔] │ Web: WebFetch, WebSearch(代理) │ Run: git'))).toBe(true)
  // 腳本舊有的那一列要濾掉，並清空它讀的檔案
  expect(all.some(l => l.includes('model-call  -'))).toBe(false)
  expect(s.writes['/h/.claude/statusline-model-call/view/s1.tsv']).toBe('')
})

test('子代理分開統計，結束後不再佔一列', async ($, on) => {
  on('agent.spawn', () => ({ model: 'claude-haiku-5-5', agentId: 'a1' }))
  on('agent.report', (_: unknown, e: any) => ({ text: e.text }))
  const s = await setup($, on)
  await begin($)
  await $.agent.spawn({ tool_use_id: 'x', prompt: 'p', description: '找檔案', subagentType: 'Explore', provider: { plugin: 'engine', tier: 'core' } } as any)
  await $.tool.call({ tool: 'Read', file_path: '/w/a.ts', agentId: 'a1' })
  const live = await s.lines()
  expect(live.some(l => /🤖 Explore \d+s  Files: Read×1檔/.test(l))).toBe(true)
  // 主線的累計不含子代理讀的檔案
  expect(live.some(l => l.startsWith('⏵⏵ model-call') && l.includes('Read'))).toBe(false)
  await $.agent.report({ agentId: 'a1', subagentType: 'Explore', provider: { plugin: 'engine', tier: 'core' }, status: 'completed', text: 'ok' })
  expect((await s.lines()).some(l => l.includes('🤖'))).toBe(false)
})

test('背景任務：啟動後顯示，收到結束通知才移除', async ($, on) => {
  on('prompt.submit', (_: unknown, e: any) => ({ text: e.text }))
  const s = await setup($, on, () => ({ result: { backgroundTaskId: 'b1' }, text: '' }))
  await begin($)
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', description: '跑伺服器', run_in_background: true })
  await $.turn.complete({ turnId: 't1', isAborted: false, answer: '' } as any)
  expect((await s.lines()).some(l => l.includes('⧗ 背景 1  跑伺服器'))).toBe(true)
  await $.prompt.submit({ text: '<task-notification><task-id>b1</task-id></task-notification>', wait: false, isMeta: true, origin: { kind: 'task-notification' } } as any)
  const woken = await s.lines()
  expect(woken.some(l => l.includes('⧗'))).toBe(false)
  // 背景任務喚醒的，接續原本那一輪；用戶自己提問才重新累計
  expect(woken.some(l => l.includes('Run: npm(dev)'))).toBe(true)
  await $.turn.complete({ turnId: 't1', isAborted: false, answer: '' } as any)
  await $.prompt.submit({ text: 'hi', wait: false, origin: { kind: 'composer' } } as any)
  expect((await s.lines()).some(l => l.includes('Run: npm'))).toBe(false)
})

test('這一輪被中斷時，上一次的紀錄留著', async ($, on) => {
  on('prompt.submit', (_: unknown, e: any) => ({ text: e.text }))
  const s = await setup($, on)
  const ask = async (id: string) => {
    await $.prompt.submit({ text: 'hi', wait: false, origin: { kind: 'composer' } } as any)
    await $.turn.start({ turnId: id, text: 'hi' })
  }
  const end = (id: string, isAborted: boolean) => $.turn.complete({ turnId: id, isAborted, answer: '' } as any)
  const head = async () => (await s.lines()).find(l => l.startsWith('⏵⏵ model-call'))
  await ask('t1')
  await $.tool.call({ tool: 'Read', file_path: '/w/a.ts' })
  await end('t1', false)
  // 誤送後立刻取消：回到上一次的樣子
  await ask('t2')
  expect(await head()).toMatch(/^⏵⏵ model-call {2}\.{1,3}$/)
  await end('t2', true)
  expect(await head()).toBe('⏵⏵ model-call  Files: Read×1檔')
  // 動用過工具才中斷：併進上一次的累計
  await ask('t3')
  await $.tool.call({ tool: 'Read', file_path: '/w/b.ts' })
  await $.tool.call({ tool: 'Bash', command: 'git push' })
  await end('t3', true)
  expect(await head()).toBe('⏵⏵ model-call  Files: Read×2檔 │ Run: git(push)')
  // 正常完成的一輪照舊重新累計
  await ask('t4')
  await end('t4', false)
  expect(await head()).toBe('⏵⏵ model-call  直接回覆(未額外查詢)')
  // 上一次是直接回覆，誤送後取消也回到那個樣子
  await ask('t5')
  await end('t5', true)
  expect(await head()).toBe('⏵⏵ model-call  直接回覆(未額外查詢)')
})

test('面板：畫得出來，點標題會收合', async ($, on) => {
  const s = await setup($, on)
  await begin($)
  await $.tool.call({ tool: 'Edit', file_path: '/w/src/a.ts', old_string: 'a', new_string: 'b' })
  await s.clock.advance(300)
  const ui = await $.ui.mount({
    plugin: 'model-call', component: 'Pane', requestId: 'model-call', surface: 'terminal',
    props: { title: 'model-call', isFocused: true, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} },
  } as any)
  const has = async (re: RegExp) => (await ui.findAll({ type: 'Text' })).some((x: any) => re.test(x.text))
  expect(await has(/修改 src\/a\.ts  Edit/)).toBe(true)
  await ui.press({ key: 'files' })
  await s.clock.advance(300)
  expect(await has(/src\/a\.ts/)).toBe(false)
  expect(await has(/▸ 檔案 1/)).toBe(true)
  await ui.unmount()
})

test('螢幕上鎖時不再每秒更新，解鎖後恢復', async ($, on) => {
  let state = 'locked'
  let checks = 0
  // 每次重畫都會讀設定檔，用它數重畫的次數
  let draws = 0
  on('fs.stat', () => ({ value: { mtimeMs: Date.now(), kind: 'file', size: 1, isLink: false } }))
  const s = await setup($, on, undefined, path => {
    if (path.endsWith('/config.sh')) draws++
    if (!path.endsWith('/screen')) return ''
    checks++
    return state
  })
  await begin($)
  await s.clock.advance(1000)
  checks = draws = 0
  await s.clock.advance(20_000)
  expect([checks, draws]).toEqual([4, 0])   // 每 5 秒只看一次有沒有解鎖，完全不重畫
  state = 'unlocked'
  await s.clock.advance(5000)
  checks = draws = 0
  await s.clock.advance(10_000)
  expect([checks, draws]).toEqual([2, 10])  // 恢復每秒重畫
})

test('同一個程式連續失敗才提醒，成功後消失', async ($, on) => {
  const s = await setup($, on, e => (e.command?.includes('bad') ? { result: undefined, isError: true, text: 'Exit code 1\nError: port already in use' } : { result: {}, text: '' }))
  await begin($)
  await $.tool.call({ tool: 'Bash', command: 'docker bad' })
  expect((await s.lines()).some(l => l.includes('連續失敗'))).toBe(false)
  await $.tool.call({ tool: 'Bash', command: 'docker bad' })
  const two = await s.lines()
  expect(two.some(l => l.includes('✘ Bash docker 連續失敗 2 次：Error: port already in use'))).toBe(true)
  // 空間只剩兩列時，buty 佔一列，只留累計列
  expect((await s.lines(2)).some(l => l.includes('連續失敗'))).toBe(false)
  await $.tool.call({ tool: 'Bash', command: 'docker ps' })
  expect((await s.lines()).some(l => l.includes('連續失敗'))).toBe(false)
})
