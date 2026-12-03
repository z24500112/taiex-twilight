// Derive the event-free extension of the TWSE register from three exchange reports.
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFileSync,writeFileSync} = require('node:fs')
const {join} = require('node:path')
const {gzipSync,gunzipSync} = require('node:zlib')

const root = join(__dirname,'..'), data = join(root,'testdata'), api = join(root,'internal','httpapi')
const archive = 'pine-official-taiwan-equity-followup-20261202.json.gz'
const output = join(api,'pine_equity_action_followup.json')
const tables = {rights:'/exchangeReport/TWT49U',reductions:'/rwd/zh/reducation/TWTAUU',par:'/rwd/zh/change/TWTB8U'}
const start = '20260101', end = '20261202', through = '2026-12-02'
const url = path => 'https://www.twse.com.tw'+path+'?startDate='+start+'&endDate='+end+'&response=json'
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

function followup(raw, prior) {
  assert.equal(prior.last,'2026-11-24')
  const symbols = new Set(Object.keys(prior.symbols).filter(s=>s.startsWith('TWSE:')))
  for(const [table,path] of Object.entries(tables)){
    const record = raw[table]
    assert.equal(record.url,url(path))
    const r = JSON.parse(record.raw)
    assert.deepEqual([r.stat.toLowerCase(),r.strDate??r.params?.startDate,r.endDate??r.params?.endDate],['ok',start,end])
    assert.deepEqual(r.fields.slice(0,2),[table==='rights'?'資料日期':'恢復買賣日期','股票代號'])
    assert.ok(r.data.length>0 && (r.total===undefined || r.total===r.data.length))
    for(const [stamp,code] of r.data){
      const match=/^(\d{3})(?:年|\/)(\d{2})(?:月|\/)(\d{2})日?$/.exec(stamp)
      assert.ok(match,stamp)
      const date=(1911+Number(match[1]))+'-'+match[2]+'-'+match[3]
      assert.ok(date>='2026-01-01' && date<=through,date)
      if(date>prior.last)symbols.delete('TWSE:'+code.trim())
    }
  }
  return {after:prior.last,through,symbols:[...symbols].sort()}
}

const prior = JSON.parse(readFileSync(join(api,'pine_equity_actions.json')))
const dir = process.argv[2]
const bytes = dir ? gzipSync(JSON.stringify(Object.fromEntries(Object.entries(tables).map(([key,path])=>
  [key,{url:url(path),raw:readFileSync(join(dir,'closed-official-'+key+'.json'),'utf8')}]))),{level:9}) :
  readFileSync(join(data,archive))
const record = {...followup(JSON.parse(gunzipSync(bytes)),prior),archive,archive_sha256:hash(bytes)}
if(dir){
  writeFileSync(join(data,archive),bytes)
  writeFileSync(output,JSON.stringify(record,null,2)+'\n')
}else assert.deepEqual(JSON.parse(readFileSync(output)),record)
console.log(record)
