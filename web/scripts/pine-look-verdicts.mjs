// Coverage certificates from the side-by-side review of chart looks.
//
// testdata/pine-tv-taiwan-v6-looks-<date>.json indexes TradingView chart
// snapshots of small v6 probes (one plot style, price scale, display or pane
// placement each) on TWSE:2330 daily bars. web/tests/browser/pine-looks-workspace.cjs
// draws the same probes on the stock page with the same bars and visible bars,
// on both chart backends, and writes reports/pine-taiwan-v6-looks-legend.json;
// the marker and column probes are also measured in device pixels there. The
// review in testdata/pine-taiwan-v6-looks-<date>-verdicts.json records, for
// each coverage row, which probes were compared and whether the two charts draw
// it the same way (colours of the stock chart's own theme excluded).
//
// A row passes when the receipt was produced by the build being checked, every
// native and site image still has its recorded digest, the review names the
// receipt's images, the measured probes agree with TradingView, and the review
// found the row's charts alike.
import {createHash} from 'node:crypto'
import {existsSync,readFileSync} from 'node:fs'
import {isDeepStrictEqual} from 'node:util'

const sha256=bytes=>createHash('sha256').update(bytes).digest('hex')

function measuredAlike(chart){
  const {measured,native}=chart
  if(!measured||!native)return false
  if(chart.id==='marker-widths'){
    return isDeepStrictEqual(measured.crosses,native.crosses)&&measured.circles?.length===native.circles?.length&&
      measured.circles.every((c,i)=>Math.abs(c.width-native.circles[i].width)<=1&&Math.abs(c.height-native.circles[i].height)<=1)
  }
  const widths=Object.keys(measured.widths??{}).map(Number)
  return isDeepStrictEqual(Object.keys(measured.gaps??{}),['1'])&&measured.columns>=10&&widths.length>0&&
    widths.every(w=>w>=Math.floor(measured.pitch)-1&&w<=Math.ceil(measured.pitch)-1)
}

export function lookCertificates(parityDirectory,hash,rendererHash,verdictFile='pine-taiwan-v6-looks-20261206-verdicts.json'){
  const certificates=new Map()
  const testdata=name=>new URL('../testdata/'+name,parityDirectory)
  const pinned=(name,digest)=>{
    if(!name||!existsSync(testdata(name)))return
    const bytes=readFileSync(testdata(name))
    return sha256(bytes)===digest?bytes:undefined
  }
  if(!existsSync(testdata(verdictFile)))return certificates
  const review=JSON.parse(readFileSync(testdata(verdictFile),'utf8'))
  const receiptFile=new URL(review.receipt??'',parityDirectory)
  if(!review.receipt||!existsSync(receiptFile))return certificates
  const receipt=JSON.parse(readFileSync(receiptFile,'utf8'))
  if(!/^[a-f0-9]{64}$/.test(receipt.runtime_sha256??'')||!/^[a-f0-9]{64}$/.test(receipt.renderer_sha256??''))return certificates
  if(hash&&receipt.runtime_sha256!==hash||rendererHash&&receipt.renderer_sha256!==rendererHash)return certificates
  const fixtureBytes=pinned(review.fixture,review.fixture_sha256)
  if(!fixtureBytes||receipt.fixture!==review.fixture||receipt.fixture_sha256!==review.fixture_sha256)return certificates
  const fixture=JSON.parse(fixtureBytes)
  if(receipt.market_sha256!==fixture.market?.sha256||!pinned(fixture.market.file,fixture.market.sha256))return certificates
  const captures=new Map(fixture.captures.map(c=>[c.id,c]))
  for(const capture of captures.values()){
    if(!pinned(capture.program,capture.source_sha256)||!pinned(capture.capture,capture.packed_sha256))return certificates
    if(!capture.images.every(image=>pinned(image.file,image.sha256)))return certificates
  }
  // Every chart of the receipt is kept in testdata under the name the review
  // gives it, with the digest the receipt recorded.
  const site=new Map((review.site??[]).map(entry=>[entry.png,entry]))
  for(const chart of receipt.charts??[]){
    const entry=site.get(chart.png)
    if(!entry||entry.sha256!==chart.png_sha256||!pinned(entry.file,entry.sha256))return certificates
    if(chart.region){
      const layers=site.get(chart.layers)
      if(!layers||layers.sha256!==chart.layers_sha256||!pinned(layers.file,layers.sha256)||!measuredAlike(chart))return certificates
    }
  }
  const backends=new Set((receipt.charts??[]).map(c=>c.backend))
  for(const row of review.rows??[]){
    if(row.verdict!=='matched'||!row.captures?.length)continue
    const complete=row.captures.every(id=>{
      const capture=captures.get(id)
      return capture&&capture.rows.some(r=>r.kind===row.kind&&r.name===row.name)&&[...backends].every(backend=>
        capture.images.every(image=>receipt.charts.some(c=>c.id===id&&c.bars===image.bars&&c.backend===backend)))
    })
    if(!complete||backends.size<2)continue
    certificates.set(row.kind+'|'+row.name,review.receipt+' · 並排截圖 '+row.captures.join('、'))
  }
  return certificates
}
