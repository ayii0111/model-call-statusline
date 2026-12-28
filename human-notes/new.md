



內建工具

| 工具                                   | 建議   | 你需要知道的原因                         |
| -------------------------------------- | ------ | ---------------------------------------- |
| CronCreate、CronDelete、ScheduleWakeup | 顯示   | 之後會自己再跑並消耗用量，不要的話得取消 |
| RemoteTrigger                          | 顯示   | 會動到雲端排程，影響不只在本機           |
| EnterWorktree、ExitWorktree            | 顯示   | 工作目錄換了，改的檔案不在你以為的地方   |
| SendMessage                            | 顯示   | 會讓其他 agent 或 session 開始動作       |
| TaskStop                               | 顯示   | 有背景工作被停掉                         |
| AskUserQuestion、ExitPlanMode          | 不顯示 | 畫面上你已經看到並回答了                 |
| ToolSearch                             | 不顯示 | 只是載入工具定義，沒有實際影響           |
| TaskCreate、TaskUpdate、TodoWrite      | 不顯示 | 模型自己的待辦清單，沒有外部影響         |
