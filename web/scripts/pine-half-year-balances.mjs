import {createHash} from 'node:crypto'
import {isDeepStrictEqual as same} from 'node:util'
import {gunzipSync} from 'node:zlib'
import {messagesFromCSV} from '../tests/browser/pine-logs.cjs'

const siteFile='pine-site-taiwan-half-year-balances-20261202.json'
const siteHash='9b6825a0ccf59246ccc2b7d2773af6ee5983f810185e03f83d2e6c67e3170d4e'
const reportHash='680ce9889a1afa3c66bd859a46645b38bf110a176a39cd49219f004a61924c9c'
const accountSite={file:'pine-site-taiwan-honhai-equity-accounts-20261203.json',sha256:'09c73ae53841a110c7541bed7f6b507a7aee969536b677881026f3e76ac139fc'}
const calendarSite={file:'pine-site-taiwan-fh-source-calendar-20261203.json',sha256:'04f9c495d8574b91f40ab4192815fddc10baa80e8e4aee0a89873d936e9f2ed9'}
const filedReplays={file:'pine-site-taiwan-filed-source-20261203-regressions.json.gz',sha256:'9a08543ec3632c4df77bd13287c606bf64e2f39958b1ef961097bdfb0012b30a'}
const quarterlyReplays={file:'pine-site-taiwan-quarterly-source-20261203-regressions.json.gz',sha256:'395d5e0deaaa6288320f128014e496b832fabba3f7e946d85956dd0f8450af7e'}
const shareReplays={file:'pine-site-taiwan-quarterly-precision-20261203-regressions.json.gz',sha256:'2c8281553718ed43b453c8ba9a55c5ee064d745e46d74eb8cbf21958d586ad2d'}
const methodReplays={file:'pine-site-taiwan-method-dispatch-20261203-financial-regressions.json.gz',sha256:'20db7ee049e3802de1073ab8a88a73d45dacc3944e0bb27bce5538b58288a068'}
const weeklyReplays={file:'pine-site-taiwan-adjusted-weeks-20261203-financial-regressions.json.gz',sha256:'bdca2a9e7246da3673944582218ee4b677ba6918d496eb0f651a11ae166e8891'}
const boundsReplays={file:'pine-site-taiwan-week-replay-20261203-financial-regressions.json.gz',sha256:'d640c17cb476a6351bd515d23ecd62f12ca740825f13439ea2ef1438fd4da5fd'}
const closedWindowReplays={file:'pine-site-taiwan-closed-windows-20261203-financial-regressions.json.gz',sha256:'1b8031f11452553e0a6b6cb3b8943df56079fcca038d6e3741840a8e4510c592'}
const colorReplays={file:'pine-site-taiwan-color-channels-20261203-financial-regressions.json.gz',sha256:'bac40aee8b0d4ca4b35fb21dde9db3f173fd9a02033695415f593dd7527fb9fb'}
const verifiedQuarterlyCatalogs=new WeakSet()
const digest=value=>createHash('sha256').update(value).digest('hex')
const issuers=['TWSE:2317','TPEX:6488']
const fields=['TOTAL_CURRENT_ASSETS','TOTAL_CURRENT_LIABILITIES','TOTAL_INVENTORY','TOTAL_ASSETS','TOTAL_EQUITY',
  'MINORITY_INTEREST','CURRENT_RATIO','QUICK_RATIO','EQUITY_TO_ASSET']
const canonical=ticker=>ticker.replace(/^TWSE_DLY:/,'TWSE:')
const accountFields=new Set(['SHRHLDRS_EQUITY','COMMON_EQUITY_TOTAL','PREFERRED_STOCK_CARRYING_VALUE','OTHER_COMMON_EQUITY',
  'LONG_TERM_DEBT','LONG_TERM_DEBT_EXCL_CAPITAL_LEASE','OTHER_LIABILITIES_TOTAL','DEFERRED_TAX_LIABILITIES','TOTAL_LIABILITIES',
  'TOTAL_NON_CURRENT_LIABILITIES','COMMON_STOCK_PAR','ADDITIONAL_PAID_IN_CAPITAL','PAID_IN_CAPITAL','RETAINED_EARNINGS','TREASURY_STOCK_COMMON'])

function originalHalfYearQuery(ticker,field,period) {
  return period==='FH' && issuers.includes(canonical(ticker)) && fields.includes(field)
}

export function changedHalfYearQuery(ticker,field,period) {
  return originalHalfYearQuery(ticker,field,period) || period==='FH' && canonical(ticker)===issuers[0] && accountFields.has(field)
}

function packedJSON(ref,read) {
  const packed=read(ref.file,ref.sha256)
  if (!packed) return
  const raw=gunzipSync(packed)
  if (!ref.response_sha256 || digest(raw)===ref.response_sha256) return JSON.parse(raw)
}

