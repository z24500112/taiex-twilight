import {test} from 'node:test'
import assert from 'node:assert/strict'
import {shareReads} from '../src/pine-shared-read.ts'

test('reads under way are shared, finished and failed ones are read again', async () => {
  const asked = [], waiting = []
  const read = shareReads(path => {asked.push(path); return new Promise((resolve,reject) => waiting.push({resolve,reject}))})
  const [a,b,c] = [read('/prices/2330'),read('/prices/2330'),read('/prices/2317')]
  assert.deepEqual(asked,['/prices/2330','/prices/2317'])
  waiting[0].resolve({items:[1]}); waiting[1].resolve({items:[2]})
  const [x,y,z] = await Promise.all([a,b,c])
  assert.deepEqual([x,y,z],[{items:[1]},{items:[1]},{items:[2]}])
  assert.notEqual(x,y,'each reader has its own copy')
  const failed = read('/prices/2330'), same = read('/prices/2330')
  assert.equal(asked.length,3)
  waiting[2].reject(Error('no'))
  await assert.rejects(failed,/no/); await assert.rejects(same,/no/)
  void read('/prices/2330')
  assert.equal(asked.length,4)
})

test('the pages of candles are not copied, and a post is not shared', async () => {
  const answers = [{items:[]}], read = shareReads(async () => answers[0])
  const [a,b] = await Promise.all([read('/realtime/candles/2330?date=x'),read('/realtime/candles/2330?date=x')])
  assert.equal(a,b)
  let posts = 0
  const post = shareReads(async () => ++posts)
  await Promise.all([post('/x',{method:'POST'}),post('/x',{method:'POST'})])
  assert.equal(posts,2)
})
