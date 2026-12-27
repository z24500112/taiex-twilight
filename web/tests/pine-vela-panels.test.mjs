import test from 'node:test'
import assert from 'node:assert/strict'
import {readdirSync,readFileSync} from 'node:fs'
import {pineVelaPanels} from '../pine-vela-panels-build.ts'

const folder=new URL('../node_modules/@luxalgo/vela/dist/',import.meta.url)

test('the data window has no time for a bar of a day or more',()=>{
  const plugin=pineVelaPanels(), changed=readdirSync(folder).filter(n=>/^chunk-.*\.js$/.test(n)).flatMap(name=>{
    const text=plugin.transform(readFileSync(new URL(name,folder),'utf8'),'C:/x/node_modules/@luxalgo/vela/dist/'+name)
    return text?[text]:[]
  })
  assert.equal(changed.length,2)
  // Of the bar: only where one is shorter than a day.
  const time=changed.map(text=>/return \{ date: parts\.date, time: (.+?), ohlc:/.exec(text)?.[1]).find(Boolean)
  const of=(barInterval,time_='09:05')=>Function('parts','return '+time).call({coords:{barInterval}},{time:time_})
  assert.equal(of(300_000),'09:05')
  assert.equal(of(86_400_000),'')
  assert.equal(of(7*86_400_000),'')
  // And of the window: no line for it.
  const body=changed.map(text=>/function dataWindowSections\(readout, i18n\) \{[\s\S]*?\n\}\n/.exec(text)?.[0]).find(Boolean)
  const sections=Function('textOf','TEXT6','EM_DASH',body+'return dataWindowSections')((_,m)=>m,new Proxy({},{get:(_,k)=>k}),'—')
  const lines=time=>sections({date:'2026-12-24',time,ohlc:null,groups:[]},null)[0].lines.map(l=>l.label)
  assert.deepEqual(lines('09:05'),['date','time'])
  assert.deepEqual(lines(''),['date'])
})