// The 2021 disclosures add a prefix to FQ/FY equity only. Reconstruct each
// earlier catalog and response before accepting the earlier study's scope.
export function quarterlyCatalogRevision(ref,contents,read) {
  if (ref.file!=='internal/httpapi/pine_balance_sheet_filings.json') return false
  const revision=packedJSON(quarterlyReplays,read)
  if (!revision || ref.sha256_lf!==revision.catalog.prior_sha256_lf || digest(contents)!==revision.catalog.sha256_lf) return false
  // Many older scopes use this catalog in the same coverage run. Cache the
  // comparison only while all of its content-addressed inputs remain present.
  if (verifiedQuarterlyCatalogs.has(read)) {
    return [revision.filings, revision.reviewedEquity, ...revision.apiGroups.map(group=>group.previous)].every(input=>{
      const bytes=read(input.file,input.sha256)
      return bytes && digest(bytes)===input.sha256
    })
  }
  const documents=packedJSON(revision.filings,read), equity=packedJSON(revision.reviewedEquity,read)
  if (documents?.filings.length!==4 || equity?.length!==5) return false
  const catalog=JSON.parse(contents)
  for (const {ticker,statement} of documents.filings) {
    const matches=catalog[ticker]?.filter(record=>record.period===statement.period)
    if (!same(matches,[statement]) || !same(Object.keys(statement.balance_thousands_twd),['Equity'])) return false
    catalog[ticker]=catalog[ticker].filter(record=>record.period!==statement.period)
  }
  if (digest(JSON.stringify(catalog,null,2)+'\n')!==ref.sha256_lf) return false
  const matches=revision.apiGroups.every(group=>{
    const responses=packedJSON(group.previous,read)
    if (responses?.length!==group.count) return false
    for (const i of group.revised) {
      const prior=responses[i]
      const match=equity.find(q=>q.ticker===canonical(prior.ticker) && q.field===prior.field && q.period===prior.period && q.end===prior.end)
      if (!match || match.status!==prior.status) return false
      const tail=match.body.items.slice(prior.period==='FQ'?2:1)
      if (!same(prior.body,{...match.body,items:tail})) return false
      responses[i]={...prior,body:match.body}
    }
    return digest(JSON.stringify(responses))===group.observations_sha256
  })
  if (matches) verifiedQuarterlyCatalogs.add(read)
  return matches
}

// The FUND ticker change also touched the request adapter. These are actual
// browser and stock-page replays of the four existing financial studies. Keep
// the original receipts and require every observation to match on the new build.
function filedAdapterRevision(changed,read,unchanged) {
  if(changed.length<1 || changed.length>2)return false
  const previous=packedJSON(filedReplays,read)
  if(!previous || !changed.some(ref=>same(ref,previous.previous)))return false
  let revision=previous
  if (changed.length===2 || !previous.buildSources.every(unchanged)) {
    revision=packedJSON(quarterlyReplays,read)
    if (!revision || !same(revision.previous,filedReplays) || revision.runtime_sha256!==previous.runtime_sha256 ||
        !same(revision.buildSources.map(s=>s.file),previous.buildSources.map(s=>s.file))) return false
    if (changed.length===2) {
      const latest=packedJSON(shareReplays,read)
      if (!latest || !same(latest.previous,quarterlyReplays) || !changed.some(ref=>same(ref,latest.priorEvent)) ||
          latest.priorEvent.file!=='web/src/pine-events.ts' || latest.runtime_sha256!==revision.runtime_sha256 ||
          !same(latest.buildSources.slice(0,-1),revision.buildSources) || latest.buildSources.at(-1).file!==latest.priorEvent.file) return false
      revision=latest
    }
    const revisedSources=revision.buildSources.filter(source=>!unchanged(source))
    if (revisedSources.length) {
      // The v6 method compiler changed the worker used by all four studies.
      // Require the same observations on the new worker and authenticated chart.
      const compiler=packedJSON(methodReplays,read)
      const sourceFiles=['web/pine-worker-build.ts','web/src/pine-overloads.ts']
      if (changed.length!==2 || !compiler || !same(compiler.previous,shareReplays) ||
          compiler.priorWorker.file!==sourceFiles[0] ||
          !same(compiler.sources.map(s=>s.file),sourceFiles) || !unchanged(compiler.sources[1]) ||
          !/^[a-f0-9]{64}$/.test(compiler.runtime_sha256) || !/^[a-f0-9]{64}$/.test(compiler.renderer_sha256)) return false
      const worker=compiler.sources[0]
      if(same(revisedSources,[compiler.priorWorker])){
        if(!unchanged(worker))return false
        revision=compiler
      }else {
        const weekly=packedJSON(weeklyReplays,read)
        if(!weekly || !same(weekly.previous,methodReplays) || weekly.priorRequests.file!=='web/src/pine-requests.ts' ||
          !same(revisedSources,[weekly.priorRequests,compiler.priorWorker]) ||
          !same(weekly.sources.map(s=>s.file),['web/src/pine-requests.ts','web/src/pine-booleans.ts']) ||
          !unchanged(weekly.sources[0]))return false
        revision=weekly
        let compilerSource=weekly.sources[1], previousReplay=weeklyReplays
        for(const proof of [boundsReplays,closedWindowReplays]){
          if(unchanged(compilerSource))break
          const replay=packedJSON(proof,read)
          if(!replay || !same(replay.previous,previousReplay) || !same(replay.priorCompiler,compilerSource) ||
            replay.source.file!==compilerSource.file)return false
          revision=replay
          compilerSource=replay.source
          previousReplay=proof
        }
        if(!unchanged(compilerSource)||!unchanged(worker)){
          const colors=packedJSON(colorReplays,read)
          if(!colors || !same(colors.previous,previousReplay) || !same(colors.priorCompiler,compilerSource) ||
            !same(colors.priorWorker,worker) || !same(colors.sources.map(s=>s.file),[compilerSource.file,worker.file,'web/src/pine-colors.ts']) ||
            !colors.sources.every(unchanged))return false
          revision=colors
        }
      }
    }
  }
  const expected=['half-year-balances','half-year-workspace','honhai-equity-window','honhai-equity-workspace']
  return revision.cases.length===expected.length && revision.cases.every((entry,i)=>{
    const {runtime_sha256,renderer_sha256,...observations}=entry.replay
    return entry.report==='pine-taiwan-'+expected[i]+'.json' && entry.observation_sha256===previous.cases[i].observation_sha256 &&
      runtime_sha256===revision.runtime_sha256 &&
      (!expected[i].endsWith('workspace') || renderer_sha256===revision.renderer_sha256) &&
      digest(JSON.stringify(observations))===entry.observation_sha256
  })
}

