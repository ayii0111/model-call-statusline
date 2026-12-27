#!/usr/bin/env bash
# statusline-model-call 移除腳本，macOS 與 Windows（Git Bash）共用；Windows 由 uninstall.ps1 呼叫
#
# 對應安裝時的兩部分：
#   1. mod：解除安裝兩個 plugin，並移除本 repo 自帶的市場（plugins-hybrid 市場保留，由它的 uninstall-all.sh 移除）
#   2. statusLine：
#      A. command 直接指向本工具 → 移除 statusLine 欄位
#      B. command 指向統一入口   → 只從入口檔裡刪掉本工具的 marker 區塊，
#         入口檔與其他工具原封不動
#
# 使用者自訂的 config.sh 一律保留。
set -e

NAME="statusline-model-call"
MARKETPLACE="plugins-hybrid"
OWN_MARKETPLACES="model-call model-call-statusline"   # 本 repo 自帶的市場與它的舊名，只有本工具在用
PLUGINS="model-call stream-tap"

case "${OSTYPE:-}" in
  darwin*) OS=mac ;;
  msys*|mingw*|cygwin*) OS=win ;;
  *) OS=other ;;
esac

CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
[ "$OS" = win ] && CLAUDE_DIR="$(cygpath -u "$CLAUDE_DIR")"
SETTINGS="$CLAUDE_DIR/settings.json"
TOOL_DIR="$CLAUDE_DIR/$NAME"
WRAPPER="$CLAUDE_DIR/statusline-wrapper.sh"
BUTY_RE='/(buty-statusline|coralline)/statusline\.sh'   # buty-statusline 的指令（coralline 是舊名）
REFRESH_MARK="$TOOL_DIR/refresh-interval-set"   # 存在＝refreshInterval 1 是本工具設的，不是使用者

BEGIN_MARK="# >>> $NAME >>>"
END_MARK="# <<< $NAME <<<"

# Windows：安裝時下載的 jq.exe，或 buty-statusline 的那一份
[ "$OS" = win ] && PATH="$TOOL_DIR/bin:$HOME/.claude/buty-statusline/bin:$PATH"
command -v jq >/dev/null 2>&1 || {
  echo "✗ 需要 jq。" >&2
  exit 1
}

# 用 jq 改寫 settings.json（Windows 版 jq 輸出 CRLF，去掉 CR）；結果是空的就不動原檔
edit_settings() {
  local tmp
  tmp=$(mktemp)
  jq "$@" "$SETTINGS" | tr -d '\r' > "$tmp"
  [ -s "$tmp" ] || { rm -f "$tmp"; echo "✗ 無法改寫 ${SETTINGS}（內容不是合法的 JSON？）" >&2; exit 1; }
  mv "$tmp" "$SETTINGS"
}

# 用 --json 判斷市場與 plugin 是否存在，不比對清單的行首符號（因平台而異）
has_market() { claude plugin marketplace list --json 2>/dev/null | grep -E "\"name\":[[:space:]]*\"$1\"" >/dev/null; }
has_plugin() { claude plugin list --json 2>/dev/null | grep -F "\"$1\"" >/dev/null; }

# ---- 1. mod ----
if command -v claude >/dev/null 2>&1; then
  for m in $MARKETPLACE $OWN_MARKETPLACES; do
    for p in $PLUGINS; do
      id="$p@$m"
      if has_plugin "$id"; then
        claude plugin uninstall "$id" >/dev/null
        echo "· 已解除安裝 mod：$id"
      fi
    done
  done
  for m in $OWN_MARKETPLACES; do
    if has_market "$m"; then
      claude plugin marketplace remove "$m" >/dev/null
      echo "· 已移除 marketplace：$m"
    fi
  done
fi

# ---- 2. statusLine ----
# buty-statusline 的 refresh-all.sh 正在背景改 settings.json 時，先等它結束（最多 60 秒）
# coralline 是 buty 舊版（Windows 專用版仍在用）的目錄名
i=0
while { [ -d "$HOME/.claude/buty-statusline/refresh-all.lock" ] || [ -d "$HOME/.claude/coralline/refresh-all.lock" ]; } \
      && [ "$i" -lt 60 ]; do sleep 1; i=$((i + 1)); done

