#!/usr/bin/env bash
# model-call —— Claude Code statusLine 附加列
#
# 顯示「最近一輪 user prompt」所觸發的：
#   🔧 內建工具 / 🎯 skill + slash command / 🔌 MCP / 🤖 subagent / 🪝 hook
# agent 尚未走到 Stop 時，行尾（或無資料時的原位）顯示 loading 動畫。
#
# 有工具正在跑、結果還沒回來時，再多輸出一行「在途工具」：
#   ⏳ <歸屬 skill> ▸ <工具>  <主參數>  ·  <耗時>
# 用來判斷 agent 是不是跑歪了、要不要按 esc 中斷。
#
# stdin : Claude Code 的 statusLine JSON
# stdout: 一行 "⏵⏵ model-call  ..."（無資料時為 "⏵⏵ model-call  -"）
#         有在途工具時再加一行 "⏳ ..."

# ============================================================
# 使用者設定檔（可選）
# ~/.claude/statusline-model-call/config.sh 若存在會被載入，
# 可覆寫下方任何一個變數，重跑 install.sh 更新時不會被蓋掉。
# ============================================================
CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
USER_CONFIG="$CLAUDE_DIR/statusline-model-call/config.sh"

# ============================================================
# 配色（"R;G;B" truecolor）
# ============================================================
C_PREFIX="204;113;120"   # #CC7178 玫瑰 — 前綴 ⏵⏵ model-call
C_SPIN="189;237;224"     # #BDEDE0 薄荷 — loading 動畫 / ⏳
C_DIM="124;135;156"      # 暗灰       — ×次數、歸屬、耗時
C_SEP="76;86;106"        # 更暗       — 分隔線 │ ▸ ·
C_TOOL="155;166;190"     # 中灰藍     — 在途工具名（類別層）
C_MAIN="220;223;228"     # 近白       — 在途主參數（最亮的一層）
C_OK="140;173;145"       # 霧綠       — 上一個工具成功 ✔
C_ERR="203;115;115"      # 磚紅       — 上一個工具失敗 ✘

# ============================================================
# 第二行（當前狀態）與第三行（上一個工具）
#
#   ⏵⏵ model-call  🔧 Bash×3 Read×2 │ 🎯 zsh-rule   ← 第一行：本輪累計
#   ⏳ zsh-rule ▸ Bash  檢查專案 git 狀態  ·  12s     ← 第二行：當前
#   ✔ Read  model-call.sh  ·  1s                     ← 第三行：上一個
#      ^^^^^^^^  ^^^^  ^^^^^^^^^^^^^^^^     ^^^
#      歸屬(暗)  工具   主參數(亮)          耗時(暗)
#
# 三層亮度是刻意的：掃一眼先看到最亮的「在動什麼」，
# 需要細看時才往左右取「誰觸發的」與「跑多久了」。
#
# 第二行沒有工具在跑、但這一輪還沒結束時，會顯示「思考中 · 耗時」。
# 這不是湊數 —— 實測工具執行的中位數只有 2 秒，而工具與工具之間的
# 模型思考中位數是 4 秒、超過五秒的佔 36%。使用者感受到的等待
# 大部分是後者，只顯示工具的話這一行會一閃就消失、填不滿空窗。
#
# 第三行是「上一個已完成的工具」，帶最終耗時與成敗（is_error）。
# 它在 agent 收工後仍會留著，等於一格捲動式的紀錄。
#
# 歸屬取自 tool_use 那行的 attributionSkill（沒有 skill 觸發時整段省略）。
# 主參數的來源依工具而異，見 jq 裡的 mainparam。
# ============================================================
SHOW_INFLIGHT=1      # 0 = 不輸出「當前狀態」那行
SHOW_LAST=1          # 0 = 不輸出歷史那幾行
# 主參數的截斷：預設依終端寬度自動塞滿該行（CJK/emoji 以兩欄計），
# 放不下才在尾端加 …。Claude Code 呼叫 statusLine 時會帶 COLUMNS。
# INFLIGHT_MAXLEN > 0 時另外再設上限（單位：顯示欄數），0 = 不設上限。
INFLIGHT_MAXLEN=0
# 行尾保留的欄數，避免貼齊右緣時被 Claude Code 的內距擠掉。
LINE_MARGIN=4
# 取不到終端寬度時的退路（欄數）。
FALLBACK_COLS=100