function verifiedSourceCalendar(read,unchanged) {
  const load=ref=>{
    const data=read(ref.file,ref.sha256)
    return data && JSON.parse(data)
  }
  const site=load(calendarSite)
  if (!site || !same(site.baseline,accountSite)) return
  const changed=site.supportingSources.filter(ref=>!unchanged(ref))
  if(changed.length && !filedAdapterRevision(changed,read,unchanged))return
  const native=load(site.native), exchange=load(site.exchange), accounts=load(site.baseline)
  if (!native || !exchange || !accounts || native.version!==6 || native.session!=='regular' || native.adjustment!=='none' ||
      !Object.values(native.sources).every(source=>read(source.file,source.sha256))) return
  const previous=load(accounts.baseline)
  if (!previous) return
  const accountQueries=packedJSON(accounts.api,read), balanceQueries=packedJSON(previous.api.after,read)
  const queries=packedJSON(site.api,read), defaults=packedJSON(site.defaultAPI,read)
  const logs=packedJSON(native.exports,read), market=packedJSON(exchange.archive,read)
  const before=packedJSON(site.priorReports,read)
  if (!accountQueries || !balanceQueries || queries?.length!==66 || defaults?.length!==66 || !logs || !market ||
      !['honhai-equity-window','honhai-equity-workspace','half-year-balances','half-year-workspace'].every(key=>typeof before?.[key]==='string')) return
  const rawSessions=new Set()
  for (const month of exchange.months) {
    const raw=market[month.sha256]
    if (typeof raw!=='string' || digest(raw)!==month.sha256) return
    const data=JSON.parse(raw)
    if (data.stat!=='OK' || data.date!==month.month+'01' || data.data.length!==month.rows) return
    const [year,mm,dd]=data.data.at(-1)[0].trim().split('/')
    if ([Number(year)+1911,mm,dd].join('-')!==month.last) return
    rawSessions.add(month.last)
  }
  const byField=new Map(), stored=new Map([...balanceQueries,...accountQueries].map(q=>[[q.ticker,q.field,q.end].join(' '),q]))
  for (const [i,q] of queries.entries()) {
    const prior=defaults[i], key=q.ticker+' '+q.field, id=key+' '+q.end
    const archived=stored.get(id)??stored.get(key+' '+native.through)
    if (!archived || !same(prior,{...archived,end:q.end}) || !same(q,{...prior,body:q.body}) || q.period!=='FH' ||
        q.status!==200 || !native.fields[q.ticker]?.includes(q.field) || !['2026-11-27',native.through].includes(q.end) ||
        !same({...q.body,items:prior.body.items},prior.body) || q.body.items.length!==prior.body.items.length) return
    for (const [j,bar] of q.body.items.entries()) {
      const old=prior.body.items[j]
      if (bar.openTime!==bar.time || !Number.isSafeInteger(bar.time) || bar.closeTime!==bar.time+86400000 ||
          !rawSessions.has(new Date(bar.time).toISOString().slice(0,10)) ||
          !same({...old,time:bar.time,openTime:bar.time,closeTime:bar.closeTime},bar)) return
    }
    if (!byField.has(key)) byField.set(key,new Map())
    if (byField.get(key).has(q.end)) return
    byField.get(key).set(q.end,q)
  }
  if (byField.size!==33 || [...byField.values()].some(pair=>pair.size!==2 || !same(pair.get('2026-11-27').body,pair.get(native.through).body))) return
  const captures=native.captures.filter(c=>c.tag==='HFS')
  if (captures.length!==5 || captures.at(-1).csv_sha256!==captures[1].csv_sha256) return
  for (const c of captures) {
    const csv=logs[c.csv_sha256]
    if (typeof csv!=='string' || digest(csv)!==c.csv_sha256) return
    const rows=messagesFromCSV(csv).map(m=>m.split('|')), seen=new Map()
    if (rows.length!==8 || rows.length!==c.rows) return
    for (const row of rows) {
      const fields=native.fields[row[1]]
      if (row[0]!=='HFS' || row[2]!==c.chart || row[3]!==c.timeframe || !fields || row.length!==12+fields.length) return
      for (const [i,cell] of row.slice(12).entries()) {
        const [field,start,end,value]=cell.split(','), key=row[1]+' '+field
        if (field!==fields[i] || !byField.has(key)) return
        const points=byField.get(key).get(native.through).body.items
        const bar=points.find(p=>p.time===Number(start))
        if (!bar || bar.closeTime!==Number(end) || Number(bar.value.toFixed(16))!==Number(value)) return
        if (!seen.has(key)) seen.set(key,new Set())
        seen.get(key).add(bar.time)
      }
    }
    for (const [key,pair] of byField) if (seen.get(key)?.size!==pair.get(native.through).body.items.length) return
  }
  return {site,queries}
}

export function calendarSourceRevision(refs,read,unchanged) {
  const files=['internal/httpapi/pine_events.go','internal/httpapi/pine_half_year_balances.go']
  if (!refs.length || !refs.every(ref=>files.includes(ref.file))) return false
  const bytes=read(calendarSite.file,calendarSite.sha256)
  return !!bytes && refs.every(ref=>JSON.parse(bytes).priorSources.some(old=>same(old,ref))) && !!verifiedSourceCalendar(read,unchanged)
}

