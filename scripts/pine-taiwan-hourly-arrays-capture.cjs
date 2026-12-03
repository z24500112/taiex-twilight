const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {existsSync, readFileSync, writeFileSync} = require('node:fs')
const path = require('node:path')
const {gzipSync} = require('node:zlib')
const web = existsSync(path.join(__dirname,'../web/tests/browser/pine-logs.cjs')) ? '../web' : '..'
const {messagesFromCSV} = require(web+'/tests/browser/pine-logs.cjs')

const directory = process.argv[2]
assert.ok(directory, 'Supply the directory containing the December 3 native Pine Logs CSVs')
const periodRecords = process.argv.includes('--period-records')
const family = periodRecords ? 'period-records' : 'hourly-arrays'
const title = periodRecords ? 'TW v6 stock period records' : 'TW v6 hourly array inputs'
const prefix = periodRecords ? 'DU' : 'HA'
const root = path.join(__dirname,'../testdata'), stem = 'pine-tv-taiwan-'+family+'-20261203'
const sha = raw => createHash('sha256').update(raw).digest('hex')
const reference = file => ({file, sha256:sha(readFileSync(path.join(root,file)))})
const source = reference(stem+'.pine')
const text = readFileSync(path.join(root,source.file),'utf8').replaceAll('\r\n','\n').trimEnd()
const editorHash = [...text].reduce((hash,c) => Math.imul(hash ^ c.charCodeAt(0),16777619)>>>0,2166136261)
assert.equal(editorHash.toString(16),periodRecords?'df23e0d9':'5d096254','Source read back from the native editor')
const spec = {
  version:6, layout:'Pine 相容性驗證', url:'https://www.tradingview.com/chart/G09bibgs/',
  verificationStart:'2021-01-01', through:'2026-12-02', intradayStart:'2026-11-02', capturedOn:'2026-12-03',
  timezone:'Asia/Taipei', session:'regular', chartType:'Candles', chartAdjustment:'dividend adjustment off',
  currency:'TWD', barReplay:false, marketAtCapture:'open, delayed',
  source:{...source,editorSha256:sha(text),editorFnv1a:editorHash.toString(16)},
  siteInputs:reference('pine-site-taiwan-cross-market-fills-20261203-inputs.json.gz'), captures:[]
}
const uniqueFrames = ['1D','1W','1M','1','5','10','15','30','60']
const originals = {}, frames = [...uniqueFrames,...(periodRecords?['1W','1M','1D']:['1D'])]
for (const code of ['2330','00662','3321']) for (const [i,frame] of frames.entries()) {
  const symbol = 'TWSE_DLY:'+code, index = spec.captures.length
  const name = 'pine-logs-'+title+(index?' ('+index+')':'')+'.csv'
  const bytes = readFileSync(path.join(directory,name)), csv = bytes.toString('utf8'), hash = sha(bytes)
  assert.equal(sha(csv),hash,name)
  originals[hash] = csv
  const rows = messagesFromCSV(csv), metadata = rows.filter(s=>s.startsWith(prefix+'M6|'))
  assert.ok(metadata.length && rows.length>metadata.length,name)
  const peer = code==='2330' ? 'TWSE_DLY:00662' : 'TWSE_DLY:2330'
  for (const line of rows) {
    const [tag,ticker,tf] = line.split('|')
    assert.ok(tag===prefix+'6'||tag===prefix+'M6',name)
    assert.deepEqual([ticker,tf],[symbol,frame],name)
    if (tag===prefix+'M6') assert.deepEqual(line.split('|').slice(3,6),[spec.timezone,spec.session,peer],name)
  }
  spec.captures.push({name,sha256:hash,symbol,frame,peer,repeat:i>=uniqueFrames.length,records:rows.length,metadata:metadata.length})
}
const archive = gzipSync(JSON.stringify(originals),{level:9})
spec.exports = {file:stem+'-logs.json.gz',sha256:sha(archive)}
writeFileSync(path.join(root,spec.exports.file),archive)
writeFileSync(path.join(root,stem+'.json'),JSON.stringify(spec,null,2)+'\n')
console.log(spec.captures.length,'native exports;',Object.keys(originals).length,'distinct CSV files;',spec.exports.sha256)