# ============================================================
# 展開 / 收合
#
# 展開 = 顯示最近 HISTORY_LINES 筆已完成的工具（新的在上）
# 收合 = 只顯示最近 1 筆
#
# 預設跟著 agent 的忙閒走：這一輪還在跑就展開（你正在等，需要看脈絡），
# 收工就收合（已經沒事了，不該一直佔著版面）。
#
# FOLD_FILE 可以覆寫上面的預設，內容分兩種：
#
#   temp:expanded / temp:collapsed  暫時 —— 只在「當下這一輪」有效
#   expanded      / collapsed       持續 —— 一直有效，直到改回 auto
#
# 暫時的判斷方式是比對檔案 mtime 與本輪 user prompt 的時間，舊的自動失效。
# 所以按一次暫時展開、接著再下一則指示時，會自己回到「在跑=展開、
# 收工=收合」，不會發生「上次展開忘了收、之後每輪都很高」的狀況。
#
# 兩者分開是因為它們是不同的需求：暫時是「我現在想多看兩眼」，
# 持續是「我就是要它一直這樣」。混在一起的話，想長期固定的人會發現
# 設定莫名其妙被還原。
# ============================================================
HISTORY_LINES=5      # 展開時顯示幾筆歷史
FOLD_FILE="$CLAUDE_DIR/statusline-model-call/fold"

# ============================================================
# 即時串流（stream-tap mod）
#
# transcript 以「區塊」為單位落地，Write 這類參數很大的工具要等整份內容
# 串流完才寫進去，生成那段時間只看得到「思考中」。stream-tap mod 在 CC
# 程序內旁聽 turn.step，把當下在生成什麼寫到 LIVE_DIR/<session_id>.json。
#
# 有這個檔就用它判斷第二行（等待回應 / 思考中 / 回覆中 / 工具參數生成中），
# 並把思考列入歷史；沒有就退回純 transcript 的判斷，行為與以往相同。
# ============================================================
LIVE_DIR="$CLAUDE_DIR/statusline-model-call/live"
THINK_MIN_SEC=1      # 短於這個秒數的思考不列入歷史

# 色盤：不綁定特定類別，而是「依實際出現的區段順序」由前往後取用。
# 例如只有 🔧 和 🪝 有內容時，🔧 取第 1 色、🪝 取第 2 色。
PALETTE=(
  "237;194;196"  # #EDC2C4 淡粉
  "164;190;243"  # #A4BEF3 霧藍
  "199;217;183"  # #C7D9B7 淡綠
  "155;194;200"  # #9BC2C8 霧青
  "190;183;164"  # #BEB7A4 灰卡其
)

# loading frame 序列，取自 revolver (molovo/revolver) 的 "simpleDots"：
#   'simpleDots' '0.4 ".  " ".. " "..." "   "'
# revolver 本身是背景常駐進程、自行往終端寫入，無法用於 statusline
# （statusline 每次被呼叫只輸出一行靜態文字），故此處沿用它的 frame，
# 由 statusLine 的 refreshInterval 驅動換格。
# 不想要第 4 格空拍的話，把最後一個 "   " 刪掉即成三格連續循環。
SPINNER_FRAMES=(".  " ".. " "..." "   ")

# FAKE_DEMO=1 會忽略真實 transcript，輸出一行涵蓋全部五個類別的假資料，
# 用來檢視配色；調完改回 0。
FAKE_DEMO=0

# ============================================================
# 排除規則（關鍵字陣列；空陣列 = 不排除）
#
# 每個類別各自一份清單，填入的是「純關鍵字」不是正則 —— 只要目標字串
# 含有其中任一個關鍵字就整筆略過。不需要跳脫，寫什麼就比對什麼。
#
# 分類別而非單一全域清單，是為了避免誤殺：填 "Bash" 想擋 hook 時，
# 不會連 🔧 的 Bash 一起消失。
#
# 排除發生在統計之前（逐筆篩掉），不是事後扣次數，混雜時也不會算錯。
# 某類別全被排光時，該區段整段不顯示，後面區段的顏色自動往前遞補。
#
# 實際填法見 config.sh。
# ============================================================
EXCLUDE_HOOK=()    # 🪝 比對 hook 的「指令全文 + 事件名」
EXCLUDE_TOOL=()    # 🔧 比對工具名，如 "TodoWrite"
EXCLUDE_SKILL=()   # 🎯 比對 skill 名與 slash command 名
EXCLUDE_MCP=()     # 🔌 比對 MCP server 名，如 "claude_ai_Notion"
EXCLUDE_AGENT=()   # 🤖 比對 subagent 名，如 "Explore"

# shellcheck source=/dev/null
[ -f "$USER_CONFIG" ] && . "$USER_CONFIG"

# ============================================================

fallback() {
  printf '\033[38;2;%sm⏵⏵ model-call\033[0m  \033[38;2;%sm-\033[0m\n' "$C_PREFIX" "$C_DIM"
}

