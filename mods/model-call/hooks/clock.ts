// 每秒更新的開關：螢幕上鎖時不必更新
//
// 上鎖狀態由 performance-control 的 process-cost-trace 常駐程式寫出，這裡只讀。
// 沒有那支程式、檔案太舊或讀不到時，一律當作有人在看，照常更新，不影響本工具。

export type TickMode = 'auto' | 'on' | 'off'

// 常駐程式每 5 分鐘重寫一次；超過這個時間沒更新，代表它沒在跑
export const SCREEN_MAX_AGE_MS = 15 * 60 * 1000
export const screenFile = (home: string) => `${home}/.local/state/process-cost-trace/screen`

export const parseMode = (raw: string): TickMode => {
  const s = raw.trim()
  return s === 'on' || s === 'off' ? s : 'auto'
}

export function isLocked(raw: string, mtimeMs: number, now: number): boolean {
  return raw.trim() === 'locked' && now - mtimeMs < SCREEN_MAX_AGE_MS
}
