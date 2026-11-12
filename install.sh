#!/usr/bin/env bash
# statusline-model-call 安裝腳本（mod 版）
#
# 由兩部分組成，缺一不可：
#   1. mod（model-call、stream-tap）：在 CC 程序內聽事件，把狀態列內容寫成 view 檔。
#      走 CC 正規的 plugin 途徑 —— 從 plugins-hybrid 市場安裝兩個 plugin。
#      不用 CLAUDE_CODE_PLUGIN_DIRS：它會讓專案內 session 的 auto-mode 擋下 Edit。
#   2. statusLine 腳本（model-call-view.sh）：讀 view 檔印出來。
#      statusLine 屬於 settings.json 層級，plugin 管不到，所以照舊由本腳本接上：
#        A. 沒人用 statusLine → command 直接指向 model-call-view.sh
#        B. 已有其他工具佔用 → 產生統一入口 statusline-wrapper.sh，兩者並存
#
# 可重跑：重跑即更新 mod 與腳本，設定檔 config.sh 永遠不覆蓋。
set -e

NAME="statusline-model-call"
MARKETPLACE="plugins-hybrid"
OLD_MARKETPLACE="model-call-statusline"   # 舊版自帶的市場，遷移時清掉
GITHUB_REPO="ayii0111/model-call-statusline"
PLUGINS="model-call stream-tap"

CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
SETTINGS="$CLAUDE_DIR/settings.json"
TOOL_DIR="$CLAUDE_DIR/$NAME"
TOOL_VIEW="$TOOL_DIR/model-call-view.sh"
TOOL_CONFIG="$TOOL_DIR/config.sh"
TOOL_FOLD="$TOOL_DIR/fold.sh"
TOOL_HOOK="$TOOL_DIR/model-call-expand-hook.sh"
WRAPPER="$CLAUDE_DIR/statusline-wrapper.sh"

BEGIN_MARK="# >>> $NAME >>>"
END_MARK="# <<< $NAME <<<"
SELF_CMD="bash \"$TOOL_VIEW\""

for bin in jq claude; do
  command -v "$bin" >/dev/null 2>&1 || {
    echo "✗ 需要 $bin，請先安裝。" >&2
    exit 1
  }
done

# 把字串包成單引號 shell literal（內部單引號轉義為 '\''）
squote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

# curl | bash 時本機沒有原始碼：先 clone（私人 repo，git 經 gh 認證），再執行 clone 下來的 install.sh
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd)"
SRC_DIR="$REPO_DIR/statusline"
if [ ! -f "$SRC_DIR/model-call-view.sh" ]; then
  command -v git >/dev/null 2>&1 || { echo "✗ 需要 git。" >&2; exit 1; }
  BOOT=$(mktemp -d)
  git clone -q --depth 1 "https://github.com/$GITHUB_REPO.git" "$BOOT/model-call-statusline"
  rc=0; bash "$BOOT/model-call-statusline/install.sh" "$@" || rc=$?
  rm -rf "$BOOT"; exit $rc
fi

# fetch <檔名> <目的地>：從本機 statusline/ 複製
fetch() { cp "$SRC_DIR/$1" "$2"; }

# ---- 1. mod：從 plugins-hybrid 市場安裝兩個 plugin ----
# plugin 由市場從 GitHub 取得並複製到 ~/.claude/plugins/cache，不依賴本機 repo 路徑。
# 由 plugins-hybrid 的 install-all.sh 呼叫時，市場已註冊好，略過
if [ -z "${PLUGINS_HYBRID_MARKET_READY:-}" ]; then
  if claude plugin marketplace list 2>/dev/null | grep -qE "❯ ${MARKETPLACE}\$"; then
    claude plugin marketplace update "$MARKETPLACE" >/dev/null
    echo "· 已更新 marketplace：$MARKETPLACE"
  else
    claude plugin marketplace add "ayii0111/$MARKETPLACE" >/dev/null
    echo "· 已註冊 marketplace：$MARKETPLACE"
  fi
fi

# 遷移：清掉舊版自帶市場（含 ~/.claude 底下的快照）的安裝，避免 mod 重複載入
if claude plugin marketplace list 2>/dev/null | grep -qE "❯ ${OLD_MARKETPLACE}\$"; then
  for p in $PLUGINS; do
    claude plugin uninstall "$p@$OLD_MARKETPLACE" >/dev/null 2>&1 || true
  done
  claude plugin marketplace remove "$OLD_MARKETPLACE" >/dev/null 2>&1 || true
  rm -rf "$TOOL_DIR/marketplace"
  echo "· 已移除舊 marketplace：$OLD_MARKETPLACE"
fi

INSTALLED=$(claude plugin list 2>/dev/null || true)
for p in $PLUGINS; do
  id="$p@$MARKETPLACE"
  if printf '%s' "$INSTALLED" | grep -qF "$id"; then
    claude plugin update "$id" >/dev/null
    echo "· 已更新 mod：$id"
  else
    claude plugin install "$id" --scope user >/dev/null
    echo "· 已安裝 mod：$id"
  fi
done

# ---- 2. 放置 statusLine 腳本與切換腳本（每次都覆蓋，它們不含使用者設定）----
mkdir -p "$TOOL_DIR"
fetch model-call-view.sh "$TOOL_VIEW" || { echo "✗ 無法取得 model-call-view.sh。" >&2; exit 1; }
chmod +x "$TOOL_VIEW"
# 過渡用：還沒重載新版 mod 的 session 只有 .json，由 model-call-view.sh 轉給它用 jq 印
fetch model-call-view-json.sh "$TOOL_DIR/model-call-view-json.sh" || { echo "✗ 無法取得 model-call-view-json.sh。" >&2; exit 1; }
echo "· 已安裝腳本：$TOOL_VIEW"

