import test from 'node:test'
import assert from 'node:assert/strict'
import { diagnosticLine, tokenizePine } from '../src/pine-highlight.ts'

test('Pine highlighting keeps the source and classifies its tokens', () => {
  const source = '//@version=6\nindicator("均線", overlay=true) // 註解\nlength = input.int(20, "期數")\nvar float x = na\nplot(ta.sma(close, length), color=#FF9800)\na = array.new<float>(3)\nif x > 1.5 and not false\n    x := 2e3\n'
  const tokens = tokenizePine(source)
  assert.equal(tokens.map(token => token.text).join(''), source)
  const kind = text => tokens.find(token => token.text === text)?.kind
  assert.equal(kind('//@version=6'), 'annotation')
  assert.equal(kind('// 註解'), 'comment')
  assert.equal(kind('"均線"'), 'string')
  assert.equal(kind('#FF9800'), 'string')
  assert.equal(kind('indicator'), 'function')
  assert.equal(kind('input'), 'namespace')
  assert.equal(kind('int'), 'function')
  assert.equal(kind('ta'), 'namespace')
  assert.equal(kind('var'), 'keyword')
  assert.equal(kind('float'), 'type')
  assert.equal(kind('na'), 'literal')
  assert.equal(kind('new'), 'function')
  assert.equal(kind('1.5'), 'number')
  assert.equal(kind('2e3'), 'number')
  assert.equal(kind('not'), 'keyword')
  assert.equal(kind(':='), 'operator')
  assert.equal(kind('length'), undefined)
})

test('a diagnostic names its line', () => {
  assert.equal(diagnosticLine('第 4 行，第 6 欄：Undeclared identifier "foo" (CE10272)'), 4)
  assert.equal(diagnosticLine('Undeclared identifier "foo"'), undefined)
  const source = ['//@version=6', 'indicator("bar")', '// bar', 'plot(close + bar)', ''].join('\n')
  assert.equal(diagnosticLine('Undeclared identifier "bar"', source), 4)
  assert.equal(diagnosticLine("Could not find function or function reference 'ta.smaa' (CE10271)", ['x = 1', 'y = ta.smaa(close, 2)'].join('\n')), 2)
})

test('completion lists v6 names for the identifier before the caret', async () => {
  const { completePine, completionPrefix } = await import('../src/pine-highlight.ts')
  const names = [{ name: 'ta.sma', kind: '函式' }, { name: 'ta.smma', kind: '函式' }, { name: 'ta.stdev', kind: '函式' }, { name: 'tan', kind: '函式' },
    { name: 'ta', kind: '函式' }, { name: 'close', kind: '變數' }]
  assert.deepEqual(completePine(names, 'ta.sm').map(item => item.name), ['ta.sma', 'ta.smma'])
  assert.deepEqual(completePine(names, 'ta').map(item => item.name), ['tan', 'ta.sma', 'ta.smma', 'ta.stdev'])
  assert.deepEqual(completePine(names, ''), [])
  const source = 'x = ta.sm\ny = "ta.sm"\n// ta.sm'
  assert.equal(completionPrefix(source, 9), 'ta.sm')
  assert.equal(completionPrefix(source, source.indexOf('"ta.sm"') + 6), '')
  assert.equal(completionPrefix(source, source.length), '')
})