function archivedQueries(ref,read,manifestHash,replayHash,workspaceHash) {
  const archived=packedJSON(ref,read)
  if (!archived || digest(archived.manifest)!==manifestHash) return
  const prior=JSON.parse(archived.manifest)
  const readArchived=(file,hash)=>{
    const bytes=Buffer.from(archived.files[file]??'','base64')
    if (digest(bytes)===hash) return bytes
  }
  const old=packedJSON(prior.api.after,readArchived)
  if (old?.length!==18 || !Object.values(prior.regressions).every(p=>packedJSON(p.after,readArchived)) ||
      digest(JSON.stringify(JSON.parse(archived.replay)))!==replayHash ||
      digest(JSON.stringify(JSON.parse(archived.workspace)))!==workspaceHash) return
  return old
}

function verifiedTaxNotes(site,old,current,read) {
  const notesRaw=read(site.taxNotes.file,site.taxNotes.sha256), specRaw=read(site.components.file,site.components.sha256)
  if (!notesRaw || !specRaw) return false
  const notes=JSON.parse(notesRaw), spec=JSON.parse(specRaw), ticker=notes.ticker
  const taxByMonth=new Map(notes.filings.map(n=>[n.fiscal_end.slice(0,7),n]))
  if (ticker!=='TWSE:2317' || taxByMonth.size!==3 || spec.version!==6 || spec.period!=='FH' ||
      spec.chart!=='TWSE_DLY:2330' || spec.session!=='regular' || !read(spec.source.file,spec.source.sha256)) return false
  const month=time=>new Date(time).toISOString().slice(0,7)
  for (const q of old) {
    const adjusted=structuredClone(q.body)
    if (q.ticker===ticker && ['TOTAL_ASSETS','EQUITY_TO_ASSET'].includes(q.field)) {
      for (const item of adjusted.items) {
        const note=taxByMonth.get(month(item.time))
        if (!note) continue
        const assets=Object.values(note.asset_lines).reduce((sum,value)=>sum+value,0)
        if (note.liability_gross-note.liability_net!==assets) return false
        const total=(note.total_assets_as_filed+assets)*1000
        if (q.field==='TOTAL_ASSETS') {
          if (item.value!==note.total_assets_as_filed*1000) return false
          item.value=total
        } else {
          const value=field=>current.get(ticker+' '+field)?.items.find(x=>x.time===item.time)?.value
          item.value=((value('TOTAL_EQUITY')-value('MINORITY_INTEREST'))/1e6)/(total/1e6)
        }
      }
    }
    if (!same(current.get(q.ticker+' '+q.field),adjusted)) return false
  }
  const logs=packedJSON(spec.exports,read)
  if (!logs || !same(spec.captures.map(c=>c.timeframe),['1D','1W','1M','1D']) ||
      spec.captures[3].csv_sha256!==spec.captures[0].csv_sha256) return false
  for (const c of spec.captures) {
    const csv=logs[c.csv_sha256]
    if (typeof csv!=='string' || digest(csv)!==c.csv_sha256) return false
    const rows=messagesFromCSV(csv).map(msg=>msg.split('|'))
    if (rows.length!==8 || rows.length!==c.events) return false
    const found=new Set()
    for (const row of rows) {
      if (row[0]!=='HFC' || row[2]!==spec.chart || row[3]!==c.timeframe || row.length!==12+spec.fields.length) return false
      const n=taxByMonth.get(month(Number(row[5])))
      if (!n || row[1]!==ticker) continue
      const value=field=>Number(row[12+spec.fields.indexOf(field)])
      const assets=(n.liability_gross-n.liability_net)*1000
      if (value('DEFERRED_TAX_ASSESTS')!==assets || value('DEFERRED_TAX_LIABILITIES')!==n.liability_gross*1000 ||
          value('TOTAL_ASSETS')!==n.total_assets_as_filed*1000+assets || found.has(n.fiscal_end)) return false
      found.add(n.fiscal_end)
    }
    if (found.size!==taxByMonth.size) return false
  }
  return true
}

