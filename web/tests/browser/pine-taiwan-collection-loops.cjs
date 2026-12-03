const assert=require('node:assert/strict')
const {readFile,writeFile}=require('node:fs/promises')
const {basename}=require('node:path')
const {gzipSync,gunzipSync}=require('node:zlib')
const {input,sha,verified}=require('./pine-taiwan-market.cjs')
const {withPineBrowser,executeChart}=require('./pine-test-browser.cjs')
const {quarterlySiteFeed}=require('./pine-taiwan-quarterly-sources.cjs')
const {pineMessages}=require('./pine-logs.cjs')
const contract=()=>import('../../scripts/pine-collection-loops.mjs')

async function reference(){
  const {fixture,fixtureHash,uniqueLoopCaptures}=await contract()
  const bytes=await input(fixture)
  assert.equal(sha(bytes),fixtureHash)
  const spec=JSON.parse(bytes),archive=JSON.parse(gunzipSync(await verified(spec.exports)))
  const sources=Object.fromEntries(await Promise.all(Object.entries(spec.sources).map(async([tag,r])=>[tag,String(await verified(r))])))
  sources[spec.diagnostic.tag]=String(await verified(spec.diagnostic.source))
  return {fixture,fixtureHash,spec,archive,sources,captures:uniqueLoopCaptures(spec)}
}

async function main(){
  const [dist,out,details]=process.argv.slice(2)
  assert.ok(dist&&out&&details,'Usage: pine-taiwan-collection-loops.cjs PREVIEW REPORT OUTPUTS.json.gz')
  const {nativeLoopRows,priceFields,loopCase}=await contract()
  const {fixture,fixtureHash,spec,archive,sources,captures}=await reference()
  const site=JSON.parse(await verified(spec.site)),{feed}=await quarterlySiteFeed(JSON.parse(await verified(site.native)),site)
  const record={fixture_sha256:fixtureHash,site:spec.site,runtime_sha256:'',siteBars:{},outputs:{},diagnostics:{}}
  const report={fixture,fixture_sha256:fixtureHash,site:spec.site,verificationStart:spec.verificationStart,through:spec.through,cases:[],diagnostics:[]}
  try{
    await withPineBrowser(dist,async(page,runtime)=>{
      record.runtime_sha256=report.runtime_sha256=runtime
      const symbolInfo=await feed.lookupSymbolInfo(spec.chart)
      for(const c of captures){
        const id=c.tag+'-'+c.timeframe
        const native=nativeLoopRows(archive[c.csv_sha256],spec,c)
        const market={symbol:spec.chart,timeframe:c.timeframe,session:spec.session,symbolInfo}
        const siteBars=await feed.loadRange(market,{})
        const inputRows=siteBars.slice(-spec.calcBarsCount).map(b=>[...priceFields.map(f=>b[f]),b.forming?'forming':b.missing?'missing':null])
        if(record.siteBars[c.timeframe])assert.deepEqual(inputRows,record.siteBars[c.timeframe])
        else record.siteBars[c.timeframe]=inputRows
        async function execute(bars){
          const model=await executeChart(page,sources[c.tag],bars,market,false,['Loop total'],[],[],'static',{},[],{logs:true,fullDiagnostic:true})
          return {status:model.status,...(model.status!=='model'&&{diagnostic:model.diagnostic??model.message??model.status}),
            logs:pineMessages(model.logs,new RegExp('^'+c.tag+'\\|')),
            plots:(model.plots?.['Loop total']??[]).map(p=>[p.time,p.value])}
        }
        const bars=native.map(r=>Object.fromEntries(priceFields.map((f,i)=>[f,r.prices[i]])))
        const output={native:await execute(bars),site:await execute(siteBars)}
        record.outputs[id]=output
        const result=loopCase(c,native,inputRows.slice(-(spec.sources[c.tag].calcBarsCount??spec.calcBarsCount)),output)
        report.cases.push(result)
        console.log(id,result.native.status,result.native.differences,result.scope.accepted.count,result.site.differences)
        if(c.tag==='CLX'){
          const run=async input=>{
            const model=await executeChart(page,sources[spec.diagnostic.tag],input,market,false,[],[],[],'static',{},[],{logs:true,fullDiagnostic:true})
            return {status:model.status,message:model.message??'',logs:model.logs}
          }
          const diagnostic={timeframe:c.timeframe,native:await run(bars),site:await run(siteBars)}
          record.diagnostics[c.timeframe]=diagnostic
          report.diagnostics.push(diagnostic)
        }
      }
    })
  }finally{feed.destroy()}
  const packed=gzipSync(JSON.stringify(record),{level:9})
  report.outputs={file:basename(details),sha256:sha(packed)}
  await writeFile(details,packed)
  await writeFile(out,JSON.stringify(report,null,2)+'\n')
  if(report.cases.some(c=>[c.native,c.site].some(r=>r.status!=='model'||r.differences)))process.exitCode=1
}

