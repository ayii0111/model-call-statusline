# statusline-model-call

A Claude Code status line add-on that shows what the model is doing in the current turn.

```
⏵⏵ model-call  Files: Read×5檔[cat×4檔 grep×2處] Write×1檔 Edit×3檔[sed -i×1檔] Delete[rm×1檔] │ Web: WebSearch, curl │ Run: make, git(commit push), docker(up) │ Skills: zsh-rule │ MCPs: notion
✻ 思考  opus-5-6 high  ·  6s
● Bash  啟動資料庫容器  ·  48s
✘ Bash docker 連續失敗 3 次：port already in use
```

用途：進行中判斷要不要中斷，答完後知道這次回覆的根據。只負責顯示，不攔截任何工具。
你原本的狀態列不受影響，本工具接在它下面。

## 顯示內容

**第一列：本輪累計**，沒用到的區塊不顯示；太長時折成兩列。新的 session 顯示 `-`；剛送出、還沒有內容時，以每秒變化的 `...` 表示有在跑；整輪沒用工具時，結束後顯示 `直接回覆(未額外查詢)`。

| 區塊 | 內容 |
|---|---|
| `Files:` | 依固定次序分讀取（Read）、新增（Write）、修改（Edit）、刪除（Delete）。括號外是內建工具動到幾個檔案，方括號內是同類的 Bash 指令，同一檔只算一次；`echo>` 是導向寫檔，「處」是搜尋或列出的目錄數。路徑展不開時只列指令名 |
| `Web:` | 上網查資料用的工具，依第一次使用的順序。子代理用的加註「(代理)」 |
| `Run:` | Bash 執行的程式，會更動東西的動作收在括號裡；純查看的動作只留程式名。只跑了腳本時寫 `script` |
| `Skills:` | 自動觸發的 skill，自己輸入的 `/skill` 不列 |
| `MCPs:` | 用到的 MCP 服務（瀏覽器類歸在 `Web:`） |
| `Agents:` | 子代理的類型 |

**接著兩列：前一個動作與當前步驟**，新的在下面。分成思考中、執行中、等你核准，並顯示秒數；不到 1 秒的不顯示。回覆結束後只留最後一次工具。太久時變黃、變紅，標準見 [docs/耗時標準.md](docs/耗時標準.md)。

思考中會標出模型與思考深度。

**最後一列：需要注意的事**，被 hook 擋下、同一工具連續失敗 2 次以上、超時，或還有背景任務在跑時才出現。

**子代理**執行中會多一列 `🤖`，它動到的檔案與主線分開計算。

