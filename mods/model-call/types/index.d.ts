// model-call 的狀態契約：繪製時讀的值，都在這裡宣告。

// 一次已完成的工具呼叫，或一段思考。
export type HistItem =
  | {
      kind: 'tool'
      id?: string
      name: string
      param: string
      attr: string
      isError: boolean
      ms: number      // 純執行耗時（tool.run 開始到結束，不含等核准）
      genMs: number   // 參數生成耗時（串流中 tool 區塊開始到結束）
      at: number      // 開始時間，用來與思考混排
      slow?: SlowKind // 超時門檻的類型；沒有 = 不判斷
      add?: number    // Edit / Write 新增的行數
      del?: number    // Edit / Write 刪除的行數
      detail?: string // 展開面板用：完整指令、網址、MCP 參數；只留最近一輪
      why?: string    // 失敗原因
      web?: string[]  // 用什麼上網
      phase?: Phase   // 屬於哪一種行為，行為鏈用
      isEdit?: boolean // 不是「修改」階段，但順便改了檔案（例如改完接著跑測試）
      waitMs?: number // 等你核准多久
    }
  | { kind: 'think'; ms: number; at: number }
  // 一段文字回覆；/calls 只畫接在思考後面的（帶著那段思考的秒數）。
  | { kind: 'reply'; ms: number; chars: number; at: number }
  // 新的一輪從這裡開始；紀錄跨輪保留，靠它分出輪與輪。
  | { kind: 'divider'; at: number }

// 一次呼叫在做哪一種事
export type Phase = '查本地' | '上網' | '修改' | '執行' | '驗證' | '提交' | 'MCP' | 'Skill' | '委派' | '問你'

// 超時門檻的類型，見 docs/耗時標準.md
export type SlowKind = 'search' | 'run' | 'web' | 'browser' | 'edit' | 'agent' | 'think'

// 正在執行的工具。
export type Running = {
  id: string
  name: string
  param: string
  attr: string
  start: number
  genMs: number
  slow?: SlowKind
  waitingSince?: number   // 權限對話框跳出的時間；有值 = 正在等使用者核准
  execAt?: number         // 真正開始執行的時間（核准之後）
  waitMs?: number         // 等核准花了多久
}

// 本輪的子代理，與主線分開統計。它自己的 tool.call 帶著 agentId，用來看它在裡面做什麼。
export type AgentLive = {
  id: string              // agentId
  parentId: string        // 派出它的那次 Agent 呼叫的 tool_use_id
  type: string            // subagent_type
  desc: string            // Agent 呼叫的 description
  model?: string          // 實際用的模型
  isOpaque: boolean       // 在別處執行，看不到它內部的工具
  start: number
  endedAt?: number        // 有值 = 已結束
  status?: 'completed' | 'failed' | 'stopped'
  use: Use
  lastEventAt: number
}

// 還在跑的背景任務；跨輪保留，結束才移除。
export type Background = { id: string; name: string; start: number }

// 串流當下在生成什麼；null = 這一步沒有在串流。
export type Live = {
  phase: 'request' | 'thinking' | 'text' | 'tool'
  since: number
  id?: string
  name?: string
  param?: string
  chars: number
  lines?: number   // Write / Edit 生成中的內容已有幾行
}

// Bash 指令對檔案做了什麼：新增、修改、刪除、讀取或查找
export type CmdKind = 'write' | 'edit' | 'delete' | 'read'

// 本輪用了什麼。檔案都存完整路徑、不重複，所以長度就是「幾個檔案」。
export type Use = {
  edit: string[]
  write: string[]
  read: string[]
  web: string[]      // 上網用的工具，依第一次使用的順序；子代理用的加註「(代理)」
  others: string[]   // 其餘內建工具的名稱
  created: string[]  // Write 新建的檔案（write 的子集）
  mcp: string[]      // 「server 工具」
  skill: string[]    // 只記自動觸發的
  agent: string[]
  log: UseLog        // 摘要用的明細
  bash: {
    calls: number
    acts: string[]      // 「程式 動作」，見 bash-parse
    searches: string[]  // 搜尋或列出的目錄
    hosts: string[]
    reads: string[]
    news: string[]   // 新增
    mods: string[]   // 修改
    dels: string[]   // 刪除
    // 哪個指令碰了哪些檔，依第一次出現的順序；路徑都展不開時 files、dirs 皆空，只顯示指令名
    cmds: { name: string; kind: CmdKind; files: string[]; dirs: string[] }[]
  }
}

// /calls 摘要用的明細，見 log.ts。每一項都有筆數上限。
export type UseLog = {
  // sites 是打開的網站；found 是搜尋結果裡出現的，more 是沒列進來的數量
  visits: { by: string; what: string; sites: string[]; found: string[]; more: number; isError: boolean }[]
  tally: { key: string; isMcp: boolean; calls: number; errors: number; reason: string; isLastError: boolean; ms: number; inputs: string[] }[]
  checks: { name: string; isError: boolean; at: number }[]               // 測試、型別檢查、建置
  codeAt?: number                                                        // 最後一次改到程式碼的時間
  parts: { path: string; total: number; ranges: [number, number][] }[]   // Read 讀了哪幾行
  same: { h: string; what: string; n: number }[]                         // 一模一樣的動作做了幾次
}

// 已結束的一輪，給 /calls 往回看摘要
export type Past = { startedAt: number; endedAt?: number; isAborted?: boolean; use: Use; agents: AgentLive[] }

// 失敗：total 是本輪次數；streaks 是各工具「連續」失敗，成功一次就移除。
export type Fails = {
  total: number
  streaks: { key: string; count: number; reason: string }[]
}

export type Turn = {
  startedAt: number
  isRunning: boolean
  endedAt?: number             // 這一輪結束的時間
  isAborted?: boolean          // 這一輪是被中斷（esc）結束的
  lastEventAt: number
  attr: string                 // 本輪最近一次載入的 skill，充當工具的歸屬
  use: Use
  fails: Fails
  slowest: { name: string; param: string; ms: number } | null   // 最近一次嚴重超時
  live: Live | null
  model?: string               // 主線目前的模型與思考深度
  effort?: string
  blocked: { name: string; reason: string } | null   // 最近一次被 hook 擋下；同一工具成功後清掉
  running: Running[]
  agents: AgentLive[]
  bg: Background[]
  hist: HistItem[]             // 舊的在前；跨輪保留，不隨新的一輪清空
}

// 一列 = 一串 [文字, 顏色 "R;G;B"]；第三格 1 = 主參數，放不下時截斷這一段。
export type Seg = [string, string] | [string, string, 1]
export type Line = Seg[]

// 狀態列要畫的內容，由上到下；空間不夠時的取捨見 stackView。
export type View = {
  head: Line
  past: Line[]
  agent: Line | null   // 執行中的子代理
  old: Line | null     // 前一個動作
  row: Line | null     // 當前步驟
  alert: Line | null
}

declare module 'claude-code' {
  interface PluginState {
    'model-call': {
      turn: Shaped<Turn | null>; view: Shaped<View | null>; saved: Shaped<Turn | null>; panel: Shaped<Record<string, boolean>>
      past: Shaped<Past[]>; rules: Shaped<string[]>
    }
  }
}