if fetch fold.sh "$TOOL_FOLD" 2>/dev/null; then
  chmod +x "$TOOL_FOLD"
  echo "· 已安裝切換腳本：$TOOL_FOLD"
fi

# ---- 2a. 設定檔（已存在就絕不覆蓋，那是使用者自己的；mod 也讀這份）----
if [ -f "$TOOL_CONFIG" ]; then
  echo "· 設定檔已存在，保留不動：$TOOL_CONFIG"
else
  fetch config.sh "$TOOL_CONFIG" || { echo "✗ 無法取得 config.sh。" >&2; exit 1; }
  echo "· 已建立設定檔（範例全為註解）：$TOOL_CONFIG"
fi

# ---- 3. 接上 statusLine ----
[ -f "$SETTINGS" ] || printf '{}\n' > "$SETTINGS"
PREV=$(jq -r '.statusLine.command // empty' "$SETTINGS")
cp "$SETTINGS" "$SETTINGS.bak-$NAME"

# 本工具在入口檔裡的區塊；舊版（解析 transcript）的區塊也會被換成這個
write_block() {
  {
    printf '\n%s\n' "$BEGIN_MARK"
    printf 'run %s\n' "$(squote "$SELF_CMD")"
    printf '%s\n' "$END_MARK"
  } >> "$WRAPPER"
}

case "$PREV" in
  # 已經指向統一入口 → 換掉本工具的區塊（可重入）
  *statusline-wrapper.sh*)
    NEW_CMD="$PREV"
    [ -f "$WRAPPER" ] || { echo "✗ command 指向 $WRAPPER 但檔案不存在。" >&2; exit 1; }
    TMP=$(mktemp)
    sed "/^$BEGIN_MARK\$/,/^$END_MARK\$/d" "$WRAPPER" > "$TMP"
    mv "$TMP" "$WRAPPER"
    write_block
    chmod +x "$WRAPPER"
    echo "· 已在入口檔接上本工具：$WRAPPER"
    ;;

  # 沒人用，或原本直接指向本工具（含舊版 model-call.sh）→ 直接指向本工具
  ""|*"$NAME/"*)
    NEW_CMD="$SELF_CMD"
    echo "· statusLine 直接指向本工具。"
    ;;

  # 有其他工具佔用 → 建立統一入口，兩者並存
  *)
    cat > "$WRAPPER" <<'WRAPPER_HEAD'
#!/usr/bin/env bash
# statusline-wrapper —— statusLine 統一入口
#
# 每個工具一行 run '<指令>'，由上而下依序輸出，各自佔一列。
# stdin（CC 給的 statusLine JSON）只能讀一次，故先緩存再分別餵給每個工具。
#
# 帶 marker 的區塊由各工具的 install / uninstall 腳本自行維護，請勿手動編輯。

input=$(cat)
run() { printf '%s' "$input" | eval "$1"; }

WRAPPER_HEAD
    printf 'run %s\n' "$(squote "$PREV")" >> "$WRAPPER"
    write_block
    chmod +x "$WRAPPER"
    NEW_CMD="bash \"$WRAPPER\""
    echo "· 偵測到既有 statusLine，已建立統一入口：$WRAPPER"
    echo "  納入原指令：$PREV"
    ;;
esac

# refreshInterval: 1 是讀秒與閃爍的驅動來源，不要調大。
TMP=$(mktemp)
jq --arg cmd "$NEW_CMD" \
   '.statusLine = { type: "command", command: $cmd, refreshInterval: 1 }' \
   "$SETTINGS" > "$TMP"
mv "$TMP" "$SETTINGS"

# ---- 4. /model-call-expand：純本機的展開／收合指令 ----
# 指令檔帶 disable-model-invocation: true，再用 UserPromptExpansion hook
# 在展開階段做完事情並 block —— 整條路不會產生任何一次模型呼叫。
mkdir -p "$CLAUDE_DIR/commands"
if fetch model-call-expand.md "$CLAUDE_DIR/commands/model-call-expand.md" 2>/dev/null \
   && fetch model-call-expand-hook.sh "$TOOL_HOOK" 2>/dev/null; then
  chmod +x "$TOOL_HOOK"

  # 註冊 hook。用 matcher 認指令名，且先濾掉自己既有的那筆再加回去，
  # 重跑 install.sh 才不會越疊越多。
  TMP=$(mktemp)
  jq --arg hook "$TOOL_HOOK" '
    .hooks //= {}
    | .hooks.UserPromptExpansion //= []
    | .hooks.UserPromptExpansion =
        ((.hooks.UserPromptExpansion | map(select(.matcher != "model-call-expand")))
         + [{ matcher: "model-call-expand",
              hooks: [{ type: "command", command: $hook, timeout: 10 }] }])
  ' "$SETTINGS" > "$TMP" && mv "$TMP" "$SETTINGS"
  echo "· 已註冊 /model-call-expand（純本機，不呼叫模型）"
fi

echo "✓ 安裝完成（原 settings.json 已備份為 settings.json.bak-${NAME}）。"
echo "  重啟 CC 後生效；/calls 可往回翻看紀錄。"