function verifiedEquityNotes(site,current,read) {
  const filed=archivedQueries(site.asFiled,read,'619435019d33ddd5f52ea78dc8f9cdfd1e8c74d0926e9f5322d89bbb8679f90f',
    '9d07ba6cf7f40a57be25d5ecf7d8041bcdc494caa5b578cdd206858a916dd7c8','cc092105fb115d286cc3340e1bcb938b6238c6e77016add40e47b98137a3ff83')
  const tax=archivedQueries(site.taxBasis,read,'968d64f01874956ff545d4224ae45073e7400279567e27b90970c0d18014421b',
    'b845c2ac26b9971de75e943d8becc4946c4006960bc8818cb6de3a4ea82258ff','85d6b1eeba52803bb91e9e4bf59bd49d89dfac0f56ef1067075e0f3cd25a1f23')
  if (!tax || !filed || !verifiedTaxNotes(site,filed,new Map(tax.map(q=>[q.ticker+' '+q.field,q.body])),read)) return false
  const noteRaw=read(site.bondNotes.file,site.bondNotes.sha256), specRaw=read(site.equityAccounts.file,site.equityAccounts.sha256)
  const filingRaw=read(site.filings.file,site.filings.sha256)
  if (!noteRaw || !specRaw || !filingRaw) return false
  const notes=JSON.parse(noteRaw), spec=JSON.parse(specRaw), month=time=>new Date(time).toISOString().slice(0,7)
  const byMonth=new Map(notes.filings.map(n=>[n.fiscal_end.slice(0,7),n]))
  const filings=JSON.parse(filingRaw).filings
  for (const n of notes.filings) {
    const filing=filings.find(f=>f.file===n.file && f.ticker===notes.ticker && f.sha256===n.sha256 && f.filed_at===n.filed_at)
    const balance=filing?.observations.find(o=>o.fiscal_end===n.fiscal_end && o.column==='current')
    if (balance?.amounts.Equity!==n.total_equity || balance.amounts.NoncontrollingInterests!==n.minority) return false
  }
  if (notes.ticker!==issuers[0] || byMonth.size!==3 || spec.version!==6 || spec.ticker!==notes.ticker || spec.period!=='FH' ||
      spec.chart!=='TWSE_DLY:2330' || spec.session!=='regular' || spec.adjustment!=='none' || !read(spec.source.file,spec.source.sha256) ||
      !same(spec.gaps,['off','on']) || !same(spec.captures.map(c=>c.timeframe),['1D','1W','1M','1D']) ||
      spec.captures[3].csv_sha256!==spec.captures[0].csv_sha256) return false
  const logs=packedJSON(spec.exports,read)
  if (!logs) return false
  const adjustments=new Map()
  for (const c of spec.captures) {
    const csv=logs[c.csv_sha256]
    if (typeof csv!=='string' || digest(csv)!==c.csv_sha256) return false
    const rows=messagesFromCSV(csv).map(msg=>msg.split('|')), seen=new Set()
    if (rows.length!==6 || rows.length!==c.events || Number(rows[0][5])!==c.first || Number(rows.at(-1)[5])!==c.last) return false
    for (const row of rows) {
      if (row[0]!=='HFE' || row[1]!==spec.ticker || row[2]!==spec.chart || row[3]!==c.timeframe || row.length!==12+2*spec.fields.length) return false
      const key=month(Number(row[5])), note=byMonth.get(key)
      if (!note) continue
      if (seen.has(key) || note.bonds_payable+note.long_term_bank_loans!==note.long_term_debt ||
          note.parent_equity+note.minority!==note.total_equity) return false
      seen.add(key)
      for (const gap of [0,1]) {
        const value=field=>Number(row[12+2*spec.fields.indexOf(field)+gap])
        const debt=value('LONG_TERM_DEBT')
        const adjustment=debt/1000-note.long_term_debt
        if (value('LONG_TERM_DEBT_EXCL_CAPITAL_LEASE')!==debt || ![0,note.capital_surplus_conversion_option].includes(adjustment) ||
            adjustments.has(key) && adjustments.get(key)!==adjustment) return false
        adjustments.set(key,adjustment)
        const parent=note.parent_equity-adjustment
        const ratio=(parent/1000)/(value('TOTAL_ASSETS')/1e6)
        if (value('TOTAL_EQUITY')!==(note.total_equity-adjustment)*1000 ||
            value('SHRHLDRS_EQUITY')!==parent*1000 || value('COMMON_EQUITY_TOTAL')!==parent*1000 ||
            value('EQUITY_TO_ASSET')!==Number(ratio.toFixed(c.timeframe==='1D'?16:8))) return false
      }
    }
    if (seen.size!==byMonth.size) return false
  }
  // Start with every actual response from the tax-only revision. Reconcile
  // equity from the filing and the independently observed debt classification.
  for (const q of tax) {
    const body=structuredClone(q.body)
    if (q.ticker===spec.ticker && ['TOTAL_EQUITY','EQUITY_TO_ASSET'].includes(q.field)) {
      for (const item of body.items) {
        const key=month(item.time), n=byMonth.get(key), option=adjustments.get(key)
        if (!n || !option) continue
        const assets=current.get(q.ticker+' TOTAL_ASSETS').items.find(x=>x.time===item.time)?.value
        item.value=q.field==='TOTAL_EQUITY'?(n.total_equity-option)*1000:((n.parent_equity-option)/1000)/(assets/1e6)
      }
    }
    if (!same(current.get(q.ticker+' '+q.field),body)) return false
  }
  return true
}

// Compare the entire authenticated response for every earlier request. Only
// these two issuers' filed FH values can supersede a previous response.
function verifiedRegression(pair,size,changed,current,read) {
  const before=packedJSON(pair.before,read), after=packedJSON(pair.after,read)
  if (before?.length!==size || after?.length!==size) return false
  let replaced=0
  for (const [i,prior] of before.entries()) {
    const actual=after[i]
    if (!originalHalfYearQuery(prior.ticker,prior.field,prior.period)) {
      if (!same(actual,prior)) return false
      continue
    }
    const expected=current.get(canonical(prior.ticker)+' '+prior.field)
    if (prior.end!=='2026-11-27' || prior.status!==200 || prior.body.items.length || !expected ||
        !same(actual,{...prior,body:expected})) return false
    replaced++
  }
  return replaced===changed
}

export function halfYearSourceRevision(ref,read,unchanged) {
  if (!['internal/httpapi/pine_events.go','internal/httpapi/pine_balance_ratios.go'].includes(ref.file)) return false
  const raw=read(siteFile,siteHash)
  if (!raw) return false
  const site=JSON.parse(raw)
  return site.priorSources.some(old=>same(old,ref)) && !!verifiedHalfYearSite(site,read,unchanged)
}

