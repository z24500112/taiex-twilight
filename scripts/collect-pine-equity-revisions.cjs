// Validate the public records used for Pine's corporate-action revisions.
// Pass a directory of downloaded TPEx reports to refresh the archived inputs.
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFileSync, writeFileSync } = require('node:fs')
const { resolve, join } = require('node:path')
const { gunzipSync, gzipSync } = require('node:zlib')
const { messagesFromCSV } = require('../web/tests/browser/pine-logs.cjs')
const { readCapitalHistory } = require('./collect-pine-3321-capital.cjs')

const root = resolve(__dirname, '..')
const input = join(root, 'testdata/pine-official-taiwan-action-revisions-20261124.json.gz')
const query = 'startDate=2021%2F08%2F02&endDate=2024%2F05%2F31&response=json'
const reports = { ex: 'exDailyQ', par: 'pvChgRslt', reduction: 'revivt' }
const urls = Object.fromEntries(Object.entries(reports).map(([name, endpoint]) => [name, `https://www.tpex.org.tw/www/zh-tw/bulletin/${endpoint}?${query}`]))
const downloadDirectory = process.argv[2]
const oldFilingURLs = {
  '2022-09-07': 'https://www.twse.com.tw/rwd/zh/exRight/TWT49UDetail?STK_NO=1529&T1=20220907&response=json',
  '2023-07-27': 'https://wwwc.twse.com.tw/rwd/zh/exRight/TWT49UDetail?STK_NO=1529&T1=20230727&response=json',
}
const saved = downloadDirectory ? undefined : JSON.parse(gunzipSync(readFileSync(input)))
const downloaded = downloadDirectory
  ? Object.fromEntries(Object.entries(urls).map(([name, url]) => [name, { url, raw: readFileSync(join(downloadDirectory, `pine-tpex-prior-${name}-20261124.json`), 'utf8') }]))
  : saved.reports
const olderFilings = downloadDirectory
  ? Object.fromEntries(Object.entries(oldFilingURLs).map(([date, url]) => [date, { url, raw: readFileSync(join(downloadDirectory, `pine-wen-detail-${date.replaceAll('-', '')}.json`), 'utf8') }]))
  : saved.olderFilings

const mops = {
  url: 'https://mops.twse.com.tw/mops/#/web/t05st01',
  source: '歷史重大訊息 · 8084 · 民國115年9月24日',
  row: ['8084', '巨虹', '115/09/24', '20:53:23', '公告本公司接獲金融監督管理委員會\r\n核准撤銷115年現金增資發行普通股案'],
}
const marketClosure = 'https://www.twse.com.tw/staticFiles/news/news/tsecnews/8a8216d6906d4d340190e4a4ef640174.pdf'

for (const [name, url] of Object.entries(urls)) {
  const entry = downloaded[name]
  assert.equal(entry.url, url)
  const report = JSON.parse(entry.raw)
  assert.equal(report.stat, 'ok')
  assert.equal(report.date, '20210802~20240531')
  assert.equal(report.tables.length, 1)
  const table = report.tables[0]
  assert.equal(table.totalCount, table.data.length)
  assert.ok(['代號', '證券代號', '股票代號'].includes(table.fields[1]), table.fields[1])
  assert.ok(!table.data.some(row => row[1].trim() === '8084'), name)
}

const prior = JSON.parse(readFileSync(join(root, 'internal/httpapi/pine_equity_actions.json')))
assert.equal(prior.first, '2024-06-01')
assert.equal(prior.last, '2026-11-24')
assert.deepEqual(prior.symbols['TPEX:8084'], [{ date: '2026-08-26', kind: 'rights' }])

