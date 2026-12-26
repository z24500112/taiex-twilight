import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {decodeLine, encodeLine, rustEngine, rustEngines} from '../src/pine-rust-engine.ts'

// A program in the engine's place: it answers each line by what it says.
const program = `
const {createInterface}=require('node:readline')
createInterface({input:process.stdin}).on('line',line=>{
  const m=JSON.parse(line)
  if(m.kind==='echo'){const text=JSON.stringify(m)+'\\n';process.stdout.write(text.slice(0,9));setTimeout(()=>process.stdout.write(text.slice(9)+'\\n'),20)}
  if(m.kind==='env')process.stdout.write(JSON.stringify({kind:'env',value:process.env.PINE_TEST_SECRET??null})+'\\n')
  if(m.kind==='noise')process.stdout.write('not json\\n')
  if(m.kind==='count')process.stdout.write(JSON.stringify({kind:'count',pid:process.pid})+'\\n')
  if(m.kind==='end')process.exit(3)
})`
function start(t) {
  const dir = mkdtempSync(join(tmpdir(),'pine-rust-')), file = join(dir,'engine.cjs')
  writeFileSync(file,program)
  const engine = rustEngine(process.execPath,[file]), seen = [], errors = []
  let wake = () => {}
  engine.on('message',m => { seen.push(m); wake() })
  engine.on('error',e => { errors.push(e.message); wake() })
  t.after(() => { engine.terminate(); setTimeout(() => rmSync(dir,{recursive:true,force:true}),200) })
  return {engine,seen,errors,next: () => new Promise((resolve,reject) => {
    const timer = setTimeout(() => reject(Error('no answer')),10_000)
    wake = () => { clearTimeout(timer); resolve() }
  })}
}

test('numbers JSON cannot hold and undefined elements survive the line', () => {
  const message = {a:NaN,b:Infinity,c:-Infinity,d:-0,e:[1,undefined,null],f:'文字\n第二行',g:undefined}
  const line = encodeLine(message)
  assert.equal(line.indexOf('\n'),line.length-1)
  assert.deepEqual(decodeLine(line),{a:NaN,b:Infinity,c:-Infinity,d:-0,e:[1,undefined,null],f:'文字\n第二行'})
})

test('the engine speaks the worker\'s messages, without the environment', async t => {
  process.env.PINE_TEST_SECRET = 'secret'
  t.after(() => { delete process.env.PINE_TEST_SECRET })
  const {engine,seen,errors,next} = start(t)
  let answered = next()
  engine.postMessage({kind:'echo',value:[NaN,-0,'帶量主攻']})
  await answered
  assert.deepEqual(seen,[{kind:'echo',value:[NaN,-0,'帶量主攻']}])
  answered = next()
  engine.postMessage({kind:'env'})
  await answered
  assert.deepEqual(seen[1],{kind:'env',value:null})
  assert.deepEqual(errors,[])
})

test('an engine that ends or writes something else is an error, once', async t => {
  for (const kind of ['end','noise']) {
    const {engine,seen,errors,next} = start(t)
    const answered = next()
    engine.postMessage({kind})
    await answered
    await new Promise(resolve => setTimeout(resolve,150))
    assert.equal(errors.length,1)
    assert.match(errors[0],kind==='end' ? /意外結束（代碼 3）/ : /格式異常/)
    assert.deepEqual(seen,[])
  }
})

test('an engine that is given up reports nothing more', async t => {
  const {engine,errors} = start(t)
  engine.terminate()
  await new Promise(resolve => setTimeout(resolve,150))
  assert.deepEqual(errors,[])
})

test('a process that ended well takes the next stock, any other is replaced', async t => {
  const dir = mkdtempSync(join(tmpdir(),'pine-rust-')), file = join(dir,'engine.cjs')
  writeFileSync(file,program)
  const engines = rustEngines(process.execPath,[file],3), started = []
  t.after(() => { for (const engine of started) engine.terminate(); setTimeout(() => rmSync(dir,{recursive:true,force:true}),200) })
  const stock = async (clean, after = () => {}) => {
    const engine = engines.take()
    started.push(engine)
    const heard = []
    const pid = await new Promise((resolve,reject) => {
      engine.on('error',reject)
      engine.on('message',m => { heard.push(m); resolve(m.pid) })
      engine.postMessage({kind:'count'})
    })
    assert.equal(heard.length,1)
    await after(engine)
    engines.give(engine,clean)
    return pid
  }
  const first = await stock(true)
  assert.equal(await stock(true),first)
  // The third stock is its last.
  assert.equal(await stock(true),first)
  const second = await stock(false)
  assert.notEqual(second,first)
  const third = await stock(true)
  assert.notEqual(third,second)
  // One that ends while nobody uses it is not handed out.
  const fourth = await stock(true,engine => { engine.postMessage({kind:'end'}); return new Promise(resolve => setTimeout(resolve,300)) })
  assert.equal(fourth,third)
  assert.notEqual(await stock(true),third)
})
