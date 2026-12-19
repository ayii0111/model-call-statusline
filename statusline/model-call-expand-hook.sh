#!/usr/bin/env bash
# UserPromptExpansion hook for /model-call-expand
#
# 目的是讓 /model-call-expand 純粹在本機生效，完全不驚動模型。
#
# CC 處理 slash command 的順序是：認出指令 → 觸發 UserPromptExpansion →
# 若 hook 回傳 decision:"block" 就終止，commands 檔案的內容從未送出。
# 所以這支腳本在「展開階段」把事情做完再 block，整個流程不會產生任何
# 一次模型呼叫 —— 這正是先前用 ctrl+q 送 ! 指令做不到的地方：
# 那條路每按一次都會喚醒模型回一整輪。
#
# 搭配 commands/model-call-expand.md 的 disable-model-invocation: true。

set -u

cat >/dev/null 2>&1   # 吃掉 stdin 的 hook payload，不讀也要收

CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
FOLD_SH="$CLAUDE_DIR/statusline-model-call/fold.sh"

if [ -f "$FOLD_SH" ]; then
  # 後面的參數（/model-call-expand collapse 這種）原樣轉給 fold.sh；沒給就是 toggle。
  out=$(bash "$FOLD_SH" ${CLAUDE_USER_PROMPT_ARGS:-} 2>&1) || out="切換失敗"
else
  out="找不到 $FOLD_SH"
fi

# reason 會顯示給使用者看，所以直接把 fold.sh 的輸出帶出去。
# 用 bash 組 JSON（Windows 執行時沒有 jq），自行跳脫反斜線、引號與控制字元，
# 免得輸出裡有引號或換行時炸掉。
bs='\' dq='"'
# 取代內容要加引號：bash 5.2 起會把沒加引號的反斜線當成跳脫字元
out=${out//"$bs"/"$bs$bs"}
out=${out//"$dq"/"$bs$dq"}
out=${out//$'\r'/}
out=${out//$'\n'/"${bs}n"}
out=${out//$'\t'/"${bs}t"}
printf '{"decision":"block","reason":"%s"}\n' "$out"
