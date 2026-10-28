#!/usr/bin/env bash
# model-call-view —— 印出 model-call mod 組好的狀態列
#
# mod 在 CC 程序內聽事件，把每一列（文字 + 顏色）寫到
#   ~/.claude/statusline-model-call/view/<session_id>.json
# 這支腳本只負責讀它、依當下終端寬度截斷主參數、上色印出。
# 不解析 transcript；mod 沒載入（檔案不存在）時印出 ⏵⏵ model-call -。
#
# 檔案格式：{ "v": 1, "updated": <ms>, "lines": [ [ [文字, "R;G;B"], [文字, "R;G;B", 1], ... ], ... ] }
# 第三格是 1 的那一段是主參數，放不下時截斷它並補 …。

CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
VIEW_DIR="$CLAUDE_DIR/statusline-model-call/view"
# 行尾保留的欄數，避免貼齊右緣時被 Claude Code 的內距擠掉（與舊版相同）。
LINE_MARGIN=4
FALLBACK_COLS=100

fallback() {
  printf '\033[38;2;204;113;120m⏵⏵ model-call\033[0m  \033[38;2;124;135;156m-\033[0m\n'
}

command -v jq >/dev/null 2>&1 || { fallback; exit 0; }

input=$(cat)
SESSION_ID=$(printf '%s' "$input" | jq -r '.session_id // empty' 2>/dev/null)
VIEW="$VIEW_DIR/$SESSION_ID.json"
if [ -z "$SESSION_ID" ] || [ ! -f "$VIEW" ]; then fallback; exit 0; fi

# 終端寬度：Claude Code 會帶 COLUMNS；沒有就試 tput，再不行用退路值。
COLS="${COLUMNS:-}"
case "$COLS" in ''|*[!0-9]*) COLS=$(tput cols 2>/dev/null) ;; esac
case "$COLS" in ''|*[!0-9]*|0) COLS=$FALLBACK_COLS ;; esac
COLS=$(( COLS - LINE_MARGIN ))

jq -r --argjson cols "$COLS" '
  # ---- 顯示寬度：CJK、全形、emoji 佔兩欄，其餘一欄（與 mod 相同的區段） ----
  def cw: if (. >= 4352 and . <= 4447) or (. >= 8986 and . <= 8987) or (. >= 9193 and . <= 9203)
             or (. >= 11904 and . <= 42191) or (. >= 44032 and . <= 55203) or (. >= 63744 and . <= 64255)
             or (. >= 65072 and . <= 65103) or (. >= 65280 and . <= 65376) or (. >= 65504 and . <= 65510)
             or (. >= 127744 and . <= 129791) or (. >= 131072 and . <= 262141)
          then 2 else 1 end;
  def dwidth: [explode[] | cw] | add // 0;
  # 依顯示寬度截斷；放不下時保留一欄給 …。
  def truncw($w):
    if dwidth <= $w then .
    elif $w < 1 then ""
    else reduce explode[] as $c ({s: [], w: 0, done: false};
           if .done then .
           elif .w + ($c | cw) > $w - 1 then .done = true
           else .s += [$c] | .w += ($c | cw) end)
         | (.s | implode) + "…" end;
  def paint($c): "\u001b[38;2;\($c)m" + . + "\u001b[0m";

  .lines[]
  | ([.[] | select(.[2] != 1) | .[0] | dwidth] | add // 0) as $fixed
  | map(.[1] as $c
        | (if .[2] == 1 then (.[0] | truncw($cols - $fixed)) else .[0] end)
        | if . == "" then "" else paint($c) end)
  | join("")
' "$VIEW" 2>/dev/null || fallback