const nativeIndex = JSON.parse(readFileSync(join(root, 'testdata/pine-tv-taiwan-self-actions-20261124.json')))
const capture = nativeIndex.captures.find(entry => entry.id === '1529-1D-v6-history')
const raw = gunzipSync(readFileSync(join(root, 'testdata', capture.file)))
assert.equal(createHash('sha256').update(raw).digest('hex'), capture.csv_sha256)
const observed = new Map()
for (const message of messagesFromCSV(raw.toString()).slice(0, -1)) {
  const cells = message.split('~')
  const time = Number(cells[1].split(',')[0])
  const [, , numerator, denominator, , gross] = cells[8].split(',').map(Number)
  if (Number.isFinite(gross)) observed.set(new Date(time + 28_800_000).toISOString().slice(0, 10), { numerator, denominator, gross })
}

const reports2024 = JSON.parse(gunzipSync(readFileSync(join(root, 'testdata/pine-official-taiwan-actions-20261124.json.gz'))))
const site = JSON.parse(gunzipSync(readFileSync(join(root, 'testdata/pine-site-taiwan-share-actions-20261124.json.gz'))))
const policies = site.records.filter(row => row.symbol === '1529' && row.dataset === 'TaiwanStockDividend')
const equityFilings = [
  ...Object.keys(oldFilingURLs).map(day => [day, day, olderFilings[day]]),
  ['2024-07-25', '2024-07-26', reports2024['terms-wen24']],
  ['2025-08-26', '2025-08-26', reports2024['cash-mirror-1529-20250826']],
  ['2026-07-21', '2026-07-21', reports2024['terms-wen26']],
]
assert.equal(observed.size, equityFilings.length)
const payouts = equityFilings.map(([scheduled, date, source]) => {
  if (oldFilingURLs[scheduled]) assert.equal(source.url, oldFilingURLs[scheduled])
  const filing = JSON.parse(source.raw)
  assert.equal(filing.stat, 'ok')
  assert.equal(filing.fields[2], '(每股配發現金股利)除息')
  assert.equal(filing.data.length, 1)
  assert.equal(filing.data[0][0].trim(), '1529')
  const cash = Number(/^([0-9.]+) 元／股$/.exec(filing.data[0][2])[1])
  const policy = policies.find(row => row.payload.CashExDividendTradingDate === scheduled)?.payload
  const components = policy ? [policy.CashEarningsDistribution, policy.CashStatutorySurplus] : [cash]
  assert.ok(components.every(value => Number.isFinite(value) && value >= 0))
  assert.ok(Math.abs(components.reduce((x, y) => x + y, 0) - cash) < 1e-12)
  const gross = components.map(Math.fround).reduce((x, y) => x + y, 0)
  const native = observed.get(date)
  assert.ok(native && Math.abs(native.gross - gross) < 1e-9)
  return { symbol: 'TWSE:1529', scheduled, date, published: policy?.AnnouncementDate ?? scheduled, gross, components, source: source.url,
    ...(Number.isFinite(native.numerator) ? { split_numerator: native.numerator, split_denominator: native.denominator } : {}),
    ...(scheduled === date ? {} : { deferred_source: marketClosure }) }
})
if (downloadDirectory) writeFileSync(input, gzipSync(JSON.stringify({ reports: downloaded, olderFilings, mops, marketClosure }), { level: 9 }))
const archive = JSON.parse(gunzipSync(readFileSync(input)))
assert.deepEqual(archive.mops, mops)
assert.equal(archive.marketClosure, marketClosure)
const archive_sha256 = createHash('sha256').update(readFileSync(input)).digest('hex')
const capital = readCapitalHistory()
assert.equal(new Date(Date.parse(capital.last) + 86_400_000).toISOString().slice(0, 10), prior.first)
const result = {
  archive_sha256,
  history_from: { 'TPEX:8084': '2021-08-02', [capital.symbol]: capital.first },
  history_archives: { [capital.symbol]: capital.archive_sha256 },
  historical_actions: { [capital.symbol]: capital.actions },
  cancelled: [{ symbol: 'TPEX:8084', date: '2026-08-26', announced_at: '2026-09-24T20:53:23+08:00', source: mops.url }],
  payouts,
}
writeFileSync(join(root, 'internal/httpapi/pine_equity_revisions.json'), JSON.stringify(result, null, 2) + '\n')
console.log({ archive_sha256, history_from: result.history_from, payouts: payouts.length })
