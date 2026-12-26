// 設定：預設值寫在這裡，~/.claude/statusline-model-call/config.sh 有寫就覆寫

import type { SlowKind } from '../types'

export type Config = {
  prefix: string; spin: string; dim: string; sep: string
  tool: string; main: string; ok: string; err: string; warn: string
  palette: string[]
  showInflight: boolean
  maxlen: number; histLines: number; thinkMinSec: number
  slow: Record<SlowKind, [number, number]>   // [變黃, 變紅]，秒
  ex: { tool: string[]; skill: string[]; mcp: string[]; agent: string[] }
}

export const DEFAULTS: Config = {
  prefix: '204;113;120', spin: '189;237;224', dim: '124;135;156', sep: '76;86;106',
  tool: '155;166;190', main: '220;223;228', ok: '140;173;145', err: '203;115;115', warn: '222;184;108',
  palette: ['237;194;196', '164;190;243', '199;217;183', '155;194;200', '190;183;164'],
  showInflight: true,
  maxlen: 0, histLines: 3, thinkMinSec: 1,
  // 依據見 docs/耗時標準.md
  slow: { search: [5, 20], run: [45, 90], web: [20, 30], browser: [40, 60], edit: [10, 30], agent: [120, 300], think: [30, 90] },
  ex: { tool: [], skill: [], mcp: [], agent: [] },
}

// 只認 config.sh 用得到的兩種寫法：NAME=值 與 NAME=( "a" "b" )。
export function parseConfig(src: string): Config {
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
  const D = DEFAULTS
  const s = (k: string, d: string) => scalars[k] ?? d
  const n = (k: string, d: number) => (/^\d+$/.test(scalars[k] ?? '') ? Number(scalars[k]) : d)
  const a = (k: string, d: string[]) => arrays[k] ?? d
  // SLOW_RUN="45 90"：變黃與變紅的秒數；寫錯就用預設
  const t = (k: SlowKind): [number, number] => {
    const m = /^(\d+)\s+(\d+)$/.exec(scalars[`SLOW_${k.toUpperCase()}`] ?? '')
    return m ? [Number(m[1]), Number(m[2])] : D.slow[k]
  }
  return {
    prefix: s('C_PREFIX', D.prefix), spin: s('C_SPIN', D.spin), dim: s('C_DIM', D.dim), sep: s('C_SEP', D.sep),
    tool: s('C_TOOL', D.tool), main: s('C_MAIN', D.main), ok: s('C_OK', D.ok), err: s('C_ERR', D.err), warn: s('C_WARN', D.warn),
    palette: a('PALETTE', D.palette).filter(x => x.length > 0),
    showInflight: s('SHOW_INFLIGHT', '1') !== '0',
    maxlen: n('INFLIGHT_MAXLEN', 0), histLines: n('HISTORY_LINES', 3), thinkMinSec: n('THINK_MIN_SEC', 1),
    slow: { search: t('search'), run: t('run'), web: t('web'), browser: t('browser'), edit: t('edit'), agent: t('agent'), think: t('think') },
    ex: { tool: a('EXCLUDE_TOOL', []), skill: a('EXCLUDE_SKILL', []), mcp: a('EXCLUDE_MCP', []), agent: a('EXCLUDE_AGENT', []) },
  }
}

// 純關鍵字比對，含有任一個即排除。
export const excluded = (s: string, list: string[]) => list.some(k => s.includes(k))
