// Verify same-issuer terms in the archived TWSE responses and rebuild the share notices.
// Pass the download directory to replace the raw exchange archive.
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFileSync, writeFileSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { gunzipSync, gzipSync } = require('node:zlib')
const { messagesFromCSV } = require('../web/tests/browser/pine-logs.cjs')

const root = resolve(__dirname, '..')
const data = join(root, 'testdata')
const archiveFile = join(data, 'pine-official-taiwan-3321-capital-20261124.json.gz')
const symbol = 'TWSE:3321'
const first = '2021-08-02', last = '2024-05-31'
const twse = 'https://www.twse.com.tw'
const asRange = (from, to) => `startDate=${from}&endDate=${to}&response=json`
const windows = [['20210802', '20211231'], ['20220101', '20221231'], ['20230101', '20231231'], ['20240101', '20240531']]
const exRight = (start, end) => `${twse}/exchangeReport/TWT49U?${asRange(start, end)}`
const detail = date => `${twse}/rwd/zh/exRight/TWT49UDetail?STK_NO=3321&T1=${date}&response=json`
const included = ['twse-ex-2021', 'twse-ex-2022', 'twse-ex-2023', 'twse-ex-2024-early']
const sources = {
  ...Object.fromEntries(included.map((name, i) => [name, exRight(...windows[i])])),
  'twse-reduction': `${twse}/rwd/zh/reducation/TWTAUU?${asRange('20210802', '20240531')}`,
  'twse-par': `${twse}/rwd/zh/change/TWTB8U?${asRange('20210802', '20240531')}`,
  'twse-3321-loss-detail-2023': `${twse}/rwd/zh/reducation/TWTAVUDetail?STK_NO=3321&FILE_DATE=20230822&response=json`,
  'twse-3321-rights-detail-2023': detail('20231128'),
  'twse-3321-rights-registry-2020': exRight('20201124', '20201124'),
  'twse-3321-rights-detail-2020': detail('20201124'),
}
const sha = value => createHash('sha256').update(value).digest('hex')
const issuerRows = report => report.data.filter(row => row[1].trim() === '3321')
const number = value => Number(value.replace(/[, ]|元[／/]股|股/g, ''))
const website = (action, date) => `${twse}/zh/announcement/${action}-detail.html?3321,${date}`
const fromRoC = text => {
  const [year, month, day] = text.match(/\d+/g)
  return `${1911 + Number(year)}-${month}-${day}`
}

function verifiedRatios() {
  const fixture = JSON.parse(readFileSync(join(data, 'pine-tv-taiwan-3321-capital-20261124.json')))
  const capture = fixture.history.captures.find(item => item.code === '2330')
  const raw = gunzipSync(readFileSync(join(data, capture.file)))
  assert.equal(sha(raw), capture.csv_sha256)
  const observations = new Map()
  for (const row of messagesFromCSV(raw.toString())) {
    const [tag, main, tf, local, , values] = row.split('~')
    assert.deepEqual([tag, main, tf], ['TW3321HISTORY', 'TWSE_DLY:2330', '1D'])
    const [numerator, , denominator] = values.split(',').map(Number)
    if (numerator > 0 && denominator > 0) observations.set(new Date(Number(local) + 28_800_000).toISOString().slice(0, 10), [numerator, denominator])
  }
  return observations
}

