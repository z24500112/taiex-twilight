import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, globSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const src = fileURLToPath(new URL('../src/', import.meta.url)), read = file => readFileSync(src + file, 'utf8')

// The Excel link of a run's row stood there as bare text (user, 2026-12-28):
// the look of a button was written for <button> alone, and the class the
// links named had no rule at all.
test('a link that downloads or acts as a button looks like one', () => {
  const css = globSync('**/*.css', { cwd: src }).map(file => read(file)).join('\n')
  assert.match(read('style.css'), /button,a\.button-link\{display:inline-flex/)
  assert.match(read('style.css'), /button:hover,a\.button-link:hover\{/)
  let links = 0
  for (const file of globSync('**/*.tsx', { cwd: src })) for (const [tag] of read(file).matchAll(/<a\s[^>]*>/g)) {
    const name = tag.match(/className="([^"]*)"/)?.[1] ?? ''
    for (const one of name.split(' ').filter(Boolean)) assert.ok(css.includes('.' + one), `${file}: no rule for .${one}`)
    // Links in a line of text or a footer stay links: the site's own files.
    if (!/\sdownload[\s>]/.test(tag) || /href="\/pine-/.test(tag)) continue
    links++
    assert.ok(name.split(' ').some(one => one === 'button-link' || one === 'r4-export'), `${file}: ${tag}`)
  }
  assert.ok(links >= 4, String(links))
})
