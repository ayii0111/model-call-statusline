#!/usr/bin/env bash
# statusline-model-call 安裝腳本（mod 版），macOS 與 Windows（Git Bash）共用
# Windows 由 install.ps1 找到 Git Bash 後呼叫本腳本；也可以直接在 Git Bash 執行。
#
# 由兩部分組成，缺一不可：
#   1. mod（model-call、stream-tap）：在 CC 程序內聽事件，把狀態列內容寫成 view 檔。
#      走 CC 正規的 plugin 途徑 —— 從本 repo 自帶的市場安裝兩個 plugin。
#      不用 CLAUDE_CODE_PLUGIN_DIRS：它會讓專案內 session 的 auto-mode 擋下 Edit。
#   2. statusLine 腳本（model-call-view.sh）：讀 view 檔印出來。
#      statusLine 屬於 settings.json 層級，plugin 管不到，所以照舊由本腳本接上：
#        A. 沒人用 statusLine → command 直接指向 model-call-view.sh
#        B. 已有其他工具佔用 → 產生統一入口 statusline-wrapper.sh，兩者並存
#
# 與 buty-statusline 可同時安裝、順序不限：共用統一入口，refreshInterval 歸 buty 管（見第 3 段）。
# Windows 沒有 jq 時會下載到 ~/.claude/statusline-model-call/bin/（只在安裝／移除時用）。
#
# 可重跑：重跑即更新 mod 與腳本，設定檔 config.sh 永遠不覆蓋。
set -e

NAME="statusline-model-call"
MARKETPLACE="model-call"                   # 本 repo 自帶的市場；第 1 段可能改用 plugins-hybrid
OLD_MARKETPLACES="model-call-statusline"   # 舊版自帶的市場，遷移時清掉
GITHUB_REPO="ayii0111/model-call-statusline"
MARKET_SOURCE="${MODEL_CALL_MARKET_SOURCE:-https://github.com/$GITHUB_REPO.git}"   # 開發時可指到本機目錄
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
TOOL_VIEW="$TOOL_DIR/model-call-view.sh"
TOOL_CONFIG="$TOOL_DIR/config.sh"
TOOL_FOLD="$TOOL_DIR/fold.sh"
TOOL_HOOK="$TOOL_DIR/model-call-expand-hook.sh"
WRAPPER="$CLAUDE_DIR/statusline-wrapper.sh"
BUTY_RE='/(buty-statusline|coralline)/statusline\.sh'   # buty-statusline 的指令（coralline 是舊名）
REFRESH_MARK="$TOOL_DIR/refresh-interval-set"   # 存在＝refreshInterval 1 是本工具設的，不是使用者

BEGIN_MARK="# >>> $NAME >>>"
END_MARK="# <<< $NAME <<<"

# 寫進 settings.json 的路徑：Windows 用 C:/Users/... 的形式，Git Bash 與 Windows 程式都認得
native_path() { if [ "$OS" = win ]; then cygpath -m "$1"; else printf '%s' "$1"; fi; }
SELF_CMD="bash \"$(native_path "$TOOL_VIEW")\""
# Windows 沒有可靠的執行權限，hook 一律用 bash 呼叫
if [ "$OS" = win ]; then HOOK_CMD="bash \"$(native_path "$TOOL_HOOK")\""; else HOOK_CMD="$TOOL_HOOK"; fi

command -v claude >/dev/null 2>&1 || { echo "✗ 需要 claude，請先安裝。" >&2; exit 1; }

# 舊的 Windows 專用版還在就停下，不做任何更動；由執行安裝的人（或 agent）自行移除後再重跑
if [ "$OS" = win ] && claude plugin list --json 2>/dev/null | grep -F '@model-call-statusline-win"' >/dev/null; then
  echo "✗ 已經安裝了舊的 Windows 版：model-call-statusline-win，本次未做任何更動。請先在 PowerShell 移除，再重新執行安裝：" >&2
  echo "  irm https://raw.githubusercontent.com/ayii0111/model-call-statusline-win/main/uninstall.ps1 | iex" >&2
  exit 1
fi

# 把字串包成單引號 shell literal（內部單引號轉義為 '\''）
squote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

# curl | bash 時本機沒有原始碼：先 clone，再執行 clone 下來的 install.sh
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd)"
SRC_DIR="$REPO_DIR/statusline"
if [ ! -f "$SRC_DIR/model-call-view.sh" ]; then
  command -v git >/dev/null 2>&1 || { echo "✗ 需要 git。" >&2; exit 1; }
  BOOT=$(mktemp -d)
  git clone -q --depth 1 "https://github.com/$GITHUB_REPO.git" "$BOOT/model-call-statusline"
  rc=0; bash "$BOOT/model-call-statusline/install.sh" "$@" || rc=$?
  rm -rf "$BOOT"; exit $rc