command -v jq >/dev/null 2>&1 || { fallback; exit 0; }

FAKE_TRANSCRIPT='{"type":"user","message":{"role":"user","content":"demo"}}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Bash"},{"type":"tool_use","name":"Bash"},{"type":"tool_use","name":"Bash"},{"type":"tool_use","name":"Read"},{"type":"tool_use","name":"Read"},{"type":"tool_use","name":"Edit"},{"type":"tool_use","name":"WebSearch"},{"type":"tool_use","name":"Skill","input":{"skill":"zsh-rule"}},{"type":"tool_use","name":"Skill","input":{"skill":"code-review"}},{"type":"tool_use","name":"mcp__claude_ai_Notion__notion-search"},{"type":"tool_use","name":"mcp__claude_ai_Notion__notion-fetch"},{"type":"tool_use","name":"Agent","input":{"subagent_type":"Explore"}},{"type":"tool_use","name":"Agent","input":{"subagent_type":"Plan"}}]}}
{"type":"attachment","attachment":{"type":"hook_success","hookName":"PreToolUse:Bash"}}
{"type":"attachment","attachment":{"type":"hook_success","hookName":"PreToolUse:Read"}}
{"type":"attachment","attachment":{"type":"hook_success","hookName":"PreToolUse:Edit"}}
{"type":"attachment","attachment":{"type":"hook_success","hookName":"PostToolUse:Bash"}}
{"type":"attachment","attachment":{"type":"hook_success","hookName":"Stop"}}'

input=$(cat)
TRANSCRIPT=$(printf '%s' "$input" | jq -r '.transcript_path // empty' 2>/dev/null)
SESSION_ID=$(printf '%s' "$input" | jq -r '.session_id // empty' 2>/dev/null)

# stream-tap 的即時狀態；不存在或壞掉一律當成 null。
LIVE_JSON=null
if [ -n "$SESSION_ID" ] && [ -f "$LIVE_DIR/$SESSION_ID.json" ]; then
  LIVE_JSON=$(jq -c . "$LIVE_DIR/$SESSION_ID.json" 2>/dev/null) || LIVE_JSON=null
  [ -n "$LIVE_JSON" ] || LIVE_JSON=null
fi

if [ "$FAKE_DEMO" != "1" ] && { [ -z "$TRANSCRIPT" ] || [ ! -f "$TRANSCRIPT" ]; }; then
  fallback
  exit 0
fi

