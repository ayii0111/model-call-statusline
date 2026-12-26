// bash-parse —— 從 Bash 指令文字推測它讀了、改了、刪了哪些檔，以及有沒有上網
//
// 只看指令文字，不執行。看得到的是「指令上寫出來的」：
//   cat a.md、sed -n 1,5p b.ts、echo x > c.txt、curl https://…
// 看不到的是程式內部做的事（python3 腳本裡開了什麼檔），這種標成 isOpaque。
// 路徑含變數或萬用字元、展不開時不猜，計入 unresolved。

export type BashFacts = {
  reads: string[]        // 讀取內容的檔案（cat、sed -n、grep 指名的檔案…）
  searches: string[]     // 搜尋或列出的目錄（rg、fd、ls…）
  writes: string[]       // 寫入的檔案；新增或修改要看執行前檔案在不在
  deletes: string[]      // 刪除或搬走的檔案
  via: Via[]             // 上面四種各是哪個指令做的
  hosts: string[]        // 指令上寫出來的外部主機（不含本機）
  webs: string[]         // 連到外部網址的程式（curl、wget、帶網址參數的腳本）
  isOnline: boolean      //會連網（curl、git push、npm install、gh…）
  progs: string[]        // 其餘執行的程式（git、docker、python3…）
  acts: string[]         // 給人看的「程式 動作」：git push、docker up；純查看只留程式名，跑腳本的不列
  isOpaque: boolean      // 有內部行為看不到的程式
  unresolved: number     // 展不開的路徑數
}

// cmd 是給人看的指令名：cat、sed -i、echo>（導向寫檔）。path 是空字串代表路徑展不開
export type Via = { kind: 'read' | 'search' | 'write' | 'delete'; cmd: string; path: string }

type Word = { text: string; isDynamic: boolean; isQuoted: boolean }
type Cmd = { words: Word[]; redirs: { op: string; target: Word }[]; hasStdin?: boolean }

// 迴圈變數有多個值時，先在字裡留記號，組完路徑再展開
const MARK = '\u0000'

