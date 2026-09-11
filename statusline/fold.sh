#!/usr/bin/env bash
# model-call fold —— 切換 statusLine 歷史區的展開／收合
#
# 用法：
#   fold.sh          切換（展開 ⇄ 收合）
#   fold.sh expand   強制展開
#   fold.sh collapse 強制收合
#   fold.sh auto     清掉覆寫，回到「在跑=展開、收工=收合」的預設
#
# 在 CC 裡用 ! 前綴執行，例如：
#   !~/.claude/statusline-model-call/fold.sh
#
# 寫進去的狀態只在「當下這一輪」有效 —— model-call.sh 會比對本檔的
# mtime 與本輪 user prompt 的時間，舊的自動失效。所以不需要記得清掉，
# 也不會發生「上次展開忘了收、之後每輪都很高」的情況。

set -u

CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
FOLD_FILE="$CLAUDE_DIR/statusline-model-call/fold"

mkdir -p "$(dirname "$FOLD_FILE")" 2>/dev/null || true

current=""
[ -f "$FOLD_FILE" ] && current=$(head -n1 "$FOLD_FILE" 2>/dev/null | tr -d '[:space:]')

case "${1:-toggle}" in
  expand|expanded)     next="expanded"  ;;
  collapse|collapsed)  next="collapsed" ;;
  auto|clear|reset)
    rm -f "$FOLD_FILE"
    echo "model-call: 回到自動（在跑=展開、收工=收合）"
    exit 0
    ;;
  toggle)
    # 沒有覆寫時，把第一次切換視為「展開」—— 會想按它的時機
    # 幾乎都是 agent 收工後想回頭看，那時預設是收合的。
    if [ "$current" = "expanded" ]; then next="collapsed"; else next="expanded"; fi
    ;;
  *)
    echo "用法: $(basename "$0") [toggle|expand|collapse|auto]" >&2
    exit 2
    ;;
esac

printf '%s\n' "$next" > "$FOLD_FILE"
echo "model-call: $next"
