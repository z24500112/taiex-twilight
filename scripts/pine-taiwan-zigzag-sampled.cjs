// Compare the site's sampled quotes with the minute bars in the third native ZigZag export.
// node scripts/pine-taiwan-zigzag-sampled.cjs reports/pine-taiwan-zigzag-sampled.json
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFileSync, writeFileSync} = require('node:fs')
const {join} = require('node:path')
const {gunzipSync} = require('node:zlib')
const {messagesFromCSV} = require('../web/tests/browser/pine-logs.cjs')

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const read = file => readFileSync(join(__dirname, '../testdata', file))
const nativeFile = 'pine-tv-taiwan-zigzag-revisions-20261126.json'
const sampleFile = 'pine-site-taiwan-zigzag-sampled-20261126.json.gz'
const native = JSON.parse(read(nativeFile))
const logs = gunzipSync(read(native.logs.file))
assert.equal(sha(logs), native.logs.csv_sha256)
const sampleBytes = read(sampleFile)
assert.equal(sha(sampleBytes), '947d63ff069b31b7858fcb4241e3dae4456d608a4dc93897d2a5d23c843e74b2')
const sample = JSON.parse(gunzipSync(sampleBytes))
assert.equal(native.symbol, 'TWSE_DLY:' + sample.symbol)
assert.equal(native.session, sample.session)
const fields = ['open', 'high', 'low', 'close', 'volume']
assert.deepEqual(sample.columns, ['date', 'time', ...fields, 'observations', 'missing'])

const parents = []
const minutes = new Map()
for (const message of messagesFromCSV(logs.toString('utf8'))) {
  const [tag, ...cells] = message.split('|')
  assert.equal(cells.length, 8)
  assert.ok(cells.every(value => value !== '' && Number.isFinite(Number(value))))
  const [time, end, ...values] = cells.map(Number)
  const reference = values.pop()
  const parent = parents.at(-1)
  if (tag === 'ZZ3BAR') {
    assert.ok(end > time && (!parent || time >= parent.end))
    parents.push({time, end, expected: reference, count: 0})
  } else {
    assert.equal(tag, 'ZZ3MIN')
    assert.equal(reference, parent.time)
    assert.ok(time >= parent.time && end <= parent.end && end - time === 60000)
    assert.ok(!minutes.has(time))
    minutes.set(time, values)
    parent.count++
  }
}
assert.equal(parents.length, native.logs.parents)
assert.equal(parents[0].time, native.first)
assert.equal(parents.at(-1).time, native.last)
assert.ok(parents.every(parent => parent.count === parent.expected))
assert.equal(minutes.size, native.logs.minutes)
const localDate = time => new Date(time + 8 * 3600000).toISOString().slice(0, 10)
const samples = new Map()
for (const [date, time, ...values] of sample.rows) {
  assert.ok(!samples.has(time) && sample.dates.includes(date))
  assert.equal(localDate(time), date)
  samples.set(time, {date, values: values.slice(0, 5), missing: values[6]})
}

const days = sample.dates.map(date => {
  const regularSamples = [...samples].filter(([, row]) => row.date === date)
  const nativeTimes = [...minutes.keys()].filter(time => localDate(time) === date)
  const inWindow = regularSamples.filter(([time]) => parents.some(parent => time >= parent.time && time < parent.end))
  const mismatches = Object.fromEntries(fields.map(field => [field, 0]))
  let complete = 0, missingQuote = 0, nativeOnly = 0
  for (const time of nativeTimes) {
    const row = samples.get(time)
    if (!row) {
      nativeOnly++
    } else if (row.missing || !row.values.every(Number.isFinite)) {
      missingQuote++
    } else {
      complete++
      const expected = minutes.get(time)
      fields.forEach((field, index) => { if (expected[index] !== row.values[index]) mismatches[field]++ })
    }
  }
  return {date, regularSamples: regularSamples.length, samplesInWindow: inWindow.length, nativeMinutes: nativeTimes.length,
    nativeOnly, sampleOnly: inWindow.filter(([time]) => !minutes.has(time)).length,
    jointIncomplete: missingQuote, jointComplete: complete, mismatches}
})
const report = {symbol: native.symbol, session: native.session, first: native.first, end: parents.at(-1).end,
  nativeFile, logs: native.logs.file, logs_sha256: sha(logs), sampleFile, sample_sha256: sha(sampleBytes), days}
const output = JSON.stringify(report, null, 2) + '\n'
if (process.argv[2]) writeFileSync(process.argv[2], output)
else process.stdout.write(output)
