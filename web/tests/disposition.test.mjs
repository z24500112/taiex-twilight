import {test} from 'node:test'
import assert from 'node:assert/strict'
import {clauseName, creditStatus, levelOf, levelRecord, measureText, nextDayText, nextKindText, optionText, periodText, rateText, signed} from '../src/disposition.ts'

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

test('a period names its year once, and a disposition next is a repeat within 29 business days', () => {
 assert.equal(periodText('2026-12-14', '2026-12-18'), '2026/12/14～12/18')
 assert.equal(periodText('2026-12-28', '2027-01-05'), '2026/12/28～2027/01/05')
 assert.equal(nextKindText(null), '若處置為第一次處置')
 assert.equal(nextKindText({announced_on: '2026-12-11', start: '2026-12-14', end: '2026-12-18', condition: '', repeat: false, repeat_next: true, repeat_until: '2027-01-21'}),
  '若處置為再次處置：全部預收款券（2027/01/21 前公告都算）')
 assert.equal(nextKindText({announced_on: '2026-11-23', start: '2026-11-24', end: '2026-11-30', condition: '', repeat: false, repeat_next: true, repeat_until: null}),
  '若處置為再次處置：全部預收款券')
})

test('the margin notes say what is stopped or limited the next business day', () => {
 const day = {date: '2026-12-11', known: true, eligible: true, stops: []}
 assert.deepEqual(creditStatus({...day, note: ' '}), {items: [], plain: '可融資、可融券', ahead: []})
 // TWSE: O and X stop both, ! stops trading.
 assert.deepEqual(creditStatus({...day, note: 'OX!'}).items.map(i => i.text), ['停止買賣', '停止融資', '停止融券'])
 // TPEx: the digits lower the margin ratio, the letters say why.
 const tpex = creditStatus({...day, note: '62     CD'})
 assert.deepEqual(tpex.items, [{text: '調降融資比率、提高融券保證金（成交量過度異常、監視第二次處置）', tone: 'limit'}])
 assert.deepEqual(creditStatus({...day, note: '@ '}).items, [{text: '融資分配', tone: 'limit'}])
 // A stop running the next day stops 融券; one ahead is listed.
 const stops = [{start: '2026-12-14', end: '2026-12-18', reason: '股東常會'}, {start: '2026-12-23', end: '2026-12-29', reason: '除息'}]
 const s = creditStatus({...day, note: '', stops}, '2026-12-14')
 assert.deepEqual(s.items, [{text: '停止融券（股東常會）', tone: 'stop'}])
 assert.deepEqual(s.ahead, ['2026/12/23～12/29 停止融券（除息），2026/12/23 為最後回補日'])
 // Without a record on the margin day the stock is not a margin security.
 assert.equal(creditStatus({known: true, eligible: false, note: '', stops: []}).plain, '非融資融券標的')
 assert.equal(creditStatus(null).plain, '沒有融資融券資料')
})