function readCapitalHistory(download) {
  const archived = download ? Object.fromEntries(Object.entries(sources).map(([name, url]) => {
    const rawName = name === 'twse-3321-loss-detail-2023' ? 'pine-twse-3321-old-reduction-detail.json' : `pine-3321-early-official-${name}.json`
    return [name, { url, raw: readFileSync(join(download, rawName), 'utf8') }]
  })) : JSON.parse(gunzipSync(readFileSync(archiveFile)))
  const reports = Object.fromEntries(Object.entries(sources).map(([name, url]) => {
    const entry = archived[name]
    assert.equal(entry.url, url)
    const report = JSON.parse(entry.raw)
    assert.match(report.stat, /^ok$/i)
    return [name, report]
  }))
  const rights = included.flatMap((name, i) => {
    const report = reports[name]
    assert.deepEqual([report.strDate, report.endDate], windows[i])
    assert.deepEqual(report.fields.slice(0, 7), ['資料日期', '股票代號', '股票名稱', '除權息前收盤價', '除權息參考價', '權值+息值', '權/息'])
    assert.ok(report.data.length > 100)
    return issuerRows(report)
  })
  assert.equal(rights.length, 1)
  assert.deepEqual([rights[0][0], rights[0][6], rights[0][11]], ['112年11月28日', '權', '3321,20231128'])
  const par = reports['twse-par'], reductions = reports['twse-reduction']
  for (const report of [par, reductions]) {
    assert.deepEqual([report.fields[0], report.fields[1]], ['恢復買賣日期', '股票代號'])
    assert.deepEqual([report.strDate ?? report.params?.startDate, report.endDate ?? report.params?.endDate], ['20210802', '20240531'])
    assert.ok(report.data.length > 0)
  }
  assert.deepEqual(issuerRows(par), [])
  const resumption = issuerRows(reductions)
  assert.equal(resumption.length, 1)
  assert.deepEqual([resumption[0][0], resumption[0][9], resumption[0][10]], ['112/08/31', '彌補虧損', '3321  ,20230822'])
  const loss = reports['twse-3321-loss-detail-2023']
  assert.equal(loss.fields[3], '每壹仟股換發新股票：')
  assert.equal(loss.data.length, 1)
  const [issuer, , suspension, retained, refund, cash, paid] = loss.data[0]
  assert.deepEqual([issuer.trim(), suspension, number(refund), number(cash), number(paid)], ['3321', '112/08/24', 0, 0, 0])
  const retainedPerThousand = number(retained)

  const observed = verifiedRatios()
  const makeRatio = (when, thousandths) => {
    const [numerator, denominator] = observed.get(when)
    assert.equal(numerator * 1000, Math.floor(thousandths) * denominator, when)
    return { split_numerator: numerator, split_denominator: denominator, split_source: 'testdata/pine-tv-taiwan-3321-capital-20261124.json' }
  }
  function paidNotice(key, reg) {
    const report = reports[`twse-3321-rights-detail-${key}`]
    assert.equal(report.fields[11], '按股東持股比例每千股認購')
    assert.equal(report.data.length, 1)
    const row = report.data[0]
    assert.deepEqual([row[0].trim(), number(row[2]), number(row[4]), number(row[5]), reg[6]], ['3321', 0, 0, 0, '權'])
    assert.equal(number(row[6]), number(row[8]) + number(row[9]) + number(row[10]))
    const date = fromRoC(reg[0]), issue_price = number(row[7]), paid_per_thousand = number(row[11]), before_close = number(reg[3])
    const portion = paid_per_thousand / 1000
    const factor = (before_close + portion * issue_price) / ((1 + portion) * before_close)
    return { symbol, date, published: date, paid_per_thousand, issue_price, before_close, ...makeRatio(date, 1000 / factor),
      source: website('ex-right/twt49u', date.replaceAll('-', '')) }
  }
  const oldRegister = reports['twse-3321-rights-registry-2020']
  assert.deepEqual([oldRegister.strDate, oldRegister.endDate], ['20201124', '20201124'])
  assert.equal(issuerRows(oldRegister).length, 1)
  const reduction = {
    symbol, date: fromRoC(resumption[0][0]), observed: fromRoC(suspension), published: '2023-08-22', retained_per_thousand: retainedPerThousand,
    ...makeRatio(fromRoC(suspension), retainedPerThousand), source: website('reduction/twtavu', '20230822'),
  }
  const shareNotices = [paidNotice('2020', issuerRows(oldRegister)[0]), reduction, paidNotice('2023', rights[0])]
  if (download) writeFileSync(archiveFile, gzipSync(JSON.stringify(archived), { level: 9 }))
  return { symbol, first, last, archive_sha256: sha(readFileSync(archiveFile)), shareNotices,
    actions: [{ date: reduction.date, kind: 'exchange' }, { date: shareNotices[2].date, kind: 'rights' }] }
}

if (require.main === module) {
  const history = readCapitalHistory(process.argv[2])
  const terms = join(root, 'internal/httpapi/pine_share_dividends.json')
  const notices = JSON.parse(readFileSync(terms))
  const dates = new Set(history.shareNotices.map(notice => notice.date))
  const rows = notices.filter(notice => notice.symbol !== history.symbol || !dates.has(notice.date))
  const i = rows.findIndex(notice => notice.symbol === history.symbol)
  assert.ok(i > 0, 'The established 2025 issuer terms must be present')
  rows.splice(i, 0, ...history.shareNotices)
  writeFileSync(terms, JSON.stringify(rows, null, 2) + '\n')
  console.log({ symbol: history.symbol, first: history.first, archive_sha256: history.archive_sha256, actions: history.actions })
}

module.exports = { readCapitalHistory }