fi

# ---- 0. jq ----
# Git for Windows 沒有附 jq：下載官方版本並驗證 SHA256
if [ "$OS" = win ]; then
  PATH="$TOOL_DIR/bin:$PATH"
  if ! command -v jq >/dev/null 2>&1; then
    JQ_URL="https://github.com/jqlang/jq/releases/latest/download"
    JQ_ASSET="jq-windows-amd64.exe"
    mkdir -p "$TOOL_DIR/bin"
    curl -fsSL -o "$TOOL_DIR/bin/jq.download" "$JQ_URL/$JQ_ASSET"
    WANT=$(curl -fsSL "$JQ_URL/sha256sum.txt" | tr -d '\r' | awk -v f="$JQ_ASSET" '{ n = $2; sub(/^\*/, "", n) } n == f { print $1; exit }')
    GOT=$(sha256sum < "$TOOL_DIR/bin/jq.download" | awk '{ print $1 }')
    if [ -z "$WANT" ] || [ "$WANT" != "$GOT" ]; then
      rm -f "$TOOL_DIR/bin/jq.download"
      echo "✗ jq 下載後驗證失敗（SHA256 不符）。" >&2; exit 1
    fi
    mv -f "$TOOL_DIR/bin/jq.download" "$TOOL_DIR/bin/jq.exe"
    echo "· 已下載 jq：$TOOL_DIR/bin/jq.exe"
  fi
fi
command -v jq >/dev/null 2>&1 || { echo "✗ 需要 jq，請先安裝。" >&2; exit 1; }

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

# fetch <檔名> <目的地>：從本機 statusline/ 複製
fetch() { cp "$SRC_DIR/$1" "$2"; }

# ---- 1. mod：從市場安裝兩個 plugin ----
# plugin 由市場從 GitHub 取得並複製到 ~/.claude/plugins/cache，不依賴本機 repo 路徑。
# 預設用本 repo 自帶的公開市場（model-call）。作者自己的裝置已註冊 plugins-hybrid 時沿用它，
# 由它的 install-all.sh 呼叫時市場已更新好，略過更新。
if [ -n "${PLUGINS_HYBRID_MARKET_READY:-}" ] || has_market plugins-hybrid; then
  MARKETPLACE="plugins-hybrid"
  OLD_MARKETPLACES="$OLD_MARKETPLACES model-call"   # 兩個市場都裝會重複載入，只留一個
fi
if [ -z "${PLUGINS_HYBRID_MARKET_READY:-}" ]; then
  if has_market "$MARKETPLACE"; then
    claude plugin marketplace update "$MARKETPLACE" >/dev/null
    echo "· 已更新 marketplace：$MARKETPLACE"
  else
    claude plugin marketplace add "$MARKET_SOURCE" >/dev/null
    echo "· 已註冊 marketplace：$MARKETPLACE"
  fi
fi

# 遷移：清掉舊版自帶市場（含 ~/.claude 底下的快照）的安裝，避免 mod 重複載入
# 腳本、config.sh 與入口檔標記的位置都相同，後面的步驟會直接接手更新
for m in $OLD_MARKETPLACES; do
  has_market "$m" || continue
  for p in $PLUGINS; do
    claude plugin uninstall "$p@$m" >/dev/null 2>&1 || true
  done
  claude plugin marketplace remove "$m" >/dev/null 2>&1 || true
  rm -rf "$TOOL_DIR/marketplace"
  echo "· 已移除舊 marketplace：$m"
done

for p in $PLUGINS; do
  id="$p@$MARKETPLACE"
  if has_plugin "$id"; then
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
# buty-statusline 的 refresh-all.sh 正在背景改 settings.json 時，先等它結束（最多 60 秒）
# coralline 是 buty 舊版（Windows 專用版仍在用）的目錄名
i=0
while { [ -d "$HOME/.claude/buty-statusline/refresh-all.lock" ] || [ -d "$HOME/.claude/coralline/refresh-all.lock" ]; } \
      && [ "$i" -lt 60 ]; do sleep 1; i=$((i + 1)); done

