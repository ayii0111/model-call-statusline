#!/usr/bin/env bash
# statusline-model-call 移除腳本
#
# 對應安裝時的兩部分：
#   1. mod：解除安裝兩個 plugin（plugins-hybrid 市場本身保留，由市場的 uninstall-all.sh 移除）
#   2. statusLine：
#      A. command 直接指向本工具 → 移除 statusLine 欄位
#      B. command 指向統一入口   → 只從入口檔裡刪掉本工具的 marker 區塊，
#         入口檔與其他工具原封不動
#
# 使用者自訂的 config.sh 一律保留。
set -e

NAME="statusline-model-call"
MARKETPLACE="plugins-hybrid"
OLD_MARKETPLACE="model-call-statusline"   # 舊版自帶的市場
PLUGINS="model-call stream-tap"

CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
SETTINGS="$CLAUDE_DIR/settings.json"
TOOL_DIR="$CLAUDE_DIR/$NAME"
WRAPPER="$CLAUDE_DIR/statusline-wrapper.sh"

BEGIN_MARK="# >>> $NAME >>>"
END_MARK="# <<< $NAME <<<"

command -v jq >/dev/null 2>&1 || {
  echo "✗ 需要 jq。" >&2
  exit 1
}

# ---- 1. mod ----
if command -v claude >/dev/null 2>&1; then
  INSTALLED=$(claude plugin list 2>/dev/null || true)
  for m in "$MARKETPLACE" "$OLD_MARKETPLACE"; do
    for p in $PLUGINS; do
      id="$p@$m"
      if printf '%s' "$INSTALLED" | grep -qF "$id"; then
        claude plugin uninstall "$id" >/dev/null
        echo "· 已解除安裝 mod：$id"
      fi
    done
  done
  if claude plugin marketplace list 2>/dev/null | grep -qE "❯ $OLD_MARKETPLACE\$"; then
    claude plugin marketplace remove "$OLD_MARKETPLACE" >/dev/null
    echo "· 已移除舊 marketplace：$OLD_MARKETPLACE"
  fi
fi

# ---- 2. statusLine ----
PREV=""
[ -f "$SETTINGS" ] && PREV=$(jq -r '.statusLine.command // empty' "$SETTINGS")

# 是否要清掉 settings.json 的 statusLine 欄位
DROP_FIELD=0

case "$PREV" in
  *statusline-wrapper.sh*)
    if [ -f "$WRAPPER" ] && grep -qF "$BEGIN_MARK" "$WRAPPER"; then
      TMP=$(mktemp)
      sed "/^$BEGIN_MARK\$/,/^$END_MARK\$/d" "$WRAPPER" > "$TMP"
      mv "$TMP" "$WRAPPER"
      chmod +x "$WRAPPER"
      echo "· 已從入口檔移除本工具區塊：$WRAPPER"
    fi
    # 入口檔已無任何工具 → 留著只會讓 statusLine 變空白，一併清掉
    if [ -f "$WRAPPER" ] && ! grep -q '^run ' "$WRAPPER"; then
      rm -f "$WRAPPER"
      DROP_FIELD=1
      echo "· 入口檔已無其他工具，一併移除。"
    fi
    ;;
  *"$NAME/"*)
    DROP_FIELD=1
    ;;
esac

if [ "$DROP_FIELD" = 1 ] && [ -f "$SETTINGS" ]; then
  TMP=$(mktemp)
  jq 'del(.statusLine)' "$SETTINGS" > "$TMP"
  mv "$TMP" "$SETTINGS"
  echo "· 已移除 settings.json 的 statusLine 欄位。"
fi

# ---- 3. /model-call-expand 的指令檔與 hook（hook 只認 matcher=="model-call-expand" 那一筆）----
rm -f "$CLAUDE_DIR/commands/model-call-expand.md"
if [ -f "$SETTINGS" ]; then
  TMP=$(mktemp)
  jq '
    if (.hooks.UserPromptExpansion? | type) == "array" then
      .hooks.UserPromptExpansion |= map(select(.matcher != "model-call-expand"))
      | if (.hooks.UserPromptExpansion | length) == 0
        then del(.hooks.UserPromptExpansion) else . end
    else . end
  ' "$SETTINGS" > "$TMP" && mv "$TMP" "$SETTINGS"
  echo "· 已移除 /model-call-expand 指令與其 hook。"
fi

# ---- 4. 腳本與 mod 寫的狀態檔；config.sh 是使用者自己的，保留不刪 ----
rm -f "$TOOL_DIR/model-call-view.sh" "$TOOL_DIR/model-call-view-json.sh" "$TOOL_DIR/model-call.sh" "$TOOL_DIR/fold.sh" \
      "$TOOL_DIR/model-call-expand-hook.sh" "$TOOL_DIR/fold"
rm -rf "$TOOL_DIR/view" "$TOOL_DIR/live" "$TOOL_DIR/marketplace"
if rmdir "$TOOL_DIR" 2>/dev/null; then
  echo "· 已移除 $TOOL_DIR"
elif [ -d "$TOOL_DIR" ]; then
  printf '· 保留 %s （內有你的 config.sh）\n' "$TOOL_DIR"
fi

echo "✓ 已移除 ${NAME}。重啟 CC 套用。"
