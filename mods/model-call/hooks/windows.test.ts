import { expect, test } from 'claude-code/testing'

// 只提供 env，記下 mod 寫到哪裡；測試在 macOS 跑，引擎會把 C:\… 當相對路徑接上 cwd，所以只比對結尾
function engine(on: any, env: Record<string, string>, writes: string[]) {
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'fold' } }))
  on('env.get', (_: unknown, e: { name: string }) => ({ value: env[e.name] }))
  on('fs.read', () => ({ value: '' }))
  on('fs.write', (_: unknown, e: { path: string }) => {
    writes.push(e.path)
    return { value: undefined }
  })
}

async function foldPath($: any, on: any, env: Record<string, string>): Promise<string> {
  const writes: string[] = []
  engine(on, env, writes)
  await $.command.run({ command: 'fold', args: 'expand' })
  return writes.find(p => p.endsWith('/statusline-model-call/fold')) ?? `沒有寫入 fold：${writes.join(' ')}`
}

test('Windows：沒有 HOME 時改用 USERPROFILE', async ($, on) => {
  const p = await foldPath($, on, { USERPROFILE: 'C:\\Users\\me' })
  expect(p.endsWith('C:\\Users\\me/.claude/statusline-model-call/fold')).toBe(true)
})

test('macOS：照舊用 HOME', async ($, on) => {
  expect(await foldPath($, on, { HOME: '/Users/me' })).toBe('/Users/me/.claude/statusline-model-call/fold')
})

test('CLAUDE_CONFIG_DIR 優先於家目錄', async ($, on) => {
  expect(await foldPath($, on, { HOME: '/Users/me', CLAUDE_CONFIG_DIR: '/cfg' })).toBe('/cfg/statusline-model-call/fold')
})