function verifiedHalfYearSite(site,read,unchanged) {
  const revised=site.supportingSources.filter(s=>!unchanged(s))
  if (revised.length && !accountSourceRevision(revised,read,unchanged) || !read(site.inputs.file,site.inputs.sha256) ||
      !read(site.filings.file,site.filings.sha256)) return
  const before=packedJSON(site.api.before,read), after=packedJSON(site.api.after,read)
  if (before?.length!==18 || after?.length!==18) return
  const current=new Map()
  for (const [i,q] of after.entries()) {
    const earlier=before[i]
    const key=q.ticker+' '+q.field
    if (current.has(key) || !originalHalfYearQuery(q.ticker,q.field,q.period) || q.end!=='2026-12-02' ||
        q.status!==200 || !same({...earlier,body:q.body},q) || earlier.body.items.length ||
        q.body.items.length!==(q.ticker===issuers[0]?6:2)) return
    current.set(key,q.body)
  }
  const previous=read(site.previous.file,site.previous.sha256)
  if (!previous || !same(JSON.parse(previous).responses,site.regressions.regressions.before)) return
  for (const [name,size,changed] of [['regressions',598,22],['ratios',126,18],['balances',194,12]]) {
    if (!verifiedRegression(site.regressions[name],size,changed,current,read)) return
  }
  return current
}

export function verifyHalfYearBalances(report,hash,read,unchanged) {
  if (!report || hash && report.runtime_sha256!==hash || !/^[a-f0-9]{64}$/.test(report.runtime_sha256) ||
      digest(JSON.stringify(report))!==reportHash || !same(report.site,{file:siteFile,sha256:siteHash})) return
  const bytes=read(siteFile,siteHash)
  if (!bytes) return
  const site=JSON.parse(bytes)
  const current=verifiedHalfYearSite(site,read,unchanged)
  const calendar=verifiedSourceCalendar(read,unchanged)
  if (!current || !calendar || !same(report.sourceCalendar,calendarSite) || !verifiedEquityNotes(site,current,read) ||
      !same({before:site.api.before,after:calendar.site.api},report.api) || !same(site.markets,report.fullMarket) ||
      !same(site.inputs,report.siteInputs) || !same(site.native,{file:report.fixture,sha256:report.fixture_sha256})) return
  const markets=packedJSON(site.markets,read)
  if (markets?.input_sha256!==site.inputs.sha256 || markets.through!=='2026-12-02') return
  const base=read(site.marketBase.file,site.marketBase.sha256)
  if (!base) return
  const prices=JSON.parse(base)
  if (![prices.site,prices.periodCalendars,prices.stockHistory.inputs,prices.stockHistory.api].every(ref=>read(ref.file,ref.sha256))) return
  const byField=new Map(fields.map(field=>[field,issuers.map(()=>({compared:0,matched:0,missing:0}))]))
  let complete=true, independentBars=0
  for (const [tag,ref] of [['HFW',site.native],['HFB',site.history]]) {
    const original=read(ref.file,ref.sha256)
    if (!original) return
    const spec=JSON.parse(original), archive=packedJSON(spec.exports,read)
    if (!archive || !read(spec.source.file,spec.source.sha256) || spec.version!==6 || !same(spec.tickers,issuers) ||
        !same(spec.fields,fields) || spec.period!=='FH' || spec.session!=='regular') return
    const unique=new Set()
    for (const capture of spec.captures) {
      const csv=archive[capture.csv_sha256]
      if (typeof csv!=='string' || digest(csv)!==capture.csv_sha256) return
      if (capture.kind==='chart' || unique.has(capture.csv_sha256)) continue
      unique.add(capture.csv_sha256)
      const run=report.cases.find(c=>c.tag===tag && c.timeframe===capture.timeframe)
      if (run?.csv_sha256!==capture.csv_sha256 || messagesFromCSV(csv).length!==capture.rows ||
          run.rows!==capture.rows || run.before.status!=='model' || run.after.status!=='model') return
      const a=run.after
      if (a.matchedCandles+Object.values(a.excluded).reduce((n,x)=>n+x.count,0)!==run.rows ||
          a.compared!==a.matchedCandles*36 || run.before.candle_sha256!==a.candle_sha256) return
      if (tag==='HFB' && ['1D','1W','1M'].includes(capture.timeframe)) {
        const n=run.nativeCandles
        if (n?.status!=='model' || n.matchedCandles!==run.rows || n.matched!==run.rows*36 || n.log_sha256!==n.native_sha256) return
      }
      if (tag==='HFW') {
        independentBars+=a.matchedCandles
        for (const [field,counts] of byField) {
          for (const [i,issuer] of issuers.entries()) for (const gap of ['off','on']) {
            const check=a.fields[[issuer,field,gap].join(' ')]
            if (check?.compared!==a.matchedCandles) return
            counts[i].compared+=check.compared
            counts[i].matched+=check.matched
            counts[i].missing+=check.nativeMissing
          }
        }
      }
      if (a.matchedCandles!==run.rows || a.matched!==a.compared || Object.values(a.chartPlots).some(c=>c.matched!==c.compared)) complete=false
    }
    if (unique.size!==9) return
    if (tag==='HFW') {
      const repeat=site.nativeRepeat
      if (repeat.editorFNV!==spec.editorFNV || !unique.has(repeat.csv_sha256) ||
          !report.repeated.some(r=>r.tag===tag && r.csv_sha256===repeat.csv_sha256 && r.downloaded===repeat.downloaded)) return
    }
  }
  if (report.cases.length!==18 || !independentBars) return
  return {byField,independentBars,complete}
}