async function verifyLoopWorkspace(browser,base,cookies,renderedBuild,replayPath,output){
  const {expect}=require('playwright/test')
  const {nativeLoopRows,comparableTimes}=await contract()
  const {spec,fixture,fixtureHash,sources,captures,archive}=await reference()
  const replay=JSON.parse(await readFile(replayPath)),record=JSON.parse(gunzipSync(await verified(replay.outputs)))
  const labels={'1D':'日 K','1W':'週 K','1M':'月 K','1':'1 分','5':'5 分','10':'10 分','15':'15 分','30':'30 分','60':'60 分'}
  const charts=[],diagnostics=[]
  let build
  for(const [tag,ref] of Object.entries(spec.sources)){
    const context=await browser.newContext({viewport:{width:1440,height:900}})
    try{
      await context.addCookies(cookies)
      const page=await context.newPage(),logs=[],errors=[]
      page.on('console',m=>{if(m.text().includes(tag+'|'))logs.push({text:m.text()})})
      page.on('pageerror',e=>errors.push(e.message))
      await page.goto(base+'/?symbol=2330&mode=daily&date_mode=fixed&date='+spec.through)
      const open=page.getByRole('button',{name:'進階分析',exact:true})
      assert.equal(await open.evaluate(b=>b.nextElementSibling.textContent),'加入自選')
      await open.click()
      const panel=page.getByRole('dialog',{name:'進階分析',exact:true})
      await panel.getByText('分析截止 '+spec.through,{exact:true}).waitFor()
      const editor=panel.getByRole('textbox',{name:'Pine Script 原始碼'})
      const apply=panel.getByRole('button',{name:'套用到圖表',exact:true})
      await editor.fill(sources[tag]);await apply.click()
      for(const c of captures.filter(c=>c.tag===tag)){
        const frame=c.timeframe
        if(frame!=='1D')await panel.getByRole('button',{name:labels[frame],exact:true}).click()
        const normalized=line=>line.replace('|TWSE_DLY:2330|','|TWSE:2330|')
        const target=record.outputs[tag+'-'+frame].site.logs.map(normalized)
        const prices=record.siteBars[frame].slice(-(ref.calcBarsCount??spec.calcBarsCount))
        const rows=nativeLoopRows(archive[c.csv_sha256],spec,c)
        const common=new Set(comparableTimes(rows,prices).accepted)
        const selected=lines=>lines.filter(l=>common.has(Number(l.split('|')[3])))
        const pattern=new RegExp('^'+tag+'\\|TWSE:2330\\|'+frame+'\\|')
        const measure=lines=>({rows:lines.length,logs_sha256:sha(JSON.stringify(lines)),
          matchedRows:selected(lines).length,matched_sha256:sha(JSON.stringify(selected(lines)))})
        const expected=measure(target)
        assert.ok(common.size>0)
        assert.equal(expected.matchedRows,common.size)
        assert.equal(expected.matched_sha256,sha(JSON.stringify(rows.filter(r=>common.has(r.prices[0])).map(r=>normalized(r.line)))))
        const readout=()=>measure(pineMessages(logs,pattern).slice(-target.length))
        await expect.poll(readout,{timeout:60000,message:tag+' '+frame}).toEqual(expected)
        assert.equal(await editor.inputValue(),sources[tag])
        charts.push({tag,timeframe:frame,csv_sha256:c.csv_sha256,source_sha256:ref.sha256,...readout()})
        if(tag==='CLX'){
          const d=spec.diagnostic
          await editor.fill(sources[d.tag]);await apply.click()
          const alert=panel.getByRole('alert').filter({hasText:d.code})
          await alert.waitFor()
          const text=await alert.textContent()
          assert.ok([d.message,d.code,d.stack].every(s=>text.includes(s)),text)
          assert.equal(await editor.inputValue(),sources[d.tag])
          diagnostics.push({timeframe:frame,source_sha256:d.source.sha256,text})
          await editor.fill(sources[tag]);await apply.click()
          await alert.waitFor({state:'hidden'})
        }
      }
      assert.deepEqual(errors,[])
      const rendered=await renderedBuild(page)
      if(build)assert.deepEqual(rendered,build)
      build=rendered
    }finally{await context.close()}
  }
  assert.equal(build.runtime_sha256,replay.runtime_sha256)
  await writeFile(output,JSON.stringify({fixture,fixture_sha256:fixtureHash,site:spec.site,verificationStart:spec.verificationStart,
    through:spec.through,siteChart:'TWSE:2330',nativeChart:spec.chart,...build,charts,diagnostics},null,2)+'\n')
}
module.exports={verifyLoopWorkspace}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
