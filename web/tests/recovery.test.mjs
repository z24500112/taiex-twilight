import test from 'node:test'
import assert from 'node:assert/strict'
import {recoveryTitle,recoveryDone} from '../src/recovery.ts'
test('recovery state is independent from resumed live quotes',()=>{
 assert.match(recoveryTitle([{state:'waiting_publication'}]),/等待盤後/)
 assert.match(recoveryTitle([{state:'complete'},{state:'source_missing'}]),/仍缺資料/)
 assert.match(recoveryTitle([{state:'complete'},{state:'recovering'}]),/補抓中/)
 assert.match(recoveryTitle([{state:'complete'}]),/已補齊/)
 assert.match(recoveryTitle([{state:'no_trades'}]),/無成交/)
 assert.equal(recoveryDone({state:'waiting_retry'}),false)
 assert.match(recoveryTitle([{state:'paused'}]),/暫停/)
})