export function verifyHalfYearWorkspace(view,report,rendererHash) {
  if (!view || digest(JSON.stringify(view))!=='7cb13d400a99eb621dff20dc030dc2d046c9e1b5bb209ac7b8a1d7ecb9e33ec1' ||
      view.runtime_sha256!==report?.runtime_sha256 || rendererHash && view.renderer_sha256!==rendererHash ||
      !same(view.api,report.api.after) || !same(view.sourceCalendar,report.sourceCalendar) || !same(view.markets,report.fullMarket) ||
      view.siteChart!=='TWSE:2330' || view.nativeChart!=='TWSE_DLY:2330') return false
  return view.charts.length===3 && view.charts.every(c=>{
    const run=report.cases.find(r=>r.tag==='HFW' && r.timeframe===c.timeframe)
    return c.native_csv_sha256===run?.csv_sha256 && c.closed===run.after.matchedCandles &&
      c.matched===run.after.matched && c.compared===run.after.compared
  })
}

export function equityAccountResponses(report,hash,rendererHash,read) {
  if (!report || digest(JSON.stringify(report))!=='e844ad150c62a3e9d083bfc39a379a4f510f33fe583f3b055e22206b36175a48' ||
      hash && hash!==report.runtime_sha256 || rendererHash && rendererHash!==report.renderer_sha256) return
  const rawSite=read(siteFile,siteHash)
  if (!rawSite) return
  const site=JSON.parse(rawSite), specBytes=read(site.equityAccounts.file,site.equityAccounts.sha256)
  if (!specBytes || !same(report.siteInputs,site.inputs)) return
  const spec=JSON.parse(specBytes), capture=spec.captures.find(c=>c.timeframe===report.timeframe)
  if (!same(report.source,spec.source) || !read(spec.source.file,spec.source.sha256) || report.nativeChart!==spec.chart ||
      report.period!==spec.period || report.through!==spec.through || report.ticker!==spec.ticker ||
      !same(report.fields.map(f=>f.field),spec.fields) || report.native_csv_sha256!==capture?.csv_sha256) return
  const csv=packedJSON(spec.exports,read)?.[capture.csv_sha256]
  if (!csv || digest(csv)!==capture.csv_sha256) return
  const rows=messagesFromCSV(csv).map(msg=>msg.split('|'))
  if (rows.length!==report.nativeEvents || rows.length!==capture.events) return
  return new Map(report.fields.map((f,i)=>[f.field,{
    nativeValues:rows.filter(row=>Number.isFinite(Number(row[13+2*i]))).length,
    status:f.status,siteValues:f.body.items?.length,
  }]))
}

function accountEvidenceInputs(read,unchanged,priorSources=[]) {
  const manifest=read(accountSite.file,accountSite.sha256)
  if (!manifest) return
  const site=JSON.parse(manifest)
  const revised=site.supportingSources.filter(s=>!unchanged(s))
  if (!priorSources.every(ref=>site.priorSources.some(old=>same(ref,old))) || revised.length && !calendarSourceRevision(revised,read,unchanged) ||
      !same(site.baseline,{file:siteFile,sha256:siteHash})) return
  const base=read(site.baseline.file,site.baseline.sha256), raw=read(site.native.file,site.native.sha256)
  if (!base || !raw) return
  const baseline=JSON.parse(base), window=JSON.parse(raw)
  if (!same(window.history,baseline.equityAccounts) || !read(baseline.filings.file,baseline.filings.sha256)) return
  const original=read(window.history.file,window.history.sha256)
  if (!original) return
  const study=JSON.parse(original), logs=packedJSON(study.exports,read), captures=packedJSON(window.exports,read)
  if (!logs || !captures || !read(study.source.file,study.source.sha256) || !read(window.source.file,window.source.sha256) ||
      study.version!==6 || window.version!==6 || study.ticker!==issuers[0] || study.period!=='FH' || study.session!=='regular' ||
      !['fields','through','ticker','period','session','chart','adjustment','gaps'].every(k=>same(study[k],window[k]))) return
  const receipt=study.captures.find(c=>c.timeframe==='1D'), csv=logs[receipt.csv_sha256]
  if (typeof csv!=='string' || digest(csv)!==receipt.csv_sha256) return
  const rows=messagesFromCSV(csv).map(m=>m.split('|')), queries=packedJSON(site.api,read)
  if (rows.length!==receipt.events || receipt.events!==6 || queries?.length!==38 || study.fields.length!==19 ||
      !rows.every(r=>r.length===12+study.fields.length*2 && r[0]==='HFE' && r[1]===study.ticker && r[2]===study.chart && r[3]==='1D')) return
  const queryKey=q=>[canonical(q.ticker),q.field,q.period,q.end].join(' ')
  const byKey=new Map(queries.map(q=>[queryKey(q),q]))
  if (byKey.size!==queries.length) return
  // Verify each sparse event against the native daily log. A missing update
  // carries the preceding value only on the gaps_off series.
  for (const [i,field] of study.fields.entries()) {
    const current=byKey.get([study.ticker,field,study.period,study.through].join(' '))
    const earlier=byKey.get([study.ticker,field,study.period,'2026-11-27'].join(' '))
    if (current?.status!==200 || earlier?.status!==200 || !same(current.body,earlier.body)) return
    let count=0,last='NaN'
    for (const row of rows) {
      const value=row[13+i*2]
      if (value!=='NaN') {
        const item=current.body.items[count++]
        if (!item || !Number.isFinite(item.value) || Number(item.value.toFixed(16))!==Number(value) ||
            new Date(item.time).toISOString().slice(0,10)!==new Date(Number(row[5])).toISOString().slice(0,10)) return
        last=value
      }
      if (row[12+i*2]!==last) return
    }
    if (count!==current.body.items.length) return
  }
  // Only independently captured issuer/field/period/cutoff pairs can change.
  // Keep both the old and new packs so earlier evidence remains reproducible.
  for (const [name,pair] of Object.entries(site.replayed)) {
    let before=packedJSON(pair.before,read)
    const after=packedJSON(pair.after,read)
    if (!before || !after) return
    if (name==='book') before=before.filter(q=>['BOOK_VALUE_PER_SHARE','COMMON_EQUITY_TOTAL'].includes(q.field))
    if (before.length!==pair.count || after.length!==pair.count) return
    let changed=0
    for (const [i,q] of before.entries()) {
      if (same(q,after[i])) continue
      const current=byKey.get(queryKey(q))
      if (!current || q.body.items?.length || !same(after[i],{...q,status:current.status,body:current.body})) return
      changed++
    }
    if (changed!==pair.changed) return
  }
  return {site,baseline,window,study,logs,captures,queries}
}

