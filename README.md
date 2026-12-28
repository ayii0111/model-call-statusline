# model-call

**看見 Claude Code 這一輪到底做了什麼：走偏時馬上中斷，做完後知道它憑什麼這樣回答。**

繁體中文 | [English](README.en.md)

Claude Code 說「我查過了」。它是真的上網查證，還是憑記憶回答？
它改了三個檔案，有沒有跑過測試？已經等了一分鐘，它是在做事，還是卡住了？

model-call 在輸入框下方用兩三列告訴你答案，不必去翻一長串的工具輸出。

## 執行中：發現不對，馬上中斷

![執行中看到 agent 上網，按 Esc 中斷並改下指示](docs/images/interrupt.gif)

> 專案裡就有規範，agent 卻跑去上網查。狀態列一出現 `Web:` 就看得到，按 Esc 補一句「照文件回答」，不必等它繞完一圈。

## 做完後：`/calls` 看它憑什麼這樣回答

![用 /calls 查看這一輪的摘要](docs/images/calls.gif)

> 摘要不照時間排，而是直接回答：根據什麼、改了什麼、哪裡不順。

## 你可能遇過這些情況

| 你心裡的疑問 | 在哪裡看 | 然後你可以 |
|---|---|---|
| 它有上網查證嗎？用什麼方式？ | `Web:` 區塊；`/calls` 列出搜尋的關鍵字與打開的網址 | 只看了搜尋結果沒打開網頁時會提醒，請它讀原始文件再答 |
| 我不要它上網，它是不是又去查了？ | 執行中出現 `Web:` | 按 Esc，補一句「只看本地檔案」 |
| 它偷偷參考了哪些檔案？ | `/calls` 的「讀取」「專案外」「自動載入的規則檔」 | 發現參考了過時的文件，指明該看哪一份 |
| 那個檔案它真的讀完了嗎？ | 只讀一部分時標出比例，例如 `view.ts(30%)` | 請它讀完整份再下結論 |
| 它卡住了嗎？ | 當前步驟的秒數，比平常久時變黃、變紅 | 中斷，換個做法 |
| 它是不是一直在試同一件事？ | `✘ Bash docker 連續失敗 3 次：port already in use` | 直接告訴它原因，或自己排除 |
| 改完有沒有驗證？ | `/calls` 的行為鏈：`查本地 → 修改 → 驗證✔`；沒驗證會提醒 | 請它補跑測試 |
| 我裝的 skill、MCP 有自動用上嗎？ | `Skills:`、`MCPs:`；沒用到時 `/calls` 會明講 | 調整 skill 的描述，或直接指名使用 |

它只讓你看見，不攔截任何工具，也不改變 agent 的行為。不呼叫模型、不花 token，紀錄都留在你的電腦裡。

## 安裝

需要：Claude Code（以 2.1.358 測試）、`git`、`jq`。支援 macOS 與 Windows 10 x64，Linux 沒有測試過。

**macOS**

```bash
curl -fsSL https://raw.githubusercontent.com/ayii0111/model-call-statusline/main/install.sh | bash
```

**Windows**（PowerShell；需要 Git for Windows，沒有 `jq` 時會自動下載）

```powershell
(irm https://raw.githubusercontent.com/ayii0111/model-call-statusline/main/install.ps1).TrimStart([char]0xFEFF) | iex
```

重啟 Claude Code 後生效，重跑同一行就是更新。你原本的狀態列會保留，model-call 接在它下面。

<details>
<summary>移除，或 clone 後安裝</summary>

```bash
# macOS 移除
curl -fsSL https://raw.githubusercontent.com/ayii0111/model-call-statusline/main/uninstall.sh | bash
```

```powershell
# Windows 移除
(irm https://raw.githubusercontent.com/ayii0111/model-call-statusline/main/uninstall.ps1).TrimStart([char]0xFEFF) | iex
```

```bash
git clone https://github.com/ayii0111/model-call-statusline.git
cd model-call-statusline
./install.sh          # macOS；移除：./uninstall.sh
.\install.ps1         # Windows；移除：.\uninstall.ps1
```

