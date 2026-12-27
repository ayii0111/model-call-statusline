// 跟著對話保存的那一份：關掉、重啟後 resume 回來，狀態列與面板還有東西可看。
// 引擎每輪寫進對話紀錄一次，所以只留最近一輪，並限制大小，不讓對話紀錄越來越肥。

import { compactLog, emptyLog, mergeLog } from './log'
import { curTurn } from './view'
import type { AgentLive, Past, Turn, Use, UseLog } from '../types'

const KEEP_CHARS = 20_000
const size = (v: unknown) => JSON.stringify(v).length

// 改寫主線與各子代理的明細
const withLog = <T extends { use: Use; agents: AgentLive[] }>(t: T, fn: (l: UseLog) => UseLog): T => ({
  ...t, use: { ...t.use, log: fn(t.use.log) }, agents: t.agents.map(a => ({ ...a, use: { ...a.use, log: fn(a.use.log) } })),
})

// 已結束的幾輪，給 /calls 用。同一輪（背景任務喚醒、中斷後併回）以新的為準
const PAST_KEEP = 10
export function addPast(list: Past[], t: Turn): Past[] {
  const { startedAt, endedAt, isAborted, use, agents } = t
  return [...list.filter(p => p.startedAt !== startedAt), withLog({ startedAt, endedAt, isAborted, use, agents }, compactLog)].slice(-PAST_KEEP)
}

// 太大時從最舊的步驟開始捨；連累計都放不下就不存
export function keepable(full: Turn): Turn | null {
  let t = withLog(full, compactLog)
  // 明細太多時整份不留，累計列與檔案比它重要
  if (size({ ...t, hist: [] }) > KEEP_CHARS) t = withLog(full, emptyLog)
  const hist = [...curTurn(t.hist)]
  let left = size({ ...t, hist })
  while (left > KEEP_CHARS && hist.length > 0) left -= size(hist.shift()) + 1
  return left > KEEP_CHARS ? null : { ...t, hist }
}

// 這一輪被中斷：上一次的紀錄要留住。
//   還沒動用任何工具（多半是誤送）→ 完全回到上一次的樣子
//   已經動用了工具              → 併進上一次的累計，兩邊都看得到
export function mergeAborted(prev: Turn, cur: Turn): Turn {
  const items = curTurn(cur.hist)
  const agents = [...prev.agents.filter(a => a.endedAt !== undefined && !cur.agents.some(x => x.id === a.id)), ...cur.agents]
  // 還在背景跑的以現在為準，期間可能有的已經結束
  if (!items.some(h => h.kind === 'tool') && cur.use.bash.calls === 0) return { ...prev, agents, bg: cur.bg, isRunning: false }
  return { ...cur, startedAt: prev.startedAt, use: mergeUse(prev.use, cur.use), agents, hist: [...prev.hist, ...items] }
}

const union = (a: string[], b: string[]) => [...new Set([...a, ...b])]

function mergeUse(a: Use, b: Use): Use {
  const { cmds, calls, ...lists } = a.bash
  const merged = cmds.map(c => ({ ...c }))
  for (const c of b.bash.cmds) {
    const same = merged.find(x => x.name === c.name && x.kind === c.kind)
    if (same) { same.files = union(same.files, c.files); same.dirs = union(same.dirs, c.dirs) } else merged.push(c)
  }
  return {
    edit: union(a.edit, b.edit), write: union(a.write, b.write), read: union(a.read, b.read), created: union(a.created, b.created),
    web: union(a.web, b.web), others: union(a.others, b.others), mcp: union(a.mcp, b.mcp), skill: union(a.skill, b.skill), agent: union(a.agent, b.agent),
    log: mergeLog(a.log, b.log),
    bash: {
      calls: calls + b.bash.calls, cmds: merged,
      acts: union(lists.acts, b.bash.acts), searches: union(lists.searches, b.bash.searches), hosts: union(lists.hosts, b.bash.hosts),
      reads: union(lists.reads, b.bash.reads), news: union(lists.news, b.bash.news), mods: union(lists.mods, b.bash.mods), dels: union(lists.dels, b.bash.dels),
    },
  }
}

// 程序已經換過：當時還在跑的都不在了
export function restored(t: Turn): Turn {
  const at = t.endedAt ?? t.lastEventAt
  return {
    ...t, isRunning: false, endedAt: at, live: null, running: [], bg: [],
    agents: t.agents.map(a => ({ ...a, endedAt: a.endedAt ?? at })),
  }
}
