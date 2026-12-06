import assert from 'node:assert/strict'
import test from 'node:test'
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createRequire} from 'node:module'
import {pathToFileURL} from 'node:url'
import {lookCertificates} from '../scripts/pine-look-verdicts.mjs'

const require=createRequire(import.meta.url)
const {measureMarkers,measureColumns}=require('../scripts/pine-look-pixels.cjs')
const testdata=new URL('../../testdata/',import.meta.url)
const reports=new URL('../../reports/',import.meta.url)
const reviewName='pine-taiwan-v6-looks-20261206-verdicts.json'
const read=(url,name)=>readFileSync(new URL(name,url))
const review=JSON.parse(read(testdata,reviewName))
const fixture=JSON.parse(read(testdata,review.fixture))
const receipt=JSON.parse(read(reports,review.receipt))

// A copy of the reviewed files that a case may alter.
function workspace(change=()=>{}){
  const root=mkdtempSync(join(tmpdir(),'pine-looks-'))
  mkdirSync(join(root,'testdata'));mkdirSync(join(root,'reports'))
  const files=[review.fixture,fixture.market.file,...fixture.captures.flatMap(c=>[c.program,c.capture,...c.images.map(i=>i.file)]),
    ...review.site.map(s=>s.file)]
  for(const name of new Set(files))copyFileSync(new URL(name,testdata),join(root,'testdata',name))
  const copy={review:structuredClone(review),receipt:structuredClone(receipt)}
  change(copy,root)
  writeFileSync(join(root,'testdata',reviewName),JSON.stringify(copy.review))
  writeFileSync(join(root,'reports',review.receipt),JSON.stringify(copy.receipt))
  return pathToFileURL(join(root,'reports')+'/')
}
const certify=directory=>lookCertificates(directory,receipt.runtime_sha256,receipt.renderer_sha256)

test('the reviewed looks pass every matched row and leave the Pine Screener display pending',()=>{
  const certificates=certify(workspace())
  const matched=review.rows.filter(r=>r.verdict==='matched').map(r=>r.kind+'|'+r.name)
  assert.deepEqual([...certificates.keys()].sort(),matched.sort())
  assert.equal(certificates.size,17)
  assert.ok(!certificates.has('Constants|display.pine_screener'))
  assert.match(certificates.get('Constants|scale.left'),/pine-taiwan-v6-looks-legend\.json · 並排截圖 scale-left/)
  // Both chart backends drew every probe.
  assert.deepEqual([...new Set(receipt.charts.map(c=>c.backend))].sort(),['canvas2d','webgl2'])
})

test('another build, a changed chart or a failed measurement voids the review',()=>{
  assert.equal(lookCertificates(workspace(),receipt.runtime_sha256,'0'.repeat(64)).size,0)
  assert.equal(lookCertificates(workspace(),'0'.repeat(64),receipt.renderer_sha256).size,0)
  assert.equal(certify(workspace(copy=>{copy.review.site[0].sha256='0'.repeat(64)})).size,0)
  assert.equal(certify(workspace((copy,root)=>{writeFileSync(join(root,'testdata',copy.review.site[1].file),'changed')})).size,0)
  assert.equal(certify(workspace(copy=>{
    const markers=copy.receipt.charts.find(c=>c.id==='marker-widths')
    markers.measured.crosses[0].thickness+=1
  })).size,0)
  assert.equal(certify(workspace(copy=>{
    const columns=copy.receipt.charts.find(c=>c.id==='column-widths')
    columns.measured.gaps={2:10}
  })).size,0)
  // A probe drawn on one backend only does not certify its rows.
  const single=certify(workspace(copy=>{copy.receipt.charts=copy.receipt.charts.filter(c=>c.id!=='lines'||c.backend==='webgl2')}))
  assert.ok(!single.has('Constants|plot.style_line')&&single.has('Constants|plot.style_area'))
  // A row the review leaves pending stays open.
  const pending=certify(workspace(copy=>{copy.review.rows.find(r=>r.name==='scale.none').verdict='pending'}))
  assert.ok(!pending.has('Constants|scale.none')&&pending.has('Constants|scale.left'))
})

test('TradingView snapshots measure as recorded in the receipt',()=>{
  for(const capture of fixture.captures)for(const image of capture.images.filter(i=>i.region)){
    const bytes=read(testdata,image.file)
    const native=receipt.charts.find(c=>c.id===capture.id&&c.bars===image.bars).native
    assert.deepEqual(capture.id==='marker-widths'?measureMarkers(bytes,image.region):measureColumns(bytes,image.region),native)
  }
  const markers=receipt.charts.find(c=>c.id==='marker-widths').native
  // linewidth 10, 6, 4, 3, 2, 1 from the top: arms 3t long and t thick.
  assert.deepEqual(markers.crosses.map(c=>[c.height,c.thickness]),[[45,15],[27,9],[18,6],[12,4],[9,3],[3,1]])
  assert.deepEqual(markers.circles.map(c=>c.width),[31,19,13,9,7,5])
})
