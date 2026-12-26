// 跟著對話保存的那一份：關掉、重啟後 resume 回來，狀態列與面板還有東西可看。
// 引擎每輪寫進對話紀錄一次，所以只留最近一輪，並限制大小，不讓對話紀錄越來越肥。

import { curTurn } from './view'
import type { Turn } from '../types'

const KEEP_CHARS = 20_000
const size = (v: unknown) => JSON.stringify(v).length

// 太大時從最舊的步驟開始捨；連累計都放不下就不存
export function keepable(t: Turn): Turn | null {
  const hist = [...curTurn(t.hist)]
  let left = size({ ...t, hist })
  while (left > KEEP_CHARS && hist.length > 0) left -= size(hist.shift()) + 1
  return left > KEEP_CHARS ? null : { ...t, hist }
}

// 程序已經換過：當時還在跑的都不在了
export function restored(t: Turn): Turn {
  const at = t.endedAt ?? t.lastEventAt
  return {
    ...t, isRunning: false, endedAt: at, live: null, running: [], bg: [],
    agents: t.agents.map(a => ({ ...a, endedAt: a.endedAt ?? at })),
  }
}
