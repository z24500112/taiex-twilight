import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'

const dir = new URL('../', import.meta.url)
// 操作手冊 (user, 2026-12-29): every manual that a page links is there, made of its text.
test('the manuals the pages offer are there', () => {
  const link = readFileSync(new URL('src/components/ManualLink.tsx', dir), 'utf8'), main = readFileSync(new URL('src/main.tsx', dir), 'utf8')
  const linked = [...new Set([...link.matchAll(/\['([a-z-]+)','/g)].map(m => m[1]))].sort()
  assert.deepEqual(readdirSync(new URL('manuals', dir)).filter(f => f.endsWith('.html')).map(f => f.replace('.html', '')).sort(), linked)
  for (const name of linked) {
    const file = new URL(`public/manuals/${name}.pdf`, dir)
    assert.ok(existsSync(file), name)
    const body = readFileSync(file)
    assert.equal(body.subarray(0, 5).toString(), '%PDF-')
    assert.ok(body.length > 200_000 && body.length < 8_000_000, `${name} ${body.length}`)
    const text = readFileSync(new URL(`manuals/${name}.html`, dir), 'utf8')
    // Every line of the contents leads somewhere, and nothing is asked for twice.
    const ids = [...text.matchAll(/ id="([^"]+)"/g)].map(m => m[1])
    assert.equal(new Set(ids).size, ids.length)
    for (const [, to] of text.matchAll(/href="#([^"]+)"/g)) assert.ok(ids.includes(to), to)
    assert.match(text, /不是個人化的投資建議/)
  }
  assert.match(main, /<ManualLink view=\{view\}\/>/)
})