// ============================================================
// 切詞：引號、跳脫、heredoc、註解、$( )、重導向
// ============================================================
function tokenize(src: string, out: Cmd[], vars: Map<string, string[]>, funcs: Set<string>): void {
  let cmd: Cmd = { words: [], redirs: [] }
  let cur: Word | null = null
  let redir: string | null = null
  const heredocs: { tag: string; isDash: boolean }[] = []
  let i = 0
  const word = (): Word => (cur ??= { text: '', isDynamic: false, isQuoted: false })

  const endWord = () => {
    if (!cur) return
    const w: Word = cur
    cur = null
    if (redir !== null) {
      if (redir === '<<' || redir === '<<-') heredocs.push({ tag: w.text, isDash: redir === '<<-' })
      else if (redir !== '<<<') cmd.redirs.push({ op: redir, target: w })
      redir = null
    } else cmd.words.push(w)
  }
  const endCmd = () => {
    endWord()
    redir = null
    if (cmd.words.length > 0 || cmd.redirs.length > 0) { out.push(cmd); learn(cmd, vars) }
    cmd = { words: [], redirs: [] }
  }
  // 從 $( 之後找到對應的 )
  const closing = (from: number): number => {
    let depth = 1, q = ''
    for (let k = from; k < src.length; k++) {
      const c = src[k]!
      if (c === '\\' && q !== "'") { k++; continue }
      if (q) { if (c === q) q = ''; continue }
      if (c === "'" || c === '"') q = c
      else if (c === '(') depth++
      else if (c === ')' && --depth === 0) return k
    }
    return src.length
  }
  const backtick = () => {
    const end = src.indexOf('`', i + 1)
    const e = end < 0 ? src.length : end
    tokenize(src.slice(i + 1, e), out, new Map(vars), funcs)
    word().isDynamic = true
    i = e + 1
  }
  const dollar = () => {
    const w = word()
    if (src[i + 1] === '(') {
      const end = closing(i + 2)
      // $(( )) 是算術，不是指令
      if (src[i + 2] !== '(') tokenize(src.slice(i + 2, end), out, new Map(vars), funcs)
      i = end + 1
      w.isDynamic = true
      return
    }
    const m = /^\$(?:\{(\w+)\}|(\w+)|\{[^}]*\}|[?#@*!$-])/.exec(src.slice(i, i + 200))
    if (!m) { w.text += '$'; i++; return }
    const name = m[1] ?? m[2]
    const v = name === undefined ? undefined : vars.get(name)
    if (v?.length === 1) w.text += v[0]
    else if (v && v.length > 1) w.text += `${MARK}${name}${MARK}`
    else { w.text += m[0]; w.isDynamic = true }
    i += m[0].length
  }

  while (i < src.length) {
    const c = src[i]!
    if (c === '\\') {
      if (src[i + 1] !== '\n') word().text += src[i + 1] ?? ''
      i += 2
    } else if (c === "'") {
      const end = src.indexOf("'", i + 1)
      const w = word()
      w.isQuoted = true
      w.text += src.slice(i + 1, end < 0 ? src.length : end)
      i = end < 0 ? src.length : end + 1
    } else if (c === '"') {
      word().isQuoted = true
      i++
      while (i < src.length && src[i] !== '"') {
        if (src[i] === '\\') { word().text += src[i + 1] ?? ''; i += 2 }
        else if (src[i] === '$') dollar()
        else if (src[i] === '`') backtick()
        else { word().text += src[i]; i++ }
      }
      i++
    } else if (c === '`') backtick()
    else if (c === '$') dollar()
    else if (c === '#' && !cur) {
      while (i < src.length && src[i] !== '\n') i++
    } else if (c === '\n') {
      endCmd()
      i++
      for (const h of heredocs.splice(0)) {
        while (i < src.length) {
          let e = src.indexOf('\n', i)
          if (e < 0) e = src.length
          const line = src.slice(i, e)
          i = e + 1
          if ((h.isDash ? line.trimStart() : line) === h.tag) break
        }
      }
    } else if (c === '(' && cur && /^\(\s*\)/.test(src.slice(i, i + 8))) {
      // name() { … }：指令裡自訂的函式，之後呼叫它不算外部程式
      funcs.add((cur as Word).text)
      cur = null
      i = src.indexOf(')', i) + 1
    } else if (c === ' ' || c === '\t' || c === '\r') { endWord(); i++ }
    else if (c === '|') {
      endCmd()
      if (src[i + 1] === '|') i += 2
      // 前面有管線：沒指定檔案時讀的是管線，不是檔案
      else { i += src[i + 1] === '&' ? 2 : 1; cmd.hasStdin = true }
    } else if (c === ';' || c === '(' || c === ')') { endCmd(); i++ }
    else if (c === '&') {
      const m = /^&>>?/.exec(src.slice(i, i + 3))
      if (m) { endWord(); redir = m[0].slice(1); i += m[0].length }
      else { endCmd(); i++ }
    } else if (c === '<' || c === '>') {
      const op = /^(<<<|<<-|<<|>>|>\||<\(|>\(|[<>]&[\d-]*|<|>)/.exec(src.slice(i, i + 6))![0]
      // 前面緊貼的數字是檔案描述子（2>），不是參數
      const w = cur as Word | null
      if (w && /^\d+$/.test(w.text) && !w.isQuoted) cur = null
      endWord()
      i += op.length
      if (op === '<(' || op === '>(') {
        const end = closing(i)
        tokenize(src.slice(i, end), out, new Map(vars), funcs)
        i = end + 1
      } else if (!/^[<>]&/.test(op)) redir = op === '>|' ? '>' : op
    } else { word().text += c; i++ }
  }
  endCmd()
}

// 記住 X=值 與 for x in a b c，之後的 $X 才展得開
function learn(c: Cmd, vars: Map<string, string[]>): void {
  let w = c.words
  while (w[0] && ['do', 'then', 'else', '{'].includes(w[0].text)) w = w.slice(1)
  if (w[0]?.text === 'for' && w[2]?.text === 'in' && w[1]) {
    const vals = w.slice(3)
    const isPlain = vals.every(v => !v.isDynamic && !v.text.includes(MARK) && (v.isQuoted || !/[*?[{]/.test(v.text)))
    if (vals.length > 0 && vals.length <= 50 && isPlain) vars.set(w[1].text, vals.map(v => v.text))
    else vars.delete(w[1].text)
    return
  }
  const start = ['export', 'local', 'readonly'].includes(w[0]?.text ?? '') ? 1 : 0
  for (const x of w.slice(start)) {
    const m = /^(\w+)=([\s\S]*)$/.exec(x.text)
    if (!m) break
    if (x.isDynamic || x.text.includes(MARK)) vars.delete(m[1]!)
    else vars.set(m[1]!, [m[2]!])
  }
}

// ============================================================
// 歸類
// ============================================================
const words = (s: string) => new Set(s.split(' '))
const KEYWORDS = words('if then else elif fi while until do done { } ! in esac time')
const WRAPPERS = words('command sudo env nohup exec builtin timeout gtimeout nice xargs caffeinate')
// 不碰檔案內容，也不值得顯示
const QUIET = words('cd pushd popd echo printf true false : export set shopt unset local readonly declare typeset read shift wait exit return break continue '
  + 'test [ [[ ]] trap source . which type hash date pwd whoami uname hostname id tr seq basename dirname realpath readlink stat file du df '
  + 'ps pgrep kill pkill lsof case for function eval alias umask yes tput stty clear jobs disown ulimit let mkdir chmod chown')
const READERS = words('cat head tail less more bat nl xxd od hexdump strings wc md5 md5sum shasum sha256sum base64 sort uniq cut paste diff cmp comm column tac rev')
const SCRIPT_FIRST = words('sed gsed awk gawk jq yq')   // 第一個參數是程式，後面才是檔案
const GREPS = words('grep egrep fgrep rg ag')
const LISTERS = words('ls find fd tree eza')
// 後面跟著一個值的選項；沒列到的當成不帶值
const VALUE_OPTS: Record<string, Set<string>> = {
  head: words('-n -c --lines --bytes'), tail: words('-n -c --lines --bytes'), cut: words('-d -f -c -b'), sort: words('-k -t -o -T'),
  column: words('-s -c -o'), base64: words('-i -o -b -w'), bat: words('-l -r --language --line-range --style'), shasum: words('-a'),
  sed: words('-e -f'), gsed: words('-e -f'), awk: words('-F -v -f'), gawk: words('-F -v -f'), xxd: words('-l -s -c'), od: words('-A -t -N -j'),
  paste: words('-d'), diff: words('-U -C --label'), uniq: words('-f -s -w'),
  grep: words('-e -f -m -A -B -C'), egrep: words('-e -m -A -B -C'), fgrep: words('-e -m -A -B -C'),
  rg: words('-e -f -g -t -T -m -A -B -C -M -j -r --glob --type --max-count --max-columns --replace --iglob'),
  fd: words('-t -e -E -d -x -X --type --extension --exclude --max-depth'), tree: words('-L -I -P'), jq: words('--indent'),
  curl: words('-H -d -X -o -u -A -e -F -T -w -m -b -c -x --data --data-raw --data-binary --data-urlencode --header --request --output --user --max-time '
    + '--connect-timeout --retry --retry-delay --write-out --form --form-string --json --url --cookie --user-agent --resolve --cacert'),
  wget: words('-O -P -o --output-document --header --timeout --tries'), timeout: words('-s -k'), gtimeout: words('-s -k'),
  git: words('-C -c --git-dir --work-tree -m -F'), docker: words('-H --context -f -p --file --project-name --profile --env-file --project-directory'),
  npm: words('--prefix -w -C --workspace'), pnpm: words('-C --filter -F'), gh: words('-R --repo'), go: words('-C'),
  npx: words('-p --package'), uv: words('--with -p --python --directory --project'), uvx: words('--with --from -p --python'),
  xargs: words('-I -n -P -L -d'), env: words('-u'), nice: words('-n'), sudo: words('-u'), cp: words('-t'), mv: words('-t'), touch: words('-t -d -r'),
}
const NO_OPTS = new Set<string>()
const ONLINE_SUB: Record<string, RegExp> = {
  git: /^(clone|push|pull|fetch|ls-remote)$/, npm: /^(i|install|ci|update|publish|view|search|add)$/, pnpm: /^(i|install|add|update|publish|dlx)$/,
  yarn: /^(install|add|publish)$/, bun: /^(i|install|add|update|publish|x)$/, pip: /^(install|download)$/, pip3: /^(install|download)$/, uv: /^(add|sync|pip|tool)$/,
  brew: /^(install|update|upgrade|search|info)$/, docker: /^(pull|push|login)$/, go: /^(get|install)$/, cargo: /^(install|add|publish)$/,
}
const ONLINE_ALWAYS = words('gh ssh scp rsync sftp npx ping dig nslookup host')
// 行為從指令上就看得出來，不算「內部看不到」
const TRANSPARENT = words('sleep git gh openpbcopy pbpaste defaults launchctl brew')
const GIT_CHANGES = /^(checkout|restore|reset|stash|merge|rebase|pull|apply|clone|rm|mv|clean|cherry-pick|revert)$/
const LOCAL_HOST = /^(localhost|127\.|0\.0\.0\.0|\[|host\.docker\.internal|192\.168\.|10\.|[^.]+$)/

const base = (p: string) => p.split('/').pop() ?? p

// ============================================================
// 動作：git push、docker up、npm test
// ============================================================
// 只負責跑腳本，名稱本身沒有資訊；跑了什麼看當前步驟的說明
const INTERPRETERS = /^(python[\d.]*|node|deno|bash|sh|zsh|perl|ruby|php)$/
// 純查看的動作不列，只留程式名；git add 幾乎都跟著 commit，也不列
const VIEW_ONLY: Record<string, Set<string>> = {
  git: words('add check-attr fsck status log diff show rev-parse ls-files ls-remote ls-tree blame describe shortlog cat-file rev-list merge-base grep reflog check-ignore '
    + 'for-each-ref symbolic-ref name-rev show-ref count-objects help version diff-tree var'),
  docker: words('ps images logs inspect stats version info top port events ls config history'),
  npm: words('ls list view outdated why config prefix root bin help'), pnpm: words('ls list view outdated why config'), yarn: words('list info why config'),
  gh: words('view list status checks diff watch search'),
  brew: words('list info search config doctor deps outdated --prefix'), pip: words('list show freeze'), pip3: words('list show freeze'),
  go: words('version env list doc'), cargo: words('tree search metadata'), uv: words('version tree'),
}
VIEW_ONLY.bun = VIEW_ONLY.npm!
// 有沒有帶名稱決定是查看還是更動：git branch 與 git branch x
const GIT_BOTH = words('branch tag remote config stash worktree notes submodule')

// 回傳動作；'' = 只列程式名；null = 整個不列
function actionOf(prog: string, args: string[], rest: string[]): string | null {
  if (prog === 'sleep') return null
  if (INTERPRETERS.test(prog)) {
    // python -m pytest 跑的是有名字的工具
    const m = /^python/.test(prog) ? rest.indexOf('-m') : -1
    return m >= 0 && /^[\w.-]+$/.test(rest[m + 1] ?? '') ? rest[m + 1]! : null
  }
  const isName = (s: string | undefined): s is string => s !== undefined && /^[a-z][\w:-]*$/.test(s)
  if (prog === 'npx' || prog === 'uvx' || prog === 'bunx') return /^@?[a-z][\w./@-]*$/.test(args[0] ?? '') ? args[0]! : ''
  const views = VIEW_ONLY[prog]
  if (!views) return ''
  let [sub, next] = args
  if (prog === 'docker' && ['compose', 'container', 'image', 'volume', 'network', 'system'].includes(sub ?? '')) sub = next
  else if (/^(npm|pnpm|yarn|bun)$/.test(prog) && sub === 'run') sub = next
  // gh 的動作是兩個字：pr create
  else if (prog === 'gh' && isName(sub) && sub !== 'api' && isName(next)) return views.has(next) ? '' : `${sub}-${next}`
  if (prog === 'bun' && !isName(sub)) return null   // bun x.ts 是在跑腳本
  if (!isName(sub) || views.has(sub)) return ''
  if (prog === 'git' && GIT_BOTH.has(sub)) {
    if (sub === 'stash') return next === 'list' || next === 'show' ? '' : sub
    if (sub === 'config') return args.length <= 2 || rest.some(r => r.startsWith('--get') || r === '--list' || r === '-l') ? '' : sub
    return next === undefined || /^(list|show|get-url|status)$/.test(next) || rest.some(r => /^(-l|--list|--contains|--merged|--show-current)$/.test(r)) ? '' : sub
  }
  return sub
}

function operands(rest: Word[], prog: string): { args: Word[]; opts: Map<string, Word | null> } {
  const takes = VALUE_OPTS[prog] ?? NO_OPTS
  const args: Word[] = [], opts = new Map<string, Word | null>()
  for (let k = 0; k < rest.length; k++) {
    const w = rest[k]!
    if (w.text === '--') { args.push(...rest.slice(k + 1)); break }
    if (!w.text.startsWith('-') || w.text === '-') { args.push(w); continue }
    const eq = w.text.indexOf('=')
    // 合併短選項的最後一個可以帶值（curl -sSLo 檔案）
    const last = /^-[a-zA-Z]{2,}$/.test(w.text) ? `-${w.text.slice(-1)}` : w.text
    if (takes.has(w.text) || takes.has(last)) {
      opts.set(w.text, null)
      opts.set(takes.has(w.text) ? w.text : last, rest[k + 1] ?? null)
      k++
    } else if (eq > 0) opts.set(w.text.slice(0, eq), { ...w, text: w.text.slice(eq + 1) })
    else opts.set(w.text, null)
  }
  return { args, opts }
}

export function parseBash(command: string, cwd = '', home = ''): BashFacts {
  const f: BashFacts = { reads: [], searches: [], writes: [], deletes: [], via: [], hosts: [], webs: [], isOnline: false, progs: [], acts: [], isOpaque: false, unresolved: 0 }
  const cmds: Cmd[] = []
  const vars = new Map<string, string[]>()
  if (home) vars.set('HOME', [home])
  const funcs = new Set<string>()
  tokenize(command, cmds, vars, funcs)

  let dir: string | null = cwd
  const add = (list: string[], v: string) => { if (!list.includes(v)) list.push(v) }
  const resolve = (p: string): string => {
    let s = p
    if (home && (s === '~' || s.startsWith('~/'))) s = home + s.slice(1)
    if (!/^(\/|[A-Za-z]:[\\/])/.test(s) && dir) s = `${dir}/${s}`
    const out: string[] = []
    for (const part of s.split('/')) {
      if (part === '.' || (part === '' && out.length > 0)) continue
      if (part === '..' && out.length > 1) out.pop()
      else out.push(part)
    }
    return out.join('/') || '/'
  }
  const spread = (text: string): string[] => {
    const m = new RegExp(`${MARK}(\\w+)${MARK}`).exec(text)
    if (!m) return [text]
    return (vars.get(m[1]!) ?? []).flatMap(v => spread(text.split(m[0]).join(v)))
  }
  // 目前這個指令要顯示的名稱；空字串 = 不記
  let cmd = ''
  const note = (list: string[], path: string) => {
    if (cmd === '') return
    const kind = list === f.reads ? 'read' : list === f.searches ? 'search' : list === f.writes ? 'write' : 'delete'
    if (!f.via.some(v => v.kind === kind && v.cmd === cmd && v.path === path)) f.via.push({ kind, cmd, path })
  }
  const miss = (list: string[]) => { f.unresolved++; note(list, '') }
  const put = (list: string[], w: Word | null | undefined) => {
    if (!w || w.text === '-' || (w.text === '' && !w.isDynamic) || w.text.startsWith('/dev/')) return
    const isRelative = !/^([/~]|[A-Za-z]:)/.test(w.text)
    if (w.isDynamic || (!w.isQuoted && /[*?[{]/.test(w.text)) || (dir === null && isRelative)) { miss(list); return }
    for (const t of spread(w.text)) { add(list, resolve(t)); note(list, resolve(t)) }
  }

  for (const c of cmds) {
    let ws = c.words
    let isPiped = false
    // 剝掉關鍵字、變數指定、sudo／timeout 這類包裝，找到真正的程式
    for (;;) {
      const h = ws[0]
      if (!h) break
      if (KEYWORDS.has(h.text) || /^\w+=/.test(h.text)) { ws = ws.slice(1); continue }
      const b = base(h.text)
      if (!WRAPPERS.has(b)) break
      if (b === 'command' && /^-[vV]/.test(ws[1]?.text ?? '')) { ws = []; break }
      if (b === 'xargs') isPiped = true
      let k = 1
      while (ws[k]?.text.startsWith('-')) k += VALUE_OPTS[b]?.has(ws[k]!.text) ? 2 : 1
      if (b === 'timeout' || b === 'gtimeout') k++
      ws = ws.slice(k)
    }
    const head = ws[0]
    const prog = head ? base(head.text) : ''
    const shown = head && !head.isDynamic && /^[A-Za-z_][\w.+@-]*$/.test(prog) ? prog : ''
    if (prog !== '[[' && prog !== '[') for (const r of c.redirs) {
      const isWrite = r.op.startsWith('>')
      cmd = isWrite ? `${shown}>` : shown || '<'
      put(isWrite ? f.writes : f.reads, r.target)
    }
    if (!head) continue
    cmd = shown
    const rest = ws.slice(1)
    if (prog === 'cd') {
      const to = rest.find(w => !w.text.startsWith('-'))
      if (to === undefined) dir = home || null
      else if (to.isDynamic || to.text.includes(MARK) || (dir === null && !/^[/~]/.test(to.text))) dir = null
      else dir = resolve(to.text)
      continue
    }
    if (head.isDynamic) { f.isOpaque = true; continue }
    if (QUIET.has(prog) || funcs.has(prog) || !/^[A-Za-z_][\w.+@-]*$/.test(prog)) continue
    const { args, opts } = operands(rest, prog)
    const has = (re: RegExp) => [...opts.keys()].some(o => re.test(o))

    if (READERS.has(prog)) {
      for (const a of args) put(f.reads, a)
      if (isPiped) miss(f.reads)
      if (prog === 'sort') put(f.writes, opts.get('-o'))
    } else if (SCRIPT_FIRST.has(prog)) {
      const isInPlace = /sed$|^yq$/.test(prog) && has(/^-[a-zA-Z]*i|^--in-place/)
      let files = args
      // BSD sed 的 -i '' 會多一個空字串
      if (isInPlace && files[0]?.text === '') files = files.slice(1)
      if (!opts.has('-e') && !opts.has('-f')) files = files.slice(1)
      // jq -n 不讀檔；--arg 之類後面跟的是名稱與值，分不清就不猜
      if (prog === 'jq' && has(/^-[a-zA-Z]*n|^--(arg|args|argjson|slurpfile|rawfile)/)) files = []
      if (/awk$/.test(prog)) files = files.filter(x => !/^\w+=/.test(x.text))
      if (isInPlace) cmd = `${prog} -i`
      for (const a of files) put(isInPlace ? f.writes : f.reads, a)
      if (isPiped) miss(isInPlace ? f.writes : f.reads)
    } else if (GREPS.has(prog)) {
      const files = opts.has('-e') || opts.has('-f') || opts.has('--files') ? args : args.slice(1)
      const isRecursive = prog === 'rg' || prog === 'ag' || has(/^-[a-zA-Z]*[rR]|^--recursive/)
      // 遞迴搜尋時，有副檔名的當檔案，其餘當目錄
      for (const a of files) put(isRecursive && !/\.\w+$/.test(a.text) ? f.searches : f.reads, a)
      // 沒指定範圍就是搜目前目錄
      if (files.length === 0 && isRecursive && !c.hasStdin && !isPiped && dir) { add(f.searches, dir); note(f.searches, dir) }
      if (isPiped) miss(f.reads)
    } else if (LISTERS.has(prog)) {
      const cut = rest.findIndex(w => /^[-(!]/.test(w.text))
      const dirs = prog === 'fd' ? args.slice(1) : prog === 'find' ? rest.slice(0, cut < 0 ? rest.length : cut) : args
      for (const a of dirs) put(f.searches, a)
      if (dirs.length === 0 && dir) { add(f.searches, dir); note(f.searches, dir) }
      if (rest.some(w => /^(-delete|-exec|-execdir|-x|-X)$/.test(w.text))) f.isOpaque = true
    } else if (prog === 'tee' || prog === 'touch') {
      for (const a of args) put(f.writes, a)
    } else if (prog === 'cp' || prog === 'mv' || prog === 'ln') {
      const dst = args[args.length - 1]
      if (args.length < 2 || !dst) continue
      for (const s of args.slice(0, -1)) {
        // 搬一個檔案只算一次，記在目的地
        if (prog === 'mv') { cmd = ''; put(f.deletes, s); cmd = shown }
        // 目的地是目錄時，寫入的是目錄底下的同名檔案
        const isDir = args.length > 2 || dst.text.endsWith('/') || dst.text === '.'
        put(f.writes, isDir
          ? { text: `${dst.text.replace(/\/$/, '')}/${base(s.text)}`, isDynamic: dst.isDynamic || s.isDynamic, isQuoted: dst.isQuoted && s.isQuoted }
          : dst)
      }
    } else if (prog === 'rm' || prog === 'trash' || prog === 'rmdir') {
      for (const a of args) put(f.deletes, a)
      if (isPiped) miss(f.deletes)
    } else if (prog === 'curl' || prog === 'wget') {
      add(f.progs, prog)
      add(f.acts, prog)
      for (const w of [...args, opts.get('--url')]) {
        if (!w) continue
        const host = /^(?:https?:\/\/)?([^/:?#\s$]+)/i.exec(w.text)?.[1]
        // 網址是變數：知道有連線，不知道連去哪
        if (host === undefined) { if (w.isDynamic) { add(f.webs, prog); f.isOnline = true } }
        else if (!LOCAL_HOST.test(host)) { add(f.hosts, host); add(f.webs, prog); f.isOnline = true }
      }
      put(f.writes, opts.get('-o') ?? opts.get('--output') ?? opts.get('-O') ?? opts.get('--output-document'))
    } else {
      add(f.progs, prog)
      // 參數直接是網址（python fetch.py https://…），多半就是要連過去
      for (const w of args) {
        const host = /^https?:\/\/([^/:?#\s$]+)/i.exec(w.text)?.[1]
        if (host === undefined || LOCAL_HOST.test(host)) continue
        add(f.hosts, host)
        f.isOnline = true
        // git clone 網址之類是取程式碼，不算上網查資料
        if (!TRANSPARENT.has(prog)) add(f.webs, prog)
      }
      const act = actionOf(prog, args.map(a => (a.isDynamic ? '' : a.text)), rest.map(w => w.text))
      if (act !== null) add(f.acts, act === '' ? prog : `${prog} ${act}`)
      const sub = args.find(a => /^[a-z][\w-]*$/.test(a.text))?.text ?? ''
      if (ONLINE_ALWAYS.has(prog) || ONLINE_SUB[prog]?.test(sub)) f.isOnline = true
      if (!TRANSPARENT.has(prog) || (prog === 'git' && GIT_CHANGES.test(sub))) f.isOpaque = true
    }
  }
  return f
}
