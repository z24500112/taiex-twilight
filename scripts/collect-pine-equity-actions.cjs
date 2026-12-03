// Rebuild the bounded equity action register from the saved exchange responses.
// Pass the download directory to archive an updated set of the same reports.
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFileSync, writeFileSync } = require('node:fs')
const path = require('node:path')
const { gunzipSync, gzipSync } = require('node:zlib')

const root = path.resolve(__dirname, '..')
const archivePath = path.join(root, 'testdata/pine-official-taiwan-actions-20261124.json.gz')
const outputPath = path.join(root, 'internal/httpapi/pine_equity_actions.json')
const first = '2024-06-01', last = '2026-11-24'
const selected = {
  TWSE: ['1529', '2881', '2882', '3311', '3321'],
  TPEX: ['5468', '5904', '8084'],
}
const twse = 'https://www.twse.com.tw'
const tpex = 'https://www.tpex.org.tw/www/zh-tw/bulletin'
const windows = [['20240601', '20241231'], ['20250101', '20251231'], ['20260101', '20261124']]
const twseRange = 'startDate=20240601&endDate=20261124&response=json'
const tpexRange = 'startDate=2024%2F06%2F01&endDate=2026%2F11%2F24&response=json'
const twseEx = windows.map(([start, end]) => [
  `twse-ex-${start.slice(0, 4)}`,
  `${twse}/exchangeReport/TWT49U?startDate=${start}&endDate=${end}&response=json`,
])
const exchangeReports = [
  ...twseEx,
  ['twse-reduction-full', `${twse}/rwd/zh/reducation/TWTAUU?${twseRange}`],
  ['twse-par', `${twse}/rwd/zh/change/TWTB8U?${twseRange}`],
  ['tpex-ex-full', `${tpex}/exDailyQ?${tpexRange}`],
  ['tpex-reduction-all', `${tpex}/revivt?${tpexRange}`],
  ['tpex-par-all', `${tpex}/pvChgRslt?${tpexRange}`],
]
const cashDetails = {
  1529: ['20240725', '20250826', '20260721'],
  2881: ['20240719', '20250701', '20260701'],
  2882: ['20240701', '20250630', '20260630'],
  3311: ['20240710', '20250703', '20260702'],
}
const mirrored = new Set(['1529:20250826', '2881:20240719', '3311:20240710'])
const detailNames = { '1529:20240725': 'terms-wen24', '1529:20260721': 'terms-wen26' }
function cashDetailName(code, date) {
  return detailNames[`${code}:${date}`] ?? `cash-${mirrored.has(`${code}:${date}`) ? 'mirror-' : ''}${code}-${date}`
}
const details = Object.entries(cashDetails).flatMap(([code, dates]) => dates.map(date => {
  const host = mirrored.has(`${code}:${date}`) ? 'https://wwwc.twse.com.tw' : twse
  return [cashDetailName(code, date), `${host}/rwd/zh/exRight/TWT49UDetail?STK_NO=${code}&T1=${date}&response=json`]
}))
const actionDetails = [
  ['terms-fubon24', `${twse}/rwd/zh/exRight/TWT49UDetail?STK_NO=2881&T1=20240909&response=json`],
  ['terms-fubon25', `${twse}/rwd/zh/exRight/TWT49UDetail?STK_NO=2881&T1=20250925&response=json`],
  ['terms-ttm-rights', `${twse}/rwd/zh/exRight/TWT49UDetail?STK_NO=3321&T1=20251205&response=json`],
  ['terms-sun', `${twse}/rwd/zh/exRight/TWT49UDetail?STK_NO=3311&T1=20250619&response=json`],
  ['terms-ttm-reduction', `${twse}/rwd/zh/reducation/TWTAVUDetail?STK_NO=3321&FILE_DATE=20250905&response=json`],
]
const sources = [...exchangeReports, ...details, ...actionDetails]
const download = process.argv[2]
const archived = download
  ? Object.fromEntries(sources.map(([name, url]) => [name, { url, raw: readFileSync(path.join(download, `pine-action-official-${name}.json`), 'utf8') }]))
  : JSON.parse(gunzipSync(readFileSync(archivePath)))
const reports = Object.fromEntries(sources.map(([name, url]) => {
  assert.equal(archived[name]?.url, url, name)
  assert.ok(archived[name].raw.trimStart().startsWith('{'), `Expected JSON from ${name}`)
  const report = JSON.parse(archived[name].raw)
  assert.match(report.stat, /^ok$/i, name)
  return [name, report]
}))