秒數只在一輪進行中每秒更新，答完就停止，閒置時不更新。裝有 [process-cost-trace](https://github.com/ayii0111/process-cost-trace)（macOS）時，螢幕上鎖也會暫停。

## 指令

都不會呼叫模型。

| 指令 | 作用 |
|---|---|
| `/model-call` | 開啟面板：最近一輪動了哪些檔案、查了什麼、跑了什麼、哪裡失敗。點標題展開／收合，Esc 關閉 |
| `/model-call on\|off\|auto` | 每秒更新：一律開啟、關閉、自動（預設，上鎖時暫停）。所有 session 共用 |
| `/calls [輪數\|all]` | 把最近幾輪的逐筆紀錄以表格印在對話裡，預設 1 輪 |
| `/fold [expand\|collapse\|auto]` | 展開或收合；展開時狀態列有空位就補上最近幾筆紀錄 |

`/model-call-expand` 是舊的指令，作用與 `/fold` 相同。

## 已知限制

- 腳本內部讀了什麼、連到哪裡看不到。沒有 `Web:` 的意思是沒偵測到上網。
- 狀態列不接受滑鼠點擊，收合成 `+N` 的項目要開面板看。
- 只看得到 hook「擋下」，hook 自己執行出錯但沒擋的看不到。
- 重開後 resume 或 `/rewind`，會還原當時最後一次的回覆。中途按 Esc 中斷時，上一次的紀錄也會留著：還沒動用工具就回到上一次的樣子，動用過則併在一起。回覆到一半就被關掉的那一輪、以及更早的 `/calls` 紀錄不會保留。
- 無法偵測 CLAUDE.md 的規則有沒有被遵循。

設計與進度見 [docs/需求規格.md](docs/需求規格.md)。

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

需要 `claude` CLI 與 `jq`（Windows 沒有 `jq` 時會自動下載並驗證 SHA256）。安裝後重啟 CC 套用。重跑 install.sh 即為更新。

舊的 Windows 版（`model-call-statusline-win`）還在時，安裝會回報已安裝並停下，不做任何更動。請先執行它的移除指令，再重新安裝：

```powershell
irm https://raw.githubusercontent.com/ayii0111/model-call-statusline-win/main/uninstall.ps1 | iex
```

### 安裝了什麼

1. **mod**（`mods/model-call`、`mods/stream-tap`）：在 CC 程序內聽事件，直接畫在狀態列。由市場從 GitHub 取得，裝好後與 repo 目錄無關。
2. **statusLine 腳本**：放在 `~/.claude/statusline-model-call/`。CC 不支援直接畫狀態列時的退路，由它印出 mod 寫的 `view/<session_id>.tsv`；能直接畫時不印東西。
3. **`/model-call-expand`**：指令檔與 `settings.json` 的一筆 hook。

> mod 取自 GitHub，改了 `mods/` 的程式碼後要先推送並升版，再重跑 install.sh 並重啟 CC 才會生效。
> 也可用 plugins-hybrid 市場的 `install-all.sh` 連同其他混合型專案一起安裝。

statusLine 依 `settings.json` 的現況接管，兩種都會先備份為 `settings.json.bak-statusline-model-call`：

- **A. 原本沒有 statusLine**：`command` 直接指向本工具。
- **B. 已有其他工具**：建立統一入口 `~/.claude/statusline-wrapper.sh`，各佔一列，對方的功能不受影響。

### 與 buty-statusline 一起用

兩者可同時安裝，順序不限，buty 在第一列。`refreshInterval` 歸 buty 管，它在時設為 0；本工具的秒數由 mod 自己更新，不受影響。
沒有 buty 時設為 1，`refresh-interval-set` 檔是「這個 1 由本工具設定」的標記，移除時據此還原。

### 平台差異

| 項目 | macOS | Windows |
|---|---|---|
| 安裝入口 | `install.sh` | `install.ps1` 找到 Git Bash 後執行同一支 `install.sh` |
| `jq` | 自行安裝 | 沒有時下載到 `~/.claude/statusline-model-call/bin/`，只在安裝／移除時用 |
| 寫入 `settings.json` 的路徑 | `/Users/...` | `C:/Users/...`，hook 以 `bash "..."` 呼叫 |
| mod 的家目錄 | `HOME` | 沒有 `HOME` 時用 `USERPROFILE` |
| `refreshInterval` | 一律寫入 | 使用者自己設成大於 0 的值會保留 |

## 移除

```bash
./uninstall.sh        # macOS
.\uninstall.ps1       # Windows
```

先解除安裝兩個 mod（市場本身保留），再還原 statusLine：形態 A 移除欄位；形態 B 只刪掉入口檔裡本工具的區塊，其他工具不動。
`config.sh` 是你自己的設定，一律保留。

## 設定檔

`~/.claude/statusline-model-call/config.sh`，所有項目預設都是註解，拿掉 `#` 才生效。更新與移除都不會動到它，新增的項目請對照 repo 的 [statusline/config.sh](statusline/config.sh)。

```bash
# 不想看的項目：純關鍵字，名稱含有任一個就略過
EXCLUDE_TOOL=( "TodoWrite" )
EXCLUDE_SKILL=( "artifact-design" )
EXCLUDE_MCP=( "claude_ai_Notion" )
EXCLUDE_AGENT=( "general-purpose" )

# 變黃、變紅的秒數
SLOW_RUN="45 90"

# 展開時顯示幾筆紀錄
HISTORY_LINES=3

# 配色。色盤依區塊實際出現的順序由前往後取用，不綁定類別
C_PREFIX="204;113;120"
PALETTE=( "237;194;196" "164;190;243" "199;217;183" "155;194;200" "190;183;164" )
```

舊版的 `EXCLUDE_HOOK`、`SPINNER_FRAMES`、`FAKE_DEMO` 已不使用，留著不影響。

## License

MIT
