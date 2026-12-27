# model-call

**See what Claude Code actually did this turn: interrupt it when it drifts, and know what its answer is based on.**

[繁體中文](README.md) | English

Claude Code says "I checked." Did it look things up online, or answer from memory?
It edited three files. Did it run the tests? It has been a minute. Is it working, or stuck?

model-call answers these in two or three lines under your prompt, so you don't have to dig through tool output.

> The interface text is in Traditional Chinese for now. If you'd use an English version, please [open an issue](https://github.com/ayii0111/model-call-statusline/issues).

## While it runs: interrupt as soon as it drifts

![Noticing a web search and pressing Esc](docs/images/interrupt.gif)

> The answer was in the project's own docs, but the agent went to the web. `Web:` shows up in the status line right away, so you press Esc and tell it to use the docs.

## After it finishes: `/calls` shows what the answer is based on

![The /calls summary of the last turn](docs/images/calls.gif)

> The summary isn't a timeline. It tells you what the agent relied on, what it changed, and where it had trouble.

## Questions it answers

| You wonder | Where to look | What you can do |
|---|---|---|
| Did it verify online, and how? | `Web:`; `/calls` lists search queries and opened URLs | It warns when only search results were seen. Ask it to read the source |
| I said no web. Did it search anyway? | `Web:` appears while it runs | Press Esc: "local files only" |
| Which files did it quietly rely on? | `/calls`: files read, files outside the project, auto-loaded rule files | Point it to the right document |
| Did it read the whole file? | Partial reads show a percentage, like `view.ts(30%)` | Ask it to read the rest |
| Is it stuck? | Seconds on the current step, turning yellow then red | Interrupt and change approach |
| Is it retrying the same failure? | A line with the tool, the failure count and the reason | Tell it the cause |
| Did it verify its edits? | The chain in `/calls` (look → edit → verify ✔), with a warning if it didn't | Ask for the tests |
| Were my skills and MCP servers used? | `Skills:` and `MCPs:`; `/calls` also says when they weren't | Improve the description, or name them |

It only shows you things. It never blocks a tool or changes what the agent does. It makes no model calls, uses no tokens, and keeps its records on your machine.

## Install

Requires Claude Code (tested on 2.1.358), `git` and `jq`. Works on macOS and Windows 10 x64. Linux is untested.

**macOS**

```bash
curl -fsSL https://raw.githubusercontent.com/ayii0111/model-call-statusline/main/install.sh | bash
```

**Windows** (PowerShell; needs Git for Windows, and downloads `jq` if it's missing)

```powershell
(irm https://raw.githubusercontent.com/ayii0111/model-call-statusline/main/install.ps1).TrimStart([char]0xFEFF) | iex
```

Restart Claude Code afterwards. Run the same line again to update. Your existing status line stays, with model-call below it.

To uninstall, run the same line with `uninstall.sh` or `uninstall.ps1`. Please use these scripts rather than `claude plugin install/uninstall` alone, because the status line setting lives outside the plugin.

## Commands

None of these call the model.

| Command | What it does |
|---|---|
| `/calls` | Call log and summary of the last turn |
| `/calls sum`, `/calls log` | Summary only, log only |
| `/calls 3`, `/calls all` | Last 3 turns, all turns; combine them, as in `/calls 3 sum` |
| `/model-call` | Open a panel with expandable details; Esc closes it |
| `/model-call on\|off\|auto` | Per-second updates: always, never, automatic (default) |
| `/fold` | Expand or collapse recent history in the status line |

## What it can't see

- **Inside scripts**: what a script reads or connects to is invisible, so "no web access detected" isn't proof. Files changed by scripts are inferred from modification times.
- **Files read through Bash** are inferred from the command text.
- **Verification** is recognized by command names such as test, lint, tsc and build.
- It can tell you a rule file was loaded, not whether it was followed.
- After a resume only the last turn is kept. Summaries cover the last 10 turns.

## License

[MIT](LICENSE)