function isoDay(value) {
  const match = /^(\d{2,3})(?:年|\/)?(\d{2})(?:月|\/)?(\d{2})日?$/.exec(value)
  assert.ok(match, value)
  const date = `${1911 + Number(match[1])}-${match[2]}-${match[3]}`
  assert.equal(new Date(date).toISOString().slice(0, 10), date)
  assert.ok(date >= first && date <= last, value)
  return date
}

function amount(value) {
  assert.match(value, /^[\d,.]+(?: 元／股)?$/)
  const parsed = Number(value.replace(/,| 元／股/g, ''))
  assert.ok(Number.isFinite(parsed) && parsed >= 0, value)
  return parsed
}

const symbols = Object.fromEntries(Object.entries(selected).flatMap(([exchange, codes]) => codes.map(code => [`${exchange}:${code}`, []])))
function add(exchange, rawDate, rawCode, kind, cash = 0, before = 0) {
  const date = isoDay(rawDate)
  const list = symbols[`${exchange}:${rawCode.trim()}`]
  if (!list) return
  assert.ok(!list.some(entry => entry.date === date), `${exchange}:${rawCode} ${date}`)
  list.push({ date, kind, ...(cash ? { cash, before } : {}) })
}

for (const [i, [name]] of twseEx.entries()) {
  const report = reports[name]
  assert.deepEqual([report.strDate, report.endDate], windows[i])
  assert.deepEqual(report.fields.slice(0, 7), ['資料日期', '股票代號', '股票名稱', '除權息前收盤價', '除權息參考價', '權值+息值', '權/息'])
  for (const [date, code, , before, , , kind] of report.data) {
    if (!selected.TWSE.includes(code)) continue
    const day = isoDay(date).replaceAll('-', '')
    const type = { '息': 'cash', '權': 'rights', '權息': 'mixed' }[kind]
    assert.ok(type, kind)
    let cash = 0
    if (type !== 'rights') {
      const detail = reports[cashDetailName(code, day)]
      assert.equal(detail.fields[2], '(每股配發現金股利)除息')
      assert.equal(detail.data.length, 1)
      assert.equal(detail.data[0][0].trim(), code)
      cash = amount(detail.data[0][2])
      assert.ok(cash > 0)
    }
    add('TWSE', date, code, type, cash, amount(before))
  }
}

const tp = name => {
  const report = reports[name]
  assert.equal(report.date, '20240601~20261124')
  assert.equal(report.tables.length, 1)
  const table = report.tables[0]
  assert.equal(table.totalCount, table.data.length)
  return table
}
const tpexEx = tp('tpex-ex-full')
assert.deepEqual(tpexEx.fields.slice(8, 14), ['權/息', '漲停價', '跌停價', '開始交易基準價', '減除股利參考價', '現金股利'])
for (const row of tpexEx.data) {
  if (!selected.TPEX.includes(row[1].trim())) continue
  const type = { '除息': 'cash', '除權': 'rights', '除權息': 'mixed' }[row[8]]
  assert.ok(type, row[8])
  add('TPEX', row[0], row[1], type, amount(row[13]), amount(row[3]))
}

const reduction = reports['twse-reduction-full'], par = reports['twse-par']
assert.deepEqual([reduction.strDate, reduction.endDate, par.params.startDate, par.params.endDate], ['20240601', '20261124', '20240601', '20261124'])
for (const [exchange, table] of [['TWSE', reduction], ['TWSE', par], ['TPEX', tp('tpex-reduction-all')], ['TPEX', tp('tpex-par-all')]]) {
  assert.equal(table.fields[0], '恢復買賣日期')
  for (const [date, code] of table.data) add(exchange, date, code, 'exchange')
}
for (const values of Object.values(symbols)) values.sort((a, b) => a.date.localeCompare(b.date))

if (download) writeFileSync(archivePath, gzipSync(JSON.stringify(archived), { level: 9 }))
const archive_sha256 = createHash('sha256').update(readFileSync(archivePath)).digest('hex')
writeFileSync(outputPath, JSON.stringify({ first, last, archive_sha256, symbols }, null, 2) + '\n')
console.log(Object.fromEntries(Object.entries(symbols).map(([symbol, values]) => [symbol, values.length])))