[ -f "$SETTINGS" ] || printf '{}\n' > "$SETTINGS"
PREV=$(jq -r '.statusLine.command // empty' "$SETTINGS" | tr -d '\r')
cp "$SETTINGS" "$SETTINGS.bak-$NAME"

# 把本工具的區塊放到入口檔最後，先拿掉既有的：
#   - marker 區塊（含舊版解析 transcript 的）
#   - 沒有標記的本工具列：先裝本工具再裝 buty 時，buty 會把原指令包進入口檔，不清掉就會重複
write_block() {
  local tmp
  tmp=$(mktemp)
  {
    awk -v b="$BEGIN_MARK" -v e="$END_MARK" -v n="/$NAME/" '
      $0 == b { skip = 1; next }
      skip && $0 == e { skip = 0; next }
      skip { next }
      /^run / && index($0, n) { next }
      { print }
    ' "$WRAPPER"
    printf '\n%s\n' "$BEGIN_MARK"
    printf 'run %s\n' "$(squote "$SELF_CMD")"
    printf '%s\n' "$END_MARK"
  } | cat -s > "$tmp"
  mv "$tmp" "$WRAPPER"
  chmod +x "$WRAPPER"
}

case "$PREV" in
  # 已經指向統一入口 → 換掉本工具的區塊（可重入）
  *statusline-wrapper.sh*)
    NEW_CMD="$PREV"
    [ -f "$WRAPPER" ] || { echo "✗ command 指向 $WRAPPER 但檔案不存在。" >&2; exit 1; }
    write_block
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
    NEW_CMD="bash \"$(native_path "$WRAPPER")\""
    echo "· 偵測到既有 statusLine，已建立統一入口：$WRAPPER"
    echo "  納入原指令：$PREV"
    ;;
esac

# refreshInterval: 1 是讀秒與閃爍的驅動來源，不要調大。例外：
#   - buty-statusline 在時歸它管：設 0（事件驅動），由它的 refresh-all.sh 控制
#   - Windows：使用者自己設成大於 0 就保留（macOS 沿用原本做法，一律寫入）
CUR=$(jq -r '.statusLine.refreshInterval // 0' "$SETTINGS" | tr -d '\r')
KEEP=0
if [ "$OS" = win ]; then
  case "$CUR" in *[1-9]*) KEEP=1 ;; esac
  if [ "$CUR" = 1 ] && [ -f "$REFRESH_MARK" ]; then KEEP=0; fi   # 這個 1 是本工具設的
fi
if [ "$KEEP" = 1 ]; then
  INTERVAL="$CUR"
elif [ "$NEW_CMD" != "$SELF_CMD" ] && grep -qE "$BUTY_RE" "$WRAPPER"; then
  INTERVAL=0
else
  INTERVAL=1
  if [ "$CUR" = 0 ]; then : > "$REFRESH_MARK"; fi
fi
# 只改這三個欄位，其他（例如 padding）保留
edit_settings --arg cmd "$NEW_CMD" --argjson n "$INTERVAL" \
  '.statusLine = ((.statusLine // {}) + { type: "command", command: $cmd, refreshInterval: $n })'
echo "· statusLine 已接上（refreshInterval ${INTERVAL}）。"

# ---- 4. /model-call-expand：純本機的展開／收合指令 ----
# 指令檔帶 disable-model-invocation: true，再用 UserPromptExpansion hook
# 在展開階段做完事情並 block —— 整條路不會產生任何一次模型呼叫。
mkdir -p "$CLAUDE_DIR/commands"
if fetch model-call-expand.md "$CLAUDE_DIR/commands/model-call-expand.md" 2>/dev/null \
   && fetch model-call-expand-hook.sh "$TOOL_HOOK" 2>/dev/null; then
  chmod +x "$TOOL_HOOK"

  # 註冊 hook。用 matcher 認指令名，且先濾掉自己既有的那筆再加回去，
  # 重跑 install.sh 才不會越疊越多。
  edit_settings --arg hook "$HOOK_CMD" '
    .hooks //= {}
    | .hooks.UserPromptExpansion //= []
    | .hooks.UserPromptExpansion =
        ((.hooks.UserPromptExpansion | map(select(.matcher != "model-call-expand")))
         + [{ matcher: "model-call-expand",
              hooks: [{ type: "command", command: $hook, timeout: 10 }] }])
  '
  echo "· 已註冊 /model-call-expand（純本機，不呼叫模型）"
fi

echo "✓ 安裝完成（原 settings.json 已備份為 settings.json.bak-${NAME}）。"
echo "  重啟 CC 後生效；/calls 可往回翻看紀錄。"