export function accountSourceRevision(refs,read,unchanged) {
  const changedFiles=['internal/httpapi/pine_events.go','internal/httpapi/pine_book_value.go','internal/httpapi/pine_half_year_balances.go']
  return refs.length>0 && refs.every(ref=>changedFiles.includes(ref.file)) && !!accountEvidenceInputs(read,unchanged,refs)
}

export function verifyEquityAccountReplay(report,view,before,hash,rendererHash,read,unchanged) {
  if (!report || !view || digest(JSON.stringify(report))!=='e9d07754ab12280be9ecf4ff751d6e4fc275c744cf9a3ae614c47b168e1f524b' ||
      digest(JSON.stringify(view))!=='8cd3a0a756867b37bbc7460fac762eadd6dbe45495a2217e854c899256beda16' ||
      view.runtime_sha256!==report.runtime_sha256 || hash && hash!==report.runtime_sha256 ||
      rendererHash && rendererHash!==view.renderer_sha256 || !same(report.site,accountSite) || view.diagnostic!==null) return
  // The first stock-page diagnostic belongs to its original build. Only the
  // current browser replay and workspace receipt need the release build hashes.
  const original=equityAccountResponses(before,undefined,undefined,read), verified=accountEvidenceInputs(read,unchanged)
  if (!verified || !original) return
  const {site,baseline,window,study,logs,captures}=verified, calendar=verifiedSourceCalendar(read,unchanged)
  if (!calendar || !same(report.sourceCalendar,calendarSite) || !same(report.native,site.native) || !same(report.history,window.history) || !same(report.api,calendar.site.api) ||
      !same(report.fullMarket,baseline.markets) || !same(report.marketHistory,baseline.history) ||
      !same(report.siteInputs,baseline.inputs) || !same(view.source,study.source) ||
      !same(view.fields,calendar.queries.filter(q=>q.end===study.through && q.ticker===study.ticker && study.fields.includes(q.field)).map(({field,status,body})=>({field,status,body})))) return
  const accounts=new Map(view.fields.map(f=>[f.field,{nativeValues:original.get(f.field).nativeValues,siteValues:f.body.items.length,compared:0,matched:0}]))
  const monthly=study.captures.find(c=>c.timeframe==='1M'), last=messagesFromCSV(logs[monthly.csv_sha256]).at(-1).split('|')
  if (view.native_csv_sha256!==monthly.csv_sha256 || !same(view.plots,[Number(last[12]),Number(last[22])])) return
  let bars=0,complete=true
  for (const [tag,archive,refs] of [['HFEW',captures,window.captures],['HFE',logs,[...study.captures,window.historyRepeat]]]) {
    for (const c of refs) {
      const csv=archive[c.csv_sha256]
      if (typeof csv!=='string' || digest(csv)!==c.csv_sha256 || messagesFromCSV(csv).length!==(c.rows??c.events)) return
      if (c.identicalTo!==undefined) {
        if (!report.repeated.some(r=>r.tag===tag && r.csv_sha256===c.csv_sha256 && r.downloaded===c.downloaded)) return
        continue
      }
      const entry=report.cases.find(r=>r.tag===tag && r.timeframe===c.timeframe)
      if (entry?.csv_sha256!==c.csv_sha256 || entry.rows!==(c.rows??c.events)) return
      const a=entry.after,n=entry.nativeCandles
      for (const side of [a,n]) {
        if (side.status!=='model' || side.matchedCandles+Object.values(side.excluded).reduce((v,r)=>v+r.count,0)!==entry.rows ||
            side.compared!==side.matchedCandles*38) return
        if (side.compared!==side.matched || side.matchedCandles!==entry.rows || side.unexpectedEvents?.length ||
            Object.values(side.plotChecks).some(p=>p.compared!==p.matched)) complete=false
      }
      if (tag==='HFE') {
        if (n.matchedCandles!==c.events || n.log_sha256!==n.native_sha256 || n.unexpectedEvents?.length!==0 ||
            n.matched!==c.events*38 || Object.values(n.plotChecks).some(p=>p.compared!==p.matched)) return
        continue
      }
      if (n.log_sha256!==n.native_sha256 || n.matched!==entry.rows*38) return
      bars+=a.matchedCandles
      for (const [field,account] of accounts) for (const gap of ['off','on']) {
        const values=a.fields[[study.ticker,field,gap].join(' ')]
        if (values?.compared!==a.matchedCandles) return
        account.compared+=values.compared
        account.matched+=values.matched
      }
    }
  }
  if (report.cases.length!==12 || !bars) return
  return {accounts,bars,complete}
}
