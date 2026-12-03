// Usage: node scripts/pine-tsmc-financial-site.cjs <snapshot.json>
const assert = require('node:assert/strict')
const {spawnSync} = require('node:child_process')
const {createHash} = require('node:crypto')
const {readFileSync,writeFileSync} = require('node:fs')

const output = process.argv[2]
assert.ok(output, 'Pass a destination for the read-only site snapshot')
const events = readFileSync('internal/httpapi/pine_events.go','utf8')
const eps = readFileSync('internal/httpapi/pine_financial_eps.go','utf8')
const prior = readFileSync('internal/httpapi/pine_tsmc_filings.json','utf8')
const filings = readFileSync('internal/httpapi/pine_tsmc_financial_eps.json','utf8')
const statementRows = events.split('const pineFinancialRows = `')[1].split('`')[0]
const epsRows = eps.split('const pineTSMCFinancialEPS = pineFinancialRows + `')[1].split('`')[0]
const query = events.split('rows, err := s.S.DB.Query(r.Context(), `')[1].split('`, args...')[0]
  .replace('`+dataSQL+`',()=>statementRows+epsRows)
  .replace('SELECT x.event_time,x.value,','SELECT (extract(epoch FROM x.event_time)*1000)::bigint,x.value,')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const quote = text => "'"+text.replaceAll("'","''")+"'"

const as_of = '2026-11-24'
const fields = [
  ['tBFQ','EPS','FQ'], ['tDFQ','DilutedEPS','FQ'],
  ['tBFY','EPS','FY'], ['tDFY','DilutedEPS','FY'],
  ['tBTTM','EPS','TTM'], ['tDTTM','DilutedEPS','TTM'], ['tETTM','DilutedEPS','TTM'],
  ['basicShares','BasicShares','FQ'], ['dilutedShares','DilutedShares','FQ'],
  ['basicSharesFY','BasicShares','FY'], ['dilutedSharesFY','DilutedShares','FY'],
  ['income','NetIncome','FQ'], ['dilutedIncome','NetIncome','FQ'],
]
const cases = fields.map(([name,component,period])=>({id:name,name,component,period,end:as_of}))
for (const [name, dates] of [
  ['tBTTM',['2023-02-23','2023-02-24','2024-02-28','2024-02-29','2025-02-26','2025-02-27']],
  ['tDTTM',['2026-11-12','2026-11-13']],
  ['basicShares',['2025-02-26','2025-02-27']],
]) {
  const [,component,period] = fields.find(field=>field[0]===name)
  for (const end of dates) cases.push({id:name+'-'+end,name,component,period,end})
}
const statements = cases.map(({id,component,period,end})=>`SELECT ${quote(id)};
EXECUTE readFinancialEPS(${['2330',end,'TWSE','TaiwanStockFinancialStatements',
    component,period,prior,'',filings].map(quote).join(',')});`).join('\n')
const command = `BEGIN READ ONLY;
SET LOCAL statement_timeout = '15s';
SELECT 'income-inputs';
SELECT date,min((payload->>'value')::numeric),count(DISTINCT (payload->>'value')::numeric)
FROM dataset_records WHERE dataset='TaiwanStockFinancialStatements' AND symbol='2330'
  AND date BETWEEN '2022-01-01' AND ${quote(as_of)}::date
  AND payload->>'stock_id'='2330' AND payload->>'date'=to_char(date,'YYYY-MM-DD')
  AND payload->>'type'='EquityAttributableToOwnersOfParent' AND jsonb_typeof(payload->'value')='number'
GROUP BY date ORDER BY date;
PREPARE readFinancialEPS(text,date,text,text,text,text,jsonb,text,jsonb) AS ${query};
${statements}
ROLLBACK;
`
const execution = spawnSync('docker',['compose','exec','-T','-e','PGCLIENTENCODING=UTF8','postgres',
  'psql','-X','-qAt','-v','ON_ERROR_STOP=1','-U','twstock','-d','twstock'],{input:command,encoding:'utf8'})
assert.equal(execution.status,0,execution.stderr)
const results = new Map()
let id
for (const line of execution.stdout.trim().split(/\r?\n/)) {
  if (line==='income-inputs' || cases.some(test=>test.id===line)) {
    id = line
    results.set(id,[])
    continue
  }
  const [first,second,third] = line.split('|')
  assert.ok(results.has(id),'Missing case label')
  if (id==='income-inputs') {
    assert.match(first,/^\d{4}-\d{2}-\d{2}$/)
    assert.equal(third,'1',first+' conflicting site earnings')
    assert.ok(Number.isSafeInteger(Number(second)),line)
    results.get(id).push({date:first,profit_twd:Number(second)})
  } else {
    assert.equal(third,'twse',line)
    const time = Number(first), value = Number(second)
    assert.ok(Number.isSafeInteger(time) && second && Number.isFinite(value),line)
    results.get(id).push({time,value})
  }
}
const points = Object.fromEntries(fields.map(([name])=>[name,results.get(name)]))
assert.ok(fields.every(([name])=>points[name]?.length), 'Missing financial series')
const cutoffs = cases.filter(test=>test.end!==as_of).map(({id,name,end})=>{
  const series = results.get(id)
  assert.ok(series,id)
  return {name,end,points:series.length,last:series.at(-1)??null}
})
const numerators = results.get('income-inputs')
assert.ok(numerators?.length)
const snapshot = {source:'Read-only site PostgreSQL query used by /pine-data for TWSE:2330',
  symbol:'TWSE:2330',as_of,filings_sha256:sha(filings),financial_sql_sha256:sha(query),
  numerators,points,cutoffs}
writeFileSync(output,JSON.stringify(snapshot,null,2)+'\n')
console.log(JSON.stringify(Object.fromEntries(Object.entries(points).map(([name,rows])=>[name,rows.length]))))