Windows 若因執行原則擋下本地 `.ps1`，改用 `powershell -ExecutionPolicy Bypass -File .\install.ps1`。

請一律用這些腳本。只用 `claude plugin install/uninstall` 會不完全，因為狀態列設定在 plugin 之外。腳本動了哪些檔案、怎麼與其他狀態列工具共存，見[安裝細節](docs/安裝細節.md)。

</details>

## 看懂狀態列

```
⏵⏵ model-call  Files: Read×5檔[cat×4檔 grep×2處] Edit×3檔 │ Web: WebSearch │ Cmd: git(commit push) │ Skills: zsh-rule │ MCPs: notion(search)
✻ 思考  opus-5-6 high  ·  6s
● Bash  啟動資料庫容器  ·  48s
✘ Bash docker 連續失敗 3 次：port already in use
```

1. **本輪累計**：沒用到的區塊不顯示。
   - `Files:` 括號外是內建工具動到幾個檔案，方括號內是同類的 Bash 指令，同一檔只算一次。「處」是搜尋或列出的目錄數。
   - `Web:` 上網查資料用的工具，子代理用的加註「(代理)」。
   - `Cmd:` 執行的終端指令，會更動東西的動作收在括號裡。
   - `Skills:` 只列自動觸發的，你自己輸入的 `/skill` 不列。
   - `ccActs:` Claude Code 內建工具做的、會留下影響的動作，例如建立排程、切換 worktree。
   - 整輪沒用工具時顯示 `直接回覆(未額外查詢)`。
2. **前一個動作與當前步驟**：思考中、執行中或等你核准，附秒數。[多久算太久](docs/耗時標準.md)依工具類型而定。
3. **需要注意的事**：被 hook 擋下、連續失敗、超時、背景任務，有才出現。

子代理執行時另有一列 `🤖`，與主線分開計算。秒數只在執行中更新，閒置時完全不動。

## 指令

都不會呼叫模型。

| 指令 | 作用 |
|---|---|
| `/calls` | 最近一輪的逐筆紀錄與摘要 |
| `/calls sum`、`/calls log` | 只看摘要、只看逐筆紀錄 |
| `/calls 3`、`/calls all` | 最近 3 輪、全部；可與上面併用：`/calls 3 sum` |
| `/model-call` | 開啟面板，點標題展開各類明細，Esc 關閉 |
| `/model-call on\|off\|auto` | 每秒更新：一律開啟、關閉、自動（預設） |
| `/fold` | 展開或收合狀態列的歷史紀錄 |

## 看不到的事

這個工具的價值在於可信，所以限制也寫清楚：

- **腳本內部**讀了什麼、連到哪裡看不到，因此「沒偵測到上網」不等於一定沒上網。腳本改了哪些檔案，則從修改時間推斷。
- **Bash 讀了哪些檔**是從指令文字推測的，路徑含變數或萬用字元時只列指令名。
- **驗證**從指令名稱判斷（test、lint、tsc、build 等），自訂名稱的檢查腳本認不出來。
- 規則檔有沒有被**遵守**無法判斷，只能告訴你它有沒有被載入。
- 重開後 resume 只保留最後一輪；`/calls` 的摘要保留最近 10 輪。

## 設定

`~/.claude/statusline-model-call/config.sh`，更新與移除都不會動到它。可以排除不想看的工具、調整變黃變紅的秒數與配色：

```bash
EXCLUDE_TOOL=( "TodoWrite" )      # 不想看的工具；另有 EXCLUDE_SKILL、EXCLUDE_MCP、EXCLUDE_AGENT
SLOW_RUN="45 90"                  # 變黃、變紅的秒數
HISTORY_LINES=3                   # 展開時顯示幾筆紀錄
C_PREFIX="204;113;120"            # 配色
```

全部項目見 [statusline/config.sh](statusline/config.sh)。

## 回饋

遇到顯示不對，或有「我想知道 agent 有沒有……」卻看不到的，歡迎[開 issue](https://github.com/ayii0111/model-call-statusline/issues)。
設計與取捨見[需求規格](docs/需求規格.md)。

## License

[MIT](LICENSE)
