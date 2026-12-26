import { expect, mock, test } from 'claude-code/testing'

// 從事件一路到畫面：模擬引擎送出工具事件，檢查狀態列畫出什麼
const BUTY = '⬢ buty'

async function setup($: any, on: any, results: (e: any) => any = () => ({ result: {} })) {
  const files = new Set<string>(['/w/old.txt'])
  const writes: Record<string, string> = {}
  const clock = mock.clock(on)
  mock.env(on, { HOME: '/h' })
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('command.register', () => ({ value: { command: 'x' } }))
  on('fs.read', () => ({ value: '' }))
  on('fs.exists', (_: unknown, e: any) => ({ value: files.has(e.path) }))
  on('fs.write', (_: unknown, e: any) => { writes[e.path] = String(e.content ?? e.data ?? e.text ?? ''); return { value: undefined } })
  on('tool.call', (_: unknown, e: any) => results({ ...e, files }))
  on('turn.start', (_: unknown, e: any) => e)
  on('turn.complete', (_: unknown, e: any) => e)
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
  expect(all.some(l => l.includes('⏵⏵ model-call  Edit×1檔 Bash約讀×1檔 Bash改×1檔 Bash增×1檔 │ Web: WebFetch WebSearch(代理) │ Run: git'))).toBe(true)
  // 腳本舊有的那一列要濾掉，並清空它讀的檔案
  expect(all.some(l => l.includes('model-call  -'))).toBe(false)
  expect(s.writes['/h/.claude/statusline-model-call/view/s1.tsv']).toBe('')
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
