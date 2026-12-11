import {test} from 'node:test'
import assert from 'node:assert/strict'
import {clauseName, levelOf, levelRecord, measureText, nextDayText, optionText, rateText, signed} from '../src/disposition.ts'

test('the next day is worded by which way and how far the close has to go', () => {
 // 力特 on 12/10: a fall of up to 3.66% still announced 第一款.
 assert.equal(nextDayText({clause: 1, up: true, price: 23.7, percent: -3.66, reachable: true, counts: true}), '收盤不低於 23.70 元（跌幅在 3.66% 以內）就會再列第一款')
 assert.equal(nextDayText({clause: 1, up: true, price: 40.1, percent: 4.2, reachable: true, counts: true}), '收盤達 40.10 元以上（漲 4.20%）就會再列第一款')
 assert.equal(nextDayText({clause: 7, up: false, price: 18, percent: 1.5, reachable: true, counts: true}), '收盤不高於 18.00 元（漲幅在 1.50% 以內）就會再列第七款')
 assert.equal(nextDayText({clause: 1, up: false, price: 9.5, percent: -8.2, reachable: true, counts: true}), '收盤在 9.50 元以下（跌 8.20%）就會再列第一款')
 assert.equal(nextDayText(null), '明天的漲跌停內沒有會計入的情形')
 assert.equal(clauseName(13), '第十三款')
})

test('each option says its other condition and why it cannot count', () => {
 assert.equal(optionText({clause: 3, up: true, price: 29.55, percent: 20.12, reachable: false, lots: 5000, counts: true}),
  '第三款：收盤達 29.55 元以上（漲 20.12%），且成交量 5,000 張以上（超過漲跌停，明天不可能）')
 assert.equal(optionText({clause: 4, up: true, price: 25, percent: 1.6, reachable: true, lots: 13600, counts: false}),
  '第四款：收盤達 25.00 元以上（漲 1.60%），且成交量 13,600 張以上（這條路線只認第一款）')
 assert.equal(optionText({clause: 7, up: true, price: 25, percent: 1.6, reachable: true, met: false, counts: true}),
  '第七款：收盤達 25.00 元以上（漲 1.60%），券資比條件不符合（明天不可能）')
 assert.equal(optionText({clause: 2, window: 90, up: true, price: 45.55, percent: 85.16, reachable: false, counts: true}),
  '第二款（90 日起迄）：收盤達 45.55 元以上（漲 85.16%）（超過漲跌停，明天不可能）')
})

test('measures, records and signed figures', () => {
 assert.equal(measureText(2, 'partial'), '約每 2 分鐘撮合，單筆 10 張或當日累計 30 張以上預收款券')
 assert.equal(measureText(10, 'all'), '約每 10 分鐘撮合，全部預收款券')
 assert.equal(measureText(0, ''), '人工管制撮合')
 assert.equal(levelRecord(214, 131), '過去 214 次，隔天處置 131 次（61%）')
 assert.equal(levelRecord(0, 0), '尚無歷史紀錄')
 assert.equal(signed(-1234, ' 張'), '−1,234 張')
 assert.equal(signed(0.5, '%'), '+0.5%')
 assert.equal(signed(null), '—')
})

test("a version's record reads hits over cases by level", () => {
 const list = [{level: '高', cases: 4, hits: 3}, {level: '低', cases: 0, hits: 0}]
 assert.equal(rateText(levelOf(list, '高')), '3／4（75%）')
 assert.equal(rateText(levelOf(list, '中')), '—')
 assert.equal(rateText(levelOf(list, '低')), '—')
 assert.equal(rateText({level: '高', cases: 2563, hits: 1815}), '1,815／2,563（71%）')
})
