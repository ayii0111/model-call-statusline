# statusline-model-call

A Claude Code statusLine add-on that reports, for the **most recent user prompt**, which capabilities the agent actually invoked.

```
~/cc-projects/new-pj ⬡ ▰▱▱▱▱▱▱▱▱▱ 7% ◆ Opus 5 ψ low 5h ▰▱▱▱▱▱▱▱▱▱ 6% ↺4h08m
⏵⏵ model-call  🔧 Bash×3 Read×2 │ 🎯 zsh-rule │ 🔌 claude_ai_Notion×2 │ 🤖 Explore │ 🪝 PreToolUse×3
⏳ zsh-rule ▸ Bash  檢查專案 git 狀態  ·  12s
✔ Read  model-call.sh  ·  1s
```

新增的是**第二列**，你原本的 statusLine 完全不動 —— 安裝時會把它接在上面一行。

## 顯示內容

| 圖示 | 類別 | 來源 |
|---|---|---|
| 🔧 | 內建工具 | `tool_use` 名稱（排除 Skill / Agent / MCP） |
| 🎯 | skill 與 slash command | `Skill` 的 `input.skill`、prompt 中的 `<command-name>` |
| 🔌 | MCP server | `mcp__<server>__<tool>` 的 server 段 |
| 🤖 | subagent | `Agent` / `Task` 的 `subagent_type` |
| 🪝 | hook | transcript 中的 `hook_success` attachment |

重複的項目會聚合為 `名稱×次數`。沒有內容的區段整段不顯示。

