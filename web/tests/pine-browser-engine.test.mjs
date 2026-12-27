import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {assertBrowserEngine,browserEngineProblem,witnessedDifferences} from '../scripts/pine-browser-engine.mjs'

const hash = text => createHash('sha256').update(text).digest('hex')
const files = {engine:'wasm',worker:'worker',runtime:'runtime'}
const hashes = Object.fromEntries(Object.entries(files).map(([k,v]) => [k,hash(v)]))
const run = (name,scripts,more={}) => ({name,scripts,corpus_sha256:hash(name),same:scripts,both_failed:0,fell_back:[],clock:[],once:[],different:[],...more})
const names = ['1D, inputs changed and changed back','1D, last bar forming','60, last bar forming','1D, going on','60, replayed']
const witnesses = Object.fromEntries(Object.values(witnessedDifferences).flat().map(kind => [kind,'asked again']))
const report = (more={},...rest) => ({engine_sha256:hashes.engine,worker_sha256:hashes.worker,runtime_sha256:hashes.runtime,chrome:'159',witnesses,
  runs:[run(names[0],1292,more),...(rest.length?rest:[1,2,3,4].map(i => run(names[i],1292)))]})

test('a release takes the Rust engine only as it was compared',() => {
  const good = report({same:1275,both_failed:20,clock:['a','b'],fell_back:['c'],
    different:[...Array(14)].map((_,i) => ({script:'v'+i,kind:'extra-variable'})).concat({script:'w',kind:'loop-limit'})})
  assert.equal(browserEngineProblem(good,hashes),undefined)
  for (const name of ['engine','worker','runtime'])
    assert.match(browserEngineProblem(good,{...hashes,[name]:hash('another')}),new RegExp(name+'_sha256'))
  assert.match(browserEngineProblem(report({},run(names[1],1292)),hashes),/缺少「60/)
  assert.match(browserEngineProblem(report({scripts:900,same:900}),hashes),/只有 900/)
  assert.match(browserEngineProblem(report({same:1291}),hashes),/對不起來/)
  assert.match(browserEngineProblem(report({both_failed:600}),hashes),/都失敗/)
  assert.match(browserEngineProblem(report({same:1291,different:[{script:'x.pine',kind:'unexpected'}]}),hashes),/x\.pine/)
  assert.match(browserEngineProblem(report({same:1242,different:Array(50).fill({script:'x',kind:'extra-variable'})}),hashes),/太多/)
  assert.match(browserEngineProblem(report({same:1272,clock:Array(20).fill('t')}),hashes),/讀取時刻/)
  assert.match(browserEngineProblem(report({once:Array(9).fill({script:'x',detail:''})}),hashes),/重試/)
  assert.match(browserEngineProblem(report({},...[1,2].map(i => run(names[i],1292))),hashes),/缺少「1D, going on/)
  assert.match(browserEngineProblem(report({},...[1,2,3].map(i => run(names[i],1292))),hashes),/缺少「60, replayed/)
  assert.match(browserEngineProblem(report({fell_back:Array(40).fill('y')}),hashes),/改用原本的引擎/)
  assert.match(browserEngineProblem(report({corpus_sha256:''}),hashes),/不完整/)
})

test('where the JavaScript engine takes over on a chart that goes on, the report has to show it',() => {
  const at = '/update 1/model/series/9/points/12/value: JavaScript 5, Rust 89'
  // `kind` on the chart of that name, the others as they should be.
  const having = (name,kind,count=1,more={}) => (report({},...names.slice(1).map(n => run(n,1292,
    n === name ? {same:1292-count,different:[...Array(count)].map((_,i) => ({script:'w'+i+'.pine',kind,at,...more}))} : {}))))
  for (const [name,kinds] of Object.entries(witnessedDifferences)) for (const kind of kinds) {
    assert.equal(browserEngineProblem(having(name,kind,20),hashes),undefined)
    // Without the place, or what both said there, nobody can tell; and not without the way it was asked.
    for (const place of [undefined,'','/run/model/title: JavaScript a, Rust b','/update 1/model/title: JavaScript a'])
      assert.match(browserEngineProblem(having(name,kind,1,{at:place}),hashes),/w0\.pine/)
    assert.match(browserEngineProblem({...having(name,kind),witnesses:{}},hashes),/w0\.pine/)
    assert.match(browserEngineProblem(having(name,kind,60),hashes),/比預期多/)
    // A chart that stands has none of them.
    assert.match(browserEngineProblem(having('1D, last bar forming',kind),hashes),/w0\.pine/)
  }
  assert.match(browserEngineProblem(having('60, replayed','taken-over'),hashes),/w0\.pine/)
  assert.match(browserEngineProblem(having('1D, going on','kept-request'),hashes),/w0\.pine/)
  assert.match(browserEngineProblem(having('60, replayed','kept-request'),hashes),/w0\.pine/)
  // Those that are known do not count for the others.
  assert.match(browserEngineProblem(having('1D, going on','extra-variable',30),hashes),/太多/)
})

test('without a report there is no release',() => {
  const folder = mkdtempSync(join(tmpdir(),'pine-engine-'))
  try {
    const path = join(folder,'report.json')
    assert.throws(() => assertBrowserEngine(files,path),/沒有對照報告/)
    writeFileSync(path,JSON.stringify(report()))
    assertBrowserEngine(files,path)
    assert.throws(() => assertBrowserEngine({...files,engine:'changed'},path),/engine_sha256/)
  } finally { rmSync(folder,{recursive:true}) }
})
