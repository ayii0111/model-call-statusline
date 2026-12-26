// 文字寬度、截斷與輸出格式

import type { Line } from '../types'

// 顯示寬度：CJK、全形、emoji 佔兩欄，其餘一欄（與 model-call-view.sh 相同的區段）
function cw(c: number): number {
  return (c >= 0x1100 && c <= 0x115f) || (c >= 0x231a && c <= 0x231b) || (c >= 0x23e9 && c <= 0x23f3)
    || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff)
    || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6)
    || (c >= 0x1f300 && c <= 0x1faff) || (c >= 0x20000 && c <= 0x3fffd) ? 2 : 1
}
export const dwidth = (s: string) => [...s].reduce((w, ch) => w + cw(ch.codePointAt(0) ?? 0), 0)

export function truncw(s: string, w: number): string {
  if (dwidth(s) <= w) return s
  if (w < 1) return ''
  let out = '', used = 0
  for (const ch of s) {
    const c = cw(ch.codePointAt(0) ?? 0)
    if (used + c > w - 1) break
    out += ch; used += c
  }
  return out + '…'
}

// 對齊的表格：第一列是標題。整欄都空的省略；放不下時只縮 flex 那一欄。
export function table(rows: string[][], cols: number, opts: { right: number[]; flex: number }): string[] {
  const [head = [], ...body] = rows
  const used = head.map((_, i) => i).filter(i => body.some(r => (r[i] ?? '') !== ''))
  const width = new Map(used.map(i => [i, Math.max(...rows.map(r => dwidth(r[i] ?? '')))]))
  const gap = 2
  const total = () => [...width.values()].reduce((a, b) => a + b, 0) + gap * (used.length - 1)
  const flex = width.get(opts.flex)
  if (flex !== undefined && total() > cols) width.set(opts.flex, Math.max(8, flex - (total() - cols)))
  const cell = (s: string, i: number) => {
    const w = width.get(i) ?? 0
    const text = truncw(s, w), space = ' '.repeat(Math.max(0, w - dwidth(text)))
    return opts.right.includes(i) ? space + text : text + space
  }
  const draw = (r: string[]) => used.map(i => cell(oneLine(r[i] ?? ''), i)).join(' '.repeat(gap)).trimEnd()
  return [draw(head), '─'.repeat(total()), ...body.map(draw)]
}

export const oneLine =(s: string) => s.replace(/[\t\r\n\u001f]+/g, ' ')

export const fmt = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60}s`
}
export const kchars = (n: number) => (n >= 1000 ? `${Math.floor(n / 100) / 10}k` : `${n}`)

// 收進指定寬度：先截主參數，還是放不下就從行尾截。
export function fitLine(l: Line, cols: number): Line {
  const fixed = l.filter(s => s[2] !== 1).reduce((w, s) => w + dwidth(s[0]), 0)
  const out: Line = []
  let left = cols
  for (const s of l) {
    const text = truncw(oneLine(s[0]), Math.min(left, s[2] === 1 ? Math.max(0, cols - fixed) : left))
    if (text === '') continue
    out.push([text, s[1]])
    left -= dwidth(text)
    if (left <= 0) break
  }
  return out
}

export const plainLine = (l: Line, cols: number) => fitLine(l, cols).map(s => s[0]).join('')

// "R;G;B" → "#rrggbb"
export const hex = (c: string) =>
  '#' + c.split(';').map(n => Math.min(255, Number(n) || 0).toString(16).padStart(2, '0')).join('')

// ============================================================
// 退路：mod 沒辦法直接畫時，寫給 statusLine 腳本的格式（見 model-call-view.sh）
// 每列一行，欄位以 \x1f 分隔：前段（已上色） 主參數 後段（已上色） 固定寬度 主參數寬度 主參數顏色
// ============================================================
const ESC = '\u001b'
const paint = (text: string, c: string) => (text === '' ? '' : `${ESC}[38;2;${c}m${text}${ESC}[0m`)

export function tsvLine(l: Line): string {
  let pre = '', post = '', main = '', mainC = '', fixed = 0, seen = false
  for (const s of l) {
    const text = oneLine(s[0])
    if (s[2] === 1 && !seen) { seen = true; main = text; mainC = s[1]; continue }
    fixed += dwidth(text)
    if (seen) post += paint(text, s[1]); else pre += paint(text, s[1])
  }
  return [pre, main, post, fixed, dwidth(main), mainC].join('\u001f')
}
