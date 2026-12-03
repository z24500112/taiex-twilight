const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {existsSync, readFileSync, writeFileSync} = require('node:fs')
const path = require('node:path')
const {gzipSync} = require('node:zlib')
const web = existsSync(path.join(__dirname,'../web/tests/browser/pine-logs.cjs')) ? '../web' : '..'
const {messagesFromCSV} = require(web+'/tests/browser/pine-logs.cjs')
const {parseTrades} = require(web+'/scripts/pine-trade-ledger.mjs')

const directory = process.argv[2]
assert.ok(directory, 'Supply the directory of the December 3 browser downloads')
const root = path.join(__dirname, '../testdata')
const stem = 'pine-tv-taiwan-cross-market-fills-20261203'
const sha = raw => createHash('sha256').update(raw).digest('hex')
const read = name => readFileSync(path.join(root, name))
const reference = file => ({file, sha256: sha(read(file))})
const json = file => JSON.parse(read(file))
const sources = {
  halts: ['Pine Taiwan Halt Comparison 6', 'pine-tv-taiwan-halts-20261124.json', record => record.sources['6']],
  warmup: ['Pine Taiwan W-M warmup v6', 'pine-tv-taiwan-weekly-monthly-20261124.json', record => record.warmup[0].program],
  strategy: ['Pine Taiwan Tick Slippage 6', 'pine-tv-taiwan-price-grid-20261124.json', record => record.sources['strategy-v6']],
}
const allowed = {halts: ['TWHP', 'TWHL', 'TWHMETA', 'TWHLAST'], warmup: ['TWM6', 'TWMMETA6'], strategy: ['TWTS', 'TWTSMETA']}
const spec = {
  version: 6, layout: 'Pine 相容性驗證', url: 'https://www.tradingview.com/chart/G09bibgs/',
  verificationStart: '2021-01-01', through: '2026-12-02', capturedOn: '2026-12-03', timezone: 'Asia/Taipei',
  session: 'regular', currency: 'TWD', chartType: 'Candles', chartAdjustment: 'dividend adjustment off',
  barReplay: false, marketAtCapture: 'open, delayed', sources: {},
  collection: 'Already installed chart studies recalculated on symbol and timeframe changes. Titles and native records link to the archived programs. The editor source was not recaptured in this session.',
  siteInputs: reference('pine-site-taiwan-cross-market-fills-20261203-inputs.json.gz'),
  preciseHosts: reference('pine-tv-taiwan-color-channels-20261203.json'),
  captures: [],
}
for (const [key, [title, nativeManifest, program]] of Object.entries(sources)) {
  const {file, sha256} = program(json(nativeManifest))
  const text = read(file).toString('utf8')
  assert.equal(sha(text.replaceAll('\r\n', '\n').trimEnd()), sha256)
  assert.ok(text.startsWith('//@version=6'))
  spec.sources[key] = {title, ...reference(file), priorEditorSha256: sha256, nativeManifest: reference(nativeManifest)}
}

const originals = {}
function download(prefix, index) {
  const name = prefix + (index ? ' (' + index + ')' : '') + '.csv'
  const raw = readFileSync(path.join(directory, name))
  const sha256 = sha(raw), csv = raw.toString('utf8')
  assert.equal(sha(csv), sha256, name)
  originals[sha256] = csv
  return {name, sha256}
}
const frames = ['1D', '1W', '1M', '1', '5', '10', '15', '30', '60', '1D']
for (const [stock, code] of ['2330', '3321'].entries()) {
  const symbol = 'TWSE_DLY:' + code
  for (const [i, frame] of frames.entries()) {
    const capture = {symbol, frame, repeat: i === frames.length - 1, logs: {}}
    for (const [key, {title}] of Object.entries(spec.sources)) {
      const ref = download('pine-logs-' + title, stock * frames.length + i)
      const messages = messagesFromCSV(originals[ref.sha256]), tags = {}
      for (const message of messages) {
        const [tag, ticker, timeframe] = message.split('|')
        assert.ok(allowed[key].includes(tag), ref.name + ' ' + tag)
        if (tag.includes('META')) assert.deepEqual([ticker, timeframe], [symbol, frame], ref.name)
        tags[tag] = (tags[tag] ?? 0) + 1
      }
      if (key !== 'strategy') assert.ok(tags[allowed[key].find(tag => tag.includes('META'))] > 0, ref.name)
      capture.logs[key] = {...ref, records: messages.length, tags}
    }
    const ledger = download('Pine_Taiwan_Tick_Slippage_6_TWSE_' + code + '_2026-12-03', i)
    capture.trades = {...ledger, entries: parseTrades(originals[ledger.sha256], /^\d+$/.test(frame) ? 'minute' : 'day').length}
    spec.captures.push(capture)
  }
}
const bytes = gzipSync(JSON.stringify(originals), {level: 9})
spec.exports = {file: stem+'-exports.json.gz', sha256: sha(bytes)}
writeFileSync(path.join(root, spec.exports.file), bytes)
writeFileSync(path.join(root, stem+'.json'), JSON.stringify(spec, null, 2)+'\n')
console.log(spec.captures.length * 4, 'native exports;', Object.keys(originals).length, 'distinct files;', spec.exports.sha256)