PREV=""
if [ -f "$SETTINGS" ]; then
  cp "$SETTINGS" "$SETTINGS.bak-$NAME"
  PREV=$(jq -r '.statusLine.command // empty' "$SETTINGS" | tr -d '\r')
fi

# 是否要清掉 settings.json 的 statusLine 欄位
DROP_FIELD=0

case "$PREV" in
  *statusline-wrapper.sh*)
    if [ -f "$WRAPPER" ] && grep -qF "/$NAME/" "$WRAPPER"; then
      # 沒有標記的本工具列（buty 安裝時包進來的原指令）也一併拿掉，否則會指向已刪除的腳本
      TMP=$(mktemp)
      awk -v b="$BEGIN_MARK" -v e="$END_MARK" -v n="/$NAME/" '
        $0 == b { skip = 1; next }
        skip && $0 == e { skip = 0; next }
        skip { next }
        /^run / && index($0, n) { next }
        { print }
      ' "$WRAPPER" | cat -s > "$TMP"
      mv "$TMP" "$WRAPPER"
      chmod +x "$WRAPPER"
      echo "· 已從入口檔移除本工具區塊：$WRAPPER"
    fi
    # 入口檔已無任何工具 → 留著只會讓 statusLine 變空白，一併清掉
    if [ -f "$WRAPPER" ] && ! grep -q '^run ' "$WRAPPER"; then
      rm -f "$WRAPPER"
      DROP_FIELD=1
      echo "· 入口檔已無其他工具，一併移除。"
    elif [ -f "$WRAPPER" ] && grep -qE "$BUTY_RE" "$WRAPPER"; then
      # refreshInterval 歸 buty 管；claude plugin 指令會把值為 0 的欄位拿掉，補回來
      edit_settings 'if .statusLine.refreshInterval == null then .statusLine.refreshInterval = 0 else . end'
    elif [ -f "$REFRESH_MARK" ]; then
      # 每秒刷新是本工具設的，其他工具不需要，還原
      edit_settings 'if .statusLine.refreshInterval == 1 then del(.statusLine.refreshInterval) else . end'
    fi
    ;;
  *"$NAME/"*)
    DROP_FIELD=1
    ;;
esac

if [ "$DROP_FIELD" = 1 ] && [ -f "$SETTINGS" ]; then
  edit_settings 'del(.statusLine)'
  echo "· 已移除 settings.json 的 statusLine 欄位。"
fi

# ---- 3. /model-call-expand 的指令檔與 hook（hook 只認 matcher=="model-call-expand" 那一筆）----
rm -f "$CLAUDE_DIR/commands/model-call-expand.md"
if [ -f "$SETTINGS" ]; then
  edit_settings '
    if (.hooks.UserPromptExpansion? | type) == "array" then
      .hooks.UserPromptExpansion |= map(select(.matcher != "model-call-expand"))
      | if (.hooks.UserPromptExpansion | length) == 0
        then del(.hooks.UserPromptExpansion) else . end
      | if .hooks == {} then del(.hooks) else . end
    else . end
  '
  echo "· 已移除 /model-call-expand 指令與其 hook。"
fi

# ---- 4. 腳本與 mod 寫的狀態檔；config.sh 是使用者自己的，保留不刪 ----
rm -f "$TOOL_DIR/model-call-view.sh" "$TOOL_DIR/model-call-view-json.sh" "$TOOL_DIR/model-call.sh" "$TOOL_DIR/fold.sh" \
      "$TOOL_DIR/model-call-expand-hook.sh" "$TOOL_DIR/fold" "$REFRESH_MARK"
# 還開著的 session 會繼續寫 view/、live/，刪到一半又長出新檔時 rm 會失敗；留下的只是狀態檔，不中斷移除
rm -rf "$TOOL_DIR/view" "$TOOL_DIR/live" "$TOOL_DIR/marketplace" "$TOOL_DIR/bin" 2>/dev/null || true
if rmdir "$TOOL_DIR" 2>/dev/null; then
  echo "· 已移除 $TOOL_DIR"
elif [ -d "$TOOL_DIR" ]; then
  printf '· 保留 %s （內有你的 config.sh）\n' "$TOOL_DIR"
fi

echo "✓ 已移除 ${NAME}。重啟 CC 套用。"
