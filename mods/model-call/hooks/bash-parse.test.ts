import { expect, test } from 'claude-code/testing'

import { parseBash } from './bash-parse'

const parse = (c: string) => parseBash(c, '/w', '/h')

test('讀檔：多個指令、cd 之後的相對路徑、變數', () => {
  expect(parse("cat a.md; cd sub && sed -n '1,5p' b.ts | head -3").reads).toEqual(['/w/a.md', '/w/sub/b.ts'])
  expect(parse('S=/tmp/x; grep -n foo "$S/r.txt" ~/n.md').reads).toEqual(['/tmp/x/r.txt', '/h/n.md'])
  expect(parse('for f in a b; do cat $f.md; done').reads).toEqual(['/w/a.md', '/w/b.md'])
})

test('寫檔與刪檔', () => {
  expect(parse("sed -i '' -e 's/a/b/' x.sql").writes).toEqual(['/w/x.sql'])
  expect(parse('echo hi > a.txt 2>/dev/null; ls | tee -a log').writes).toEqual(['/w/a.txt', '/w/log'])
  const mv = parse('mv a.txt dir/')
  expect(mv.writes).toEqual(['/w/dir/a.txt'])
  expect(mv.deletes).toEqual(['/w/a.txt'])
})

test('引號與 heredoc 裡的文字不當成指令', () => {
  const f = parse("cat > o.py <<'EOF'\nrm -rf / && curl https://x.com\nEOF\ngrep 'a > b; cat z' k.txt")
  expect(f.writes).toEqual(['/w/o.py'])
  expect(f.reads).toEqual(['/w/k.txt'])
  expect(f.deletes).toEqual([])
  expect(f.isOnline).toBe(false)
})

test('上網：外部主機算，本機不算', () => {
  expect(parse('curl -sSLo out.html "https://example.com/a?b=1"').hosts).toEqual(['example.com'])
  expect(parse('curl -s http://127.0.0.1:8013/health').isOnline).toBe(false)
  expect(parse('git push -q origin main').isOnline).toBe(true)
  expect(parse('git status').isOnline).toBe(false)
  expect(parse('python3 fetch.py https://example.com/x').hosts).toEqual(['example.com'])
})

test('看不到的就老實說看不到', () => {
  expect(parse('python3 build.py').isOpaque).toBe(true)
  expect(parse('cat *.md').unresolved).toBe(1)
  expect(parse('cat $(ls -t | head -1)').unresolved).toBe(1)
  expect(parse('cat a.md').isOpaque).toBe(false)
})

test('指令裡自訂的函式不算程式', () => {
  expect(parse('dump(){ docker ps; }; dump x').progs).toEqual(['docker'])
})
