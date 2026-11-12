#!/usr/bin/env bash
# model-call-view-json —— 過渡用：舊版 mod 只寫 .json 時，由 model-call-view.sh 轉來這裡用 jq 印
#
# 用法：model-call-view-json.sh <view json 路徑>
# 新版 mod 會另寫 .tsv，model-call-view.sh 就直接用 bash 印，不會再走到這裡。
# 所有 session 都重新載入新版 mod 之後，這支可以刪掉。

LINE_MARGIN=4
FALLBACK_COLS=100
COLS="${COLUMNS:-}"
case "$COLS" in ''|*[!0-9]*|0) COLS=$FALLBACK_COLS ;; esac
COLS=$(( COLS - LINE_MARGIN ))

jq -r --argjson cols "$COLS" '
  def cw: if (. >= 4352 and . <= 4447) or (. >= 8986 and . <= 8987) or (. >= 9193 and . <= 9203)
             or (. >= 11904 and . <= 42191) or (. >= 44032 and . <= 55203) or (. >= 63744 and . <= 64255)
             or (. >= 65072 and . <= 65103) or (. >= 65280 and . <= 65376) or (. >= 65504 and . <= 65510)
             or (. >= 127744 and . <= 129791) or (. >= 131072 and . <= 262141)
          then 2 else 1 end;
  def dwidth: [explode[] | cw] | add // 0;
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
' "$1" 2>/dev/null || printf '\033[38;2;204;113;120m⏵⏵ model-call\033[0m  \033[38;2;124;135;156m-\033[0m\n'