agent 還沒走到 Stop 時，行尾會出現 loading 動畫（frame 序列取自
[molovo/revolver](https://github.com/molovo/revolver) 的 `simpleDots`）；
這一輪沒有任何工具紀錄時，動畫會顯示在 `⏵⏵ model-call` 後面原本 `-` 的位置。

## 當前狀態與上一個工具（第三、四列）

用途是**在等待時判斷 agent 有沒有跑歪，決定要不要按 esc 中斷**。

```
⏳ zsh-rule ▸ Bash  檢查專案 git 狀態  ·  12s    ← 當前
✔ Read  model-call.sh  ·  1s                    ← 上一個
   歸屬(暗)   工具  主參數(亮)          耗時(暗)
```

三層亮度是刻意的：掃一眼先吃到最亮的「在動什麼」，需要細看時才往左右取「誰觸發的」和「跑多久了」。沒有內容的行整行不印，所以列數會在一到三列之間伸縮。

**當前這一行在沒有工具在跑、但這一輪還沒結束時，會顯示「思考中 · 耗時」。** 這不是湊數：實測 399 次呼叫，工具執行的中位數只有 2 秒（超過 5 秒的佔 21%），而工具與工具之間的模型思考中位數是 4 秒（超過 5 秒的佔 36%）。**使用者感受到的等待大部分是思考而不是工具**，少了這個分支，這一行會在你真正在等的那段時間反而是空的。

**上一個這一行帶成敗**：`✔` 成功（霧綠）、`✘` 失敗（磚紅，來自 `is_error`），耗時是最終值。agent 收工後它仍留著，等於一格捲動式的紀錄。

| 欄位 | 來源 |
|---|---|
| 歸屬 | `attributionSkill`（帶 plugin 前綴時只取冒號後那段）；沒有 skill 觸發就整段省略 |
| 工具 | 工具名；MCP 顯示 server 段 |
| 主參數 | `Bash`/`Agent` 取 `description`；`Read`/`Edit`/`Write` 取檔名、`Grep`/`Glob` 取 pattern、`WebSearch` 取 query、`WebFetch` 取 host、`Skill` 取 skill 名、MCP 取 tool 段 |
| 耗時 | `tool_use` 那行的 timestamp 到現在 |

判定方式是「有 `tool_use`、但還沒有對應的 `tool_result`」。平行呼叫時顯示最早開始的那一個 —— 你在等的是最慢的，而它通常就是最早開始的那個。

MCP 這裡刻意把主次對調（工具欄顯示 server、主參數顯示 tool 段）：卡住時你要知道的是 `notion-search` 還是 `notion-fetch`，不是 server 是誰。

`SHOW_INFLIGHT=0` 關掉當前那行、`SHOW_LAST=0` 關掉歷史那幾行，`INFLIGHT_MAXLEN` 調主參數的截斷長度。

### 展開與收合

歷史區的筆數跟著 agent 的忙閒走：

| 狀態 | 歷史筆數 |
|---|---|
| 這一輪還在跑 | `HISTORY_LINES` 筆（預設 3）——你正在等，需要看脈絡 |
| 收工後 | 1 筆 —— 沒事了，不該一直佔版面 |

想手動覆寫就跑切換腳本，在 CC 裡用 `!` 前綴：

```
!~/.claude/statusline-model-call/fold.sh            切換
!~/.claude/statusline-model-call/fold.sh expand     強制展開
!~/.claude/statusline-model-call/fold.sh auto       回到自動
```

覆寫**只在當下這一輪有效**——判斷方式是比對 `fold` 檔的 mtime 與本輪 user prompt 的時間，舊的自動失效。所以不必記得清掉，也不會發生「上次展開忘了收、之後每輪都很高」的情況。

**熱鍵綁不上去。** CC 的 keybindings 只能綁它內建的 `app:*` / `chat:*` 動作，沒有任何一個能執行 shell 指令；Ghostty 的 85 個 keybind action 裡也沒有 exec / spawn / coprocess。唯一的近似做法是在終端層把某個鍵綁成 `text:` 送出上面那行 `!` 指令，代價是每次都會在對話裡留下一個 bash 區塊。

## 已知限制

- **CLAUDE.md 規則的遵循與否無法偵測。** transcript 沒有任何對應訊號，這是資料面的限制，不是實作沒做。
- **plugin 只能半偵測。** 只有當 skill 名稱帶 plugin 前綴（如 `custom-skills:zsh-rule`）時才看得出來。
- 動畫換格由 `refreshInterval` 驅動，CC 的下限是 1 秒，所以比 revolver 原生的 0.4 秒慢一些。
- **在途工具列的「意圖」不是統一欄位。** 只有 `Bash` 和 `Agent` 的 schema 有 `description`，其餘工具沒有地方可以填意圖，只能退而取各自的識別欄位。曾評估改用「呼叫前那段 assistant 文字」，但實測 CC 把每個 `tool_use` 寫成獨立一行，往前找到 `text` 的機率只有 29%（其餘是 `thinking` 或連續呼叫），覆蓋率不足，已放棄。
- **`description` 的語言跟著 session 的語言指示走。** 想固定繁體中文，在 `CLAUDE.md` 加一條規則即可。

## 安裝

混合型，收錄於 [plugins-hybrid](https://github.com/ayii0111/plugins-hybrid) 市場。**請一律用 install.sh／uninstall.sh**，只用 `claude plugin install/uninstall` 會安裝或移除不完全（statusLine、hook、指令檔都在 plugin 之外）。

私人 repo：以下方式都需本機已登入有權限的 GitHub 帳號（`gh auth status` 確認）。

支援 macOS 與 Windows 10 x64，共用同一份程式。Windows 需要 Git for Windows（Claude Code 本來就需要），並先執行過 `gh auth setup-git`。

### 方式一：一鍵安裝

macOS（curl）：

```bash
curl -fsSL -H "Authorization: token $(gh auth token)" https://raw.githubusercontent.com/ayii0111/model-call-statusline/main/install.sh | bash
# 移除
curl -fsSL -H "Authorization: token $(gh auth token)" https://raw.githubusercontent.com/ayii0111/model-call-statusline/main/uninstall.sh | bash
```

Windows（PowerShell irm）：

```powershell
(irm -Headers @{Authorization="token $(gh auth token)"} https://raw.githubusercontent.com/ayii0111/model-call-statusline/main/install.ps1).TrimStart([char]0xFEFF) | iex
# 移除
(irm -Headers @{Authorization="token $(gh auth token)"} https://raw.githubusercontent.com/ayii0111/model-call-statusline/main/uninstall.ps1).TrimStart([char]0xFEFF) | iex
```

### 方式二：clone 後本地執行

```bash
git clone https://github.com/ayii0111/model-call-statusline.git
cd model-call-statusline
./install.sh          # macOS；移除：./uninstall.sh
.\install.ps1         # Windows；移除：.\uninstall.ps1
```

Windows 若因執行原則擋下本地 `.ps1`，改用 `powershell -ExecutionPolicy Bypass -File .\install.ps1`（移除同理）。

需要 `claude` CLI 與 `jq`（Windows 沒有 `jq` 時會自動下載並驗證 SHA256）。安裝後重啟 CC 套用。

舊的 Windows 版（`model-call-statusline-win`）還在時，安裝會回報已安裝並停下，不做任何更動。請先執行它的移除指令，再重新安裝：

```powershell
irm https://raw.githubusercontent.com/ayii0111/model-call-statusline-win/main/uninstall.ps1 | iex
```

### 平台差異

| 項目 | macOS | Windows |
|---|---|---|
| 安裝入口 | `install.sh` | `install.ps1` 找到 Git Bash 後執行同一支 `install.sh` |
| `jq` | 自行安裝 | 沒有時下載到 `~/.claude/statusline-model-call/bin/`，只在安裝／移除時用 |
| 寫入 `settings.json` 的路徑 | `/Users/...` | `C:/Users/...`，hook 以 `bash "..."` 呼叫 |
| mod 的家目錄 | `HOME` | 沒有 `HOME` 時用 `USERPROFILE` |
| `refreshInterval` | 一律寫入 | 使用者自己設成大於 0 的值會保留 |

### 與 buty-statusline 一起用

兩者可同時安裝，安裝與移除的順序不限，共用統一入口 `~/.claude/statusline-wrapper.sh`（buty 在第一列）。
`refreshInterval` 歸 buty 管：它在時設為 0（事件驅動，省電），所以讀秒與閃爍只在 CC 有事件時更新，不會每秒跳動；
沒有 buty 時才設為 1。`~/.claude/statusline-model-call/refresh-interval-set` 是「這個 1 由本工具設定」的標記，移除時據此還原。

### 安裝了什麼

本工具分兩部分，install.sh 一次裝好：

1. **mod**（`mods/model-call`、`mods/stream-tap`）—— 在 CC 程序內聽事件，把狀態列內容寫成
   `~/.claude/statusline-model-call/view/<session_id>.json`。兩個 plugin 收錄於
   [plugins-hybrid](https://github.com/ayii0111/plugins-hybrid) 市場（混合型），install.sh 會註冊該市場，
   再以 user scope 安裝 `model-call@plugins-hybrid`、`stream-tap@plugins-hybrid`。
   plugin 由市場從 GitHub 取得，裝好後與 repo 目錄無關 —— repo 搬家、改名或刪掉都不影響運作。
   舊版自帶的 marketplace `model-call-statusline` 若還在，會自動解除並移除。
   不使用 `CLAUDE_CODE_PLUGIN_DIRS`（它會讓專案內 session 的 auto-mode 擋下 Edit）。
2. **statusLine 腳本** —— 放到 `~/.claude/statusline-model-call/model-call-view.sh`，只負責讀 view 檔印出來。
   statusLine 每秒呼叫它一次，所以它**全程只用 bash 內建功能，不開任何程序**：
   mod 除了 `view/<session_id>.json`，還會寫一份預先上色、排好的 `view/<session_id>.tsv`，
   腳本只讀這份、依 `COLUMNS` 截斷主參數。舊版每次用 `cat`、`jq` ×2 與管線，約 8 個程序；
   開 5 個 session 時每分鐘差約 2000 個程序，闔蓋閒置時也一樣在跑。
   還沒重載新版 mod 的 session 只有 `.json`，會暫時轉給 `model-call-view-json.sh` 用 jq 印。

> mod 取自 GitHub，改了 `mods/` 的程式碼後要先推送，再重跑 install.sh 並重啟 CC 才會生效。
> 也可用 plugins-hybrid 市場的 `install-all.sh` 連同其他混合型專案一起安裝。

statusLine 依 `settings.json` 的現況分兩種形態接管
（兩種都會先備份為 `settings.json.bak-statusline-model-call`）：

**A. 原本沒有 statusLine** —— `command` 直接指向本工具：

```json
"statusLine": { "type": "command", "command": "bash \"~/.claude/statusline-model-call/model-call-view.sh\"", "refreshInterval": 1 }
```

**B. 已有其他工具佔用 statusLine** —— 建立統一入口 `~/.claude/statusline-wrapper.sh`，
把對方的指令與本工具一併納入、各佔一列，`command` 改指向這個入口檔。
對方的功能完全不受影響：

```bash
input=$(cat)
run() { printf '%s' "$input" | eval "$1"; }

run 'bash "/path/to/your-original-statusline.sh"'

# >>> statusline-model-call >>>
run 'bash "/Users/you/.claude/statusline-model-call/model-call-view.sh"'
# <<< statusline-model-call <<<
```

重跑 install.sh 即為更新（mod 與腳本都會更新），兩種形態都可重入，不會重複寫入；
舊版（解析 transcript）留下的區塊也會被換成新版。

## 移除

```bash
./uninstall.sh        # macOS
.\uninstall.ps1       # Windows
```

請用 uninstall.sh（Windows 為 uninstall.ps1）移除，只執行 `claude plugin uninstall` 會留下 statusLine 設定與腳本。
先解除安裝兩個 mod（plugins-hybrid 市場本身保留），再依 statusLine 的兩種形態處理：

- **形態 A** —— 刪除腳本，並移除 `settings.json` 的 `statusLine` 欄位。
- **形態 B** —— **只**從入口檔裡刪掉本工具的 marker 區塊，入口檔本身與其他工具原封不動，
  `statusLine` 欄位維持指向入口檔。唯一例外：若移除後入口檔已無任何工具，
  留著只會讓 statusLine 變空白，此時會一併刪除入口檔並清空該欄位。

`config.sh` 是你自己的設定，一律保留不刪。

## 設定檔

install.sh 會在 `~/.claude/statusline-model-call/config.sh` 放一份設定檔，
**裡面所有項目預設都是註解**，拿掉 `#` 才生效，沒動就是本工具的預設行為。

它一旦存在，重跑 install.sh 更新時**不會**被覆蓋，uninstall 也不刪。

## 排除不想看的項目

有些工具（如 Orca）會註冊 hook 掛在每一次工具呼叫上，導致 🪝 區段長期被
`PreToolUse×13 PostToolUse×12` 這類雜訊佔滿。五個類別都可以各自排除：

```bash
EXCLUDE_HOOK=( ".orca/agent-hooks" )   # 🪝 比對「指令全文 + 事件名」
EXCLUDE_TOOL=( "TodoWrite" )           # 🔧 工具名
EXCLUDE_SKILL=( "artifact-design" )    # 🎯 skill 與 slash command 名
EXCLUDE_MCP=( "claude_ai_Notion" )     # 🔌 MCP server 名
EXCLUDE_AGENT=( "general-purpose" )    # 🤖 subagent 名
```

填的是**純關鍵字不是正則** —— 目標字串含有其中任一個就整筆略過，不用跳脫，
大小寫要一致。一個類別可填多個，任一命中即排除。

hook 之所以要比對「指令全文」，是因為 transcript 的 hook 紀錄沒有「誰註冊的」
這種欄位，但每筆都帶著它實際執行的指令，第三方工具的指令裡通常含有自己的
安裝路徑 —— 比對那段就能精準排掉，且不會誤傷同名事件底下你自己的 hook。

分類別而非單一全域清單，是為了避免誤殺：填 `Bash` 想擋 hook 時，不會連
🔧 的 Bash 一起消失。

排除發生在統計之前（逐筆篩掉），不是事後扣次數，混雜時也不會算錯。
某類別全被排光時，該區段整段不顯示，後面區段的顏色自動往前遞補。

## 自訂配色

一樣寫在 `config.sh`：

```bash
C_PREFIX="204;113;120"   # #CC7178 前綴
C_SPIN="189;237;224"     # #BDEDE0 loading 動畫
C_DIM="124;135;156"      # ×次數
C_SEP="76;86;106"        # 分隔線 │

# 色盤依「實際出現的區段順序」由前往後取用，不綁定類別。
# 例如只有 🔧 和 🪝 有內容時，🔧 取第 1 色、🪝 取第 2 色。
PALETTE=(
  "237;194;196"  # #EDC2C4
  "164;190;243"  # #A4BEF3
  "199;217;183"  # #C7D9B7
  "155;194;200"  # #9BC2C8
  "190;183;164"  # #BEB7A4
)

# loading 動畫；刪掉最後的空拍即成三格連續循環
SPINNER_FRAMES=(".  " ".. " "..." "   ")

# 設為 1 會輸出涵蓋全部五個類別的假資料，方便一次檢視所有顏色
FAKE_DEMO=0
```

## 為什麼不做成 CC plugin

CC plugin 的元件只涵蓋 `commands / agents / skills / hooks / mcpServers`，
`statusLine` 屬於 `settings.json` 層級，plugin manifest 管不到。
做成 plugin 等於掛一個零元件的空殼 manifest，還得反查 `known_marketplaces.json`
才能湊出 statusLine 需要的絕對路徑（`statusLine` 吃不到 `${CLAUDE_PLUGIN_ROOT}`），
而 directory source 形態下 `claude plugin update` 又形同無效。
換來的只有 marketplace 曝光，不划算，因此改為純腳本安裝：路徑固定、無需反查、不依賴 `claude` CLI。

## License

MIT