if [ "$FAKE_DEMO" = "1" ]; then
  # 補兩筆呼叫，好讓第二、三行也一起顯示出來校色：
  #   一筆已完成（有 tool_result）→ 第三行
  #   一筆還在跑（沒有 tool_result）→ 第二行
  # 時間戳往前推，耗時才不會都是 0s。
  T_DONE_A=$(jq -rn '(now - 30) | todate')   # 已完成的開始
  T_DONE_B=$(jq -rn '(now - 27) | todate')   # 已完成的結束
  T_RUN=$(jq -rn '(now - 12) | todate')      # 還在跑的開始
  JQ_STDIN="$FAKE_TRANSCRIPT
{\"type\":\"assistant\",\"timestamp\":\"$T_DONE_A\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"tool_use\",\"id\":\"toolu_demo_done\",\"name\":\"Read\",\"input\":{\"file_path\":\"/x/y/model-call.sh\"}}]}}
{\"type\":\"user\",\"timestamp\":\"$T_DONE_B\",\"toolUseResult\":{},\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"toolu_demo_done\",\"is_error\":false}]}}
{\"type\":\"assistant\",\"attributionSkill\":\"custom-skills:zsh-rule\",\"timestamp\":\"$T_RUN\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"tool_use\",\"id\":\"toolu_demo\",\"name\":\"Bash\",\"input\":{\"description\":\"檢查專案 git 狀態\"}}]}}"
  JQ_INPUT=()
else
  JQ_INPUT=("$TRANSCRIPT"); JQ_STDIN=""
fi

PALETTE_JSON=$(printf '%s\n' "${PALETTE[@]}" | jq -Rs 'split("\n") | map(select(length > 0))')

# bash 陣列 → JSON 陣列（空陣列會得到 []）
to_json_array() { printf '%s\n' "$@" | jq -Rs 'split("\n") | map(select(length > 0))'; }
EX_HOOK_JSON=$(to_json_array "${EXCLUDE_HOOK[@]}")
EX_TOOL_JSON=$(to_json_array "${EXCLUDE_TOOL[@]}")
EX_SKILL_JSON=$(to_json_array "${EXCLUDE_SKILL[@]}")
EX_MCP_JSON=$(to_json_array "${EXCLUDE_MCP[@]}")
EX_AGENT_JSON=$(to_json_array "${EXCLUDE_AGENT[@]}")
SPINNER_FRAME="${SPINNER_FRAMES[$(( $(date +%s) % ${#SPINNER_FRAMES[@]} ))]}"

# 終端寬度：Claude Code 會帶 COLUMNS；沒有就試 tput，再不行用退路值。
# 扣掉行尾保留欄數後，就是每一行可用的顯示寬度。
TERM_COLS="${COLUMNS:-}"
case "$TERM_COLS" in ''|*[!0-9]*) TERM_COLS=$(tput cols 2>/dev/null) ;; esac
case "$TERM_COLS" in ''|*[!0-9]*|0) TERM_COLS=$FALLBACK_COLS ;; esac
TERM_COLS=$(( TERM_COLS - LINE_MARGIN ))

# 手動覆寫的狀態與其 mtime（epoch 秒）。檔案不存在就是空字串 + 0，
# jq 那邊會因為 mtime 追不上本輪 prompt 的時間而忽略它。
FOLD_STATE=""; FOLD_MTIME=0
if [ -f "$FOLD_FILE" ]; then
  FOLD_STATE=$(head -n1 "$FOLD_FILE" 2>/dev/null | tr -d '[:space:]')
  # BSD(stat -f) 與 GNU(stat -c) 的旗標不同，兩個都試。
  FOLD_MTIME=$(stat -f %m "$FOLD_FILE" 2>/dev/null || stat -c %Y "$FOLD_FILE" 2>/dev/null || echo 0)
fi

render() {
jq -rs \
  --arg     c_prefix "$C_PREFIX" \
  --arg     c_dim    "$C_DIM" \
  --arg     c_sep    "$C_SEP" \
  --arg     c_spin   "$C_SPIN" \
  --arg     c_tool   "$C_TOOL" \
  --arg     c_main   "$C_MAIN" \
  --arg     c_ok     "$C_OK" \
  --arg     c_err    "$C_ERR" \
  --arg     spinner  "$SPINNER_FRAME" \
  --argjson show_inflight "$SHOW_INFLIGHT" \
  --argjson show_last     "$SHOW_LAST" \
  --argjson maxlen  "$INFLIGHT_MAXLEN" \
  --argjson cols    "$TERM_COLS" \
  --argjson hist_n  "$HISTORY_LINES" \
  --arg     fold_state  "$FOLD_STATE" \
  --argjson fold_mtime  "$FOLD_MTIME" \
  --argjson live        "$LIVE_JSON" \
  --argjson think_min   "$THINK_MIN_SEC" \
  --argjson palette   "$PALETTE_JSON" \
  --argjson ex_hook   "$EX_HOOK_JSON" \
  --argjson ex_tool   "$EX_TOOL_JSON" \
  --argjson ex_skill  "$EX_SKILL_JSON" \
  --argjson ex_mcp    "$EX_MCP_JSON" \
  --argjson ex_agent  "$EX_AGENT_JSON" \
  '
  # ---- 排除判定：輸入字串含有清單中任一關鍵字即為 true ----
  # 關鍵字必須先綁成 $k：直接寫 contains(.) 的話，. 會被前面的 $s| 重新綁定
  # 成待比對字串本身，變成「自己包含自己」而永遠成立。
  def excluded($list): . as $s | any($list[]; . as $k | $s | contains($k));

  # ---- 只看主線（排除 subagent 內部的 sidechain 訊息）----
  map(select(.isSidechain != true))

  # ---- 找出最後一筆「真正的 user prompt」的索引 ----
  # 條件: type=user、非 meta、content 不是 tool_result 回填、也不是 CC 的介面產物
  #
  # 介面產物指的是 ! 開頭的 bash 指令與它的輸出（<bash-input> / <bash-stdout>）
  # 以及 slash command 的本機輸出（<local-command-stdout>）。它們在 transcript 裡
  # 跟真正的提問長得一模一樣：type=user、isMeta 為空、content 是純字串。
  # 不排掉的話，只要按一次展開熱鍵（它就是送一行 ! 指令），$start 就會跳到那行，
  # 把你正想回頭看的那一輪工具紀錄整個切掉 —— 展開後反而是空的。
  # 註：<command-name>（slash command 本身）不在此列，那是真的提問。
  | def ui_artifact: (type == "string") and
      (startswith("<bash-input>") or startswith("<bash-stdout>")
       or startswith("<bash-stderr>") or startswith("<local-command-stdout>"));

    (to_entries
     | map(select(
         .value.type == "user"
         and (.value.isMeta != true)
         and ((.value.message.content // "") | ui_artifact | not)
         and (
           (.value.message.content | type) == "string"
           or ((.value.message.content // []) | type) == "array"
              and ((.value.message.content // []) | map(select(.type == "tool_result")) | length) == 0
         )
       ))
     | last | .key // 0) as $start

  # 本輪 prompt 的時間。手動覆寫的 fold 檔若比它舊，代表那是上一輪按的，
  # 已經過期，直接忽略 —— 覆寫因此自動只在當下這一輪有效。
  | (.[$start].timestamp // "") as $promptts

  # ---- 判斷這一輪是否仍在進行（尚未走到 Stop）----
  # 最後一筆對話訊息若是 user（剛送出 prompt，或工具結果剛回填），
  # 或是帶 tool_use 的 assistant（工具正在跑），都代表 agent 還沒收工。
  # 同樣要濾掉 CC 的介面產物：! 指令與其輸出是 type=user，
  # 不濾的話，收工後按一次展開熱鍵就會被誤判成「又開始跑了」而顯示思考中。
  | ((map(select((.type == "user" and ((.message.content // "") | ui_artifact | not))
                 or .type == "assistant")) | last) as $tail
     | ($tail.type == "user")
       or ($tail.type == "assistant"
           and (($tail.message.content // []) | any(.type == "tool_use")))
    ) as $running

  # ---- 取該 prompt 之後的所有事件 ----
  | .[$start:]

  # ---- 找出「在途」的那一次工具呼叫 ----
  # CC 把每個 tool_use 寫成獨立一行（實測 344/344 都是單一 block），
  # tool_use 在工具「開始執行前」就落地，結果回來時才補一筆帶
  # tool_result 的 user 行。因此「有 tool_use、但沒有對應 tool_result」
  # 就等於這個呼叫還在跑。
  #
  # 平行呼叫時取最早開始的那一個 —— 你在等的是最慢的那個，
  # 而最早開始的通常就是它。
  | . as $ev
  | ([ $ev[]
       | select(.type=="assistant")
       | . as $line
       | (.message.content // [])[]
       | select(.type=="tool_use")
       | { id:   .id,
           name: .name,
           input: (.input // {}),
           ts:   ($line.timestamp // ""),
           attr: ($line.attributionSkill // "") } ]) as $calls
  # 結果表：id → { 完成時間, 是否失敗 }。
  # 除了判斷「跑完了沒」，第三行還要用它算最終耗時與標示成敗。
  | (reduce ( $ev[]
              | select(.type=="user")
              | . as $line
              | (.message.content // [])
              | if type=="array" then .[] else empty end
              | select(.type=="tool_result")
              | { id: .tool_use_id,
                  err: (.is_error == true),
                  t:   ($line.timestamp // "") }
            ) as $r ({}; .[$r.id] = $r)) as $results

  # 在途 = 有 tool_use、結果表裡查不到。取最早開始的那一個：
  # 平行呼叫時你在等的是最慢的，而它通常就是最早開始的。
  | ($calls | map(select(.id != null and $results[.id] == null)) | first) as $cur

  # 歷史 = 結果表裡查得到的那些，新的排前面。agent 收工後仍留著。
  | ($calls | map(select(.id != null and $results[.id] != null)) | reverse) as $hist

  # 這一輪最後一筆事件的時間，用來算「思考中」已經多久。
  | ([ $ev[] | .timestamp // empty ] | last // "") as $lastts

  # ---- 分類蒐集 ----
  | {
      builtin: [ .[] | select(.type=="assistant")
                 | (.message.content // [])[]
                 | select(.type=="tool_use")
                 | select(.name | startswith("mcp__") | not)
                 | select(.name != "Skill" and .name != "Agent" and .name != "Task")
                 | .name
                 | select(excluded($ex_tool) | not) ],

      mcp: [ .[] | select(.type=="assistant")
             | (.message.content // [])[]
             | select(.type=="tool_use")
             | select(.name | startswith("mcp__"))
             | (.name | split("__") | .[1])
             | select(excluded($ex_mcp) | not) ],

      skill: [ .[] | select(.type=="assistant")
               | (.message.content // [])[]
               | select(.type=="tool_use" and .name=="Skill")
               | (.input.skill // "?")
               | select(excluded($ex_skill) | not) ],

      cmd: [ .[] | select(.type=="user")
             | (if (.message.content|type)=="string"
                then .message.content
                else ((.message.content // []) | map(select(.type=="text") | .text) | join(" "))
                end)
             | capture("<command-name>/?(?<n>[^<]+)</command-name>"; "g")
             | .n
             | select(excluded($ex_skill) | not) ],

      agent: [ .[] | select(.type=="assistant")
               | (.message.content // [])[]
               | select(.type=="tool_use" and (.name=="Agent" or .name=="Task"))
               | (.input.subagent_type // "general-purpose")
               | select(excluded($ex_agent) | not) ],

      # hook 沒有「誰註冊的」欄位，但每筆都帶 command（該 hook 執行的指令全文），
      # 第三方工具的指令通常含自己的路徑，比對它即可精準排除。
      # 關鍵字同時比對指令全文與事件名，兩者任一含有即排除；欄位缺漏一律 // "" 保底。
      # hook_ 開頭的 attachment 有兩種語意不同的東西：
      #   hook_success        —— 執行紀錄（真的跑了一次）
      #   hook_system_message —— 該次執行要求顯示的訊息，供歷史重播用
      # 兩者成對出現，只認執行紀錄，否則凡是會吐 systemMessage 的 hook
      # 次數都會被灌成兩倍（例如 ccc-divider 的分隔線）。
      # 用排除法而非白名單，是為了讓未來新增的失敗／阻擋類事件仍算得到。
      hook: [ .[] | select(.type=="attachment")
              | select((.attachment.type // "") as $t
                       | ($t | startswith("hook_")) and $t != "hook_system_message")
              | select((((.attachment.command // "") + " " + (.attachment.hookName // ""))
                        | excluded($ex_hook)) | not)
              | (.attachment.hookName // "?" | split(":")[0]) ]
    }

  # ---- 上色 ----
  # $c = 名稱色；次數與分隔線用暗灰，避免搶眼
  | def paint($c): "[38;2;\($c)m" + . + "[0m";
    def dim: paint($c_dim);

  # ---- 在途工具列用的小工具 ----
  # 類別層標籤：MCP 顯示 server 段，其餘就是工具名本身。
    def toollabel: if startswith("mcp__") then (split("__")[1] // .) else . end;

  # 主參數：依序取第一個有值的來源。
  #   1. input.description —— 只有 Bash / Agent 有，但這兩個 100% 帶著它，
  #      且已經是為人類寫的一句話，品質最好，所以排最前面。
  #   2. 各工具自己的識別欄位。
  #   3. 都沒有就空字串，只顯示工具名。
  # MCP 這裡刻意主次對調：類別層顯示 server，主參數顯示 tool 段 ——
  # 卡住時你要知道的是 notion-search 還是 notion-fetch，不是 server 是誰。
    def mainparam: . as $c | ($c.input // {}) as $i | ($c.name) as $n
      | ($c.param          # stream-tap 從生成到一半的參數裡撈出來的
         // $i.description
         // (if   ($n | startswith("mcp__"))      then ($n | split("__")[2] // "")
             elif ($n=="Read" or $n=="Edit" or $n=="Write" or $n=="NotebookEdit")
                                                  then (($i.file_path // $i.notebook_path // "") | split("/") | last // "")
             elif ($n=="Grep" or $n=="Glob")      then ($i.pattern // "")
             elif ($n=="WebSearch" or $n=="ToolSearch") then ($i.query // "")
             elif  $n=="WebFetch"                 then ((($i.url // "") | capture("^https?://(?<h>[^/]+)") | .h) // "")
             elif  $n=="Skill"                    then ($i.skill // "")
             elif ($n=="Task" or $n=="Agent")     then ($i.subagent_type // "")
             else "" end)
         // "");

  # ---- 顯示寬度：CJK、全形、emoji 佔兩欄，其餘一欄 ----
    def cw: if (. >= 4352 and . <= 4447)        # 1100–115F 諺文字母
               or (. >= 8986 and . <= 8987)     # 231A–231B ⌚⌛
               or (. >= 9193 and . <= 9203)     # 23E9–23F3 ⏩…⏳
               or (. >= 11904 and . <= 42191)   # 2E80–A4CF CJK 部首、假名、漢字
               or (. >= 44032 and . <= 55203)   # AC00–D7A3 諺文音節
               or (. >= 63744 and . <= 64255)   # F900–FAFF 相容漢字
               or (. >= 65072 and . <= 65103)   # FE30–FE4F 直排標點
               or (. >= 65280 and . <= 65376)   # FF00–FF60 全形
               or (. >= 65504 and . <= 65510)   # FFE0–FFE6 全形符號
               or (. >= 127744 and . <= 129791) # 1F300–1FAFF emoji
               or (. >= 131072 and . <= 262141) # 20000–3FFFD 擴充漢字
            then 2 else 1 end;
    def dwidth: [explode[] | cw] | add // 0;

  # 依顯示寬度截斷；放不下時保留一欄給 …。
    def truncw($w):
      if dwidth <= $w then .
      elif $w < 1 then ""
      else reduce explode[] as $c ({s: [], w: 0, done: false};
             if .done then .
             elif .w + ($c | cw) > $w - 1 then .done = true
             else .s += [$c] | .w += ($c | cw) end)
           | (.s | implode) + "…" end;

  # 耗時：timestamp 是 ISO 毫秒精度，fromdateiso8601 不吃小數，先削掉。
    def epoch: sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601;
    def fmt: floor as $s
      | if   $s < 0  then "0s"
        elif $s < 60 then "\($s)s"
        else "\(($s / 60) | floor)m\($s % 60)s" end;

  # 從某個 timestamp 到現在。缺值（例如 FAKE_DEMO 的假資料）回空字串，整段省略。
    def elapsed: if (. == null or . == "") then "" else (now - epoch) | fmt end;

  # 兩個 timestamp 之間，用於第三行的最終耗時。
    def between($a; $b):
      if ($a == null or $a == "" or $b == null or $b == "") then ""
      else (($b | epoch) - ($a | epoch)) | fmt end;

  # ---- stream-tap 的紀錄 ----
  # 只取本輪 prompt 之後的。時間單位是毫秒。
    ((if $promptts == "" then 0 else ($promptts | epoch) end) * 1000) as $promptms
    | (($live.recent // []) | map(select(.start >= $promptms))) as $recs
  # 思考：短於 $think_min 秒的不算，否則每一步都會冒出一筆 0s。
    | ($recs | map(select(.kind == "thinking" and (.end - .start) >= $think_min * 1000))) as $thinks
  # 工具參數的生成時間，以 tool_use_id 對回 transcript 的那一筆。
    | ($recs | map(select(.kind == "tool" and .id != null) | {key: .id, value: .}) | from_entries) as $gens

  # ---- 聚合成 "名稱×次數"（次數為 1 時省略）----
    | def tally($c): group_by(.)
      | map((.[0] | paint($c)) + (if length > 1 then ("×\(length)" | dim) else "" end))
      | join(" ");

  # ---- 區段順序固定，但顏色不綁類別 ----
  # 先濾掉空區段，剩下的再依序由 $palette 由前往後取色。
    [
      { emoji: "🔧", items: .builtin        },
      { emoji: "🎯", items: (.skill + .cmd) },
      { emoji: "🔌", items: .mcp            },
      { emoji: "🤖", items: .agent          },
      { emoji: "🪝", items: .hook           },
      { emoji: "💭", items: ($thinks | map("思考")) }
    ]
    | map(select(.items | length > 0))
    | to_entries
    | map(. as $seg
          | $seg.value.emoji + " "
            + ($seg.value.items | tally($palette[$seg.key % ($palette | length)])))
    | join(" " + ("│" | paint($c_sep)) + " ")

  # ---- 收尾：進行中就掛上 loading 動畫 ----
  # 有工具紀錄時動畫接在後面，還沒有紀錄時動畫取代原本的 "-"。
    | (if $running then ($spinner | paint($c_spin)) else "" end) as $spin
    | (if length > 0
       then . + (if $running then " " + $spin else "" end)
       else (if $running then $spin else ("-" | dim) end)
       end)
    | ("⏵⏵ model-call" | paint($c_prefix)) + "  " + .

  # ---- 第二、三行 ----
  # 沒有內容的行整行不輸出，所以 statusLine 會在一到三列之間伸縮。
    | . as $line1

  # 兩行共用的排版：<記號> <歸屬 ▸> <工具>  <主參數>  ·  <耗時>
  # 記號與記號的顏色由呼叫端決定（⏳ / ✔ / ✘），其餘三層亮度固定。
  # attributionSkill 帶 plugin 前綴時只取冒號後那段 —— 第一行的 🎯 已經有全名了。
  # 主參數的可用寬度 = 終端寬度 − 其餘各段的寬度（再受 $maxlen 上限約束）。
    | def row($mark; $markc; $call; $dur):
        (($call.attr // "") | if length > 0 then split(":") | last else "" end) as $attr
        | ($call.name | toollabel) as $tool
        | (if ($dur | length) > 0 then "  ·  " + $dur else "" end) as $tail
        | ($mark + " " + (if ($attr | length) > 0 then $attr + " ▸ " else "" end)
           + $tool + "  " + $tail) as $rest
        | ($cols - ($rest | dwidth)) as $room
        | (if $maxlen > 0 and $maxlen < $room then $maxlen else $room end) as $budget
        | ($mark | paint($markc)) + " "
        + (if ($attr | length) > 0 then ($attr | dim) + (" ▸ " | paint($c_sep)) else "" end)
        + ($tool | paint($c_tool))
        + (($call | mainparam | truncw($budget)) as $m
           | if ($m | length) > 0 then "  " + ($m | paint($c_main)) else "" end)
        + (if ($dur | length) > 0 then ("  ·  " | paint($c_sep)) + ($dur | dim) else "" end);

  # 第二行：有工具在跑就顯示它；沒有但這一輪還沒結束，就顯示「思考中」。
  # 後者不是裝飾 —— 工具執行中位數 2 秒、思考中位數 4 秒，
  # 少了這個分支，這一行在你真正在等的那段時間反而是空的。
  #
  # 有 stream-tap 的即時狀態時優先用它：transcript 在生成途中是空白的，
  # 它卻知道此刻是在等回應、思考、回覆，還是在生成哪個工具的參數。
  # 條件是這一輪還在跑、它不是 done、而且是本輪之內的狀態。
    ($live.live // null) as $lv
    | ($lv != null and $running and $lv.phase != "done" and $lv.since >= $promptms) as $use_live
    | def since_ms: ((now * 1000 - .) / 1000) | fmt;
      def kchars: if . >= 1000 then "\((. / 100 | floor) / 10)k" else tostring end;
      def phase_row($label): ("⏳" | paint($c_spin)) + " " + ($label | dim)
        + ("  ·  " | paint($c_sep)) + ($lv.since | since_ms | dim);
    (if   $show_inflight != 1 then ""
       elif $use_live and $lv.phase == "tool" then
         row("⏳"; $c_spin; {name: $lv.name, param: ($lv.param // ""), attr: ""};
             "生成中 \($lv.chars | kchars) 字  ·  \($lv.since | since_ms)")
       elif $use_live and $lv.phase == "thinking" then phase_row("思考中")
       elif $use_live and $lv.phase == "text"     then phase_row("回覆中")
       elif $use_live and $lv.phase == "request"  then phase_row("等待回應")
       elif $cur != null        then row("⏳"; $c_spin; $cur; ($cur.ts | elapsed))
       elif $running            then ("⏳" | paint($c_spin)) + " " + ("思考中" | dim)
              + (($lastts | elapsed) as $t
                 | if ($t | length) > 0 then ("  ·  " | paint($c_sep)) + ($t | dim) else "" end)
       else "" end) as $line2

  # 展開或收合。預設跟著忙閒走（在跑=展開、收工=收合）。
  #
  # fold 檔分兩種：
  #   temp: 開頭 → 暫時，只有在檔案比本輪 prompt 新的時候才算數，
  #                下一則指示一送出就自動失效，回到預設。
  #   沒前綴    → 持續，一直算數，直到改回 auto（把檔案刪掉）。
    | (($fold_state | startswith("temp:")) as $is_temp
       | ($fold_state | ltrimstr("temp:")) as $want
       | ($fold_mtime > 0
          and (($is_temp | not)
               or ($promptts != "" and $fold_mtime > ($promptts | epoch)))) as $active
       | if   $active and $want == "expanded"  then true
         elif $active and $want == "collapsed" then false
         else $running end) as $expanded

  # 歷史區：展開時 $hist_n 筆，收合時 1 筆。新的在上。
  # 工具與思考依開始時間混排。工具的參數若生成超過一秒，耗時後面補上生成時間
  # —— 例如 Write 執行只要 0s，但你實際等了 30 秒在等它把檔案內容寫出來。
    | (if $show_last != 1 then []
       else ( [ ($hist[] | {t: ((.ts // "") | if . == "" then 0 else epoch end), tool: .}),
                ($thinks[] | {t: (.start / 1000), think: .}) ]
              | sort_by(-.t)
              | .[0 : (if $expanded then $hist_n else 1 end)]
              | map(if .think != null then
                      .think as $k
                      | ("💭" | paint($c_spin)) + " " + ("思考" | paint($c_tool))
                        + ("  ·  " | paint($c_sep))
                        + ((($k.end - $k.start) / 1000) | fmt | dim)
                    else
                      .tool as $h | ($results[$h.id]) as $r | ($gens[$h.id]) as $g
                      | row((if $r.err then "✘" else "✔" end);
                            (if $r.err then $c_err else $c_ok end);
                            $h;
                            between($h.ts; $r.t)
                            + (if $g != null and ($g.end - $g.start) >= 1000
                               then "（生成 \((($g.end - $g.start) / 1000) | fmt)）" else "" end))
                    end) )
       end) as $histrows

    | ([$line1, $line2] + $histrows) | map(select(length > 0)) | join("\n")
' "${JQ_INPUT[@]}"
}

if [ -n "$JQ_STDIN" ]; then
  render <<< "$JQ_STDIN" 2>/dev/null || fallback
else
  render < /dev/null 2>/dev/null || fallback
fi
