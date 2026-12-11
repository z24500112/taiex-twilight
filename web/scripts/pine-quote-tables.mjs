import {createHash} from 'node:crypto'
import {gunzipSync} from 'node:zlib'
import {isDeepStrictEqual} from 'node:util'
import {messagesFromCSV} from '../tests/browser/pine-logs.cjs'

const fixture='pine-tv-taiwan-table-cells-20261202.json'
const fixtureHash='a5bd74039fe2ff63f6dbe700c38681611c92a5b8779ab96290c156a317209ca1'
const oracleHash='8f2d724b2c8c4eb6e02d4e82ddcd110022891646a5ae864fd67722eb7710224c'
const beforeHash='5c04c60abcea1f620fe49f7238d2dbda3ebcb56fecd35019ca85dddfb9ceb7e2'
const digest=value=>createHash('sha256').update(value).digest('hex')
const validHash=value=>/^[a-f0-9]{64}$/.test(value)

export const quoteTableFunctions=new Set([
  'table.cell_set_bgcolor','table.cell_set_height','table.cell_set_text','table.cell_set_text_color',
  'table.cell_set_text_font_family','table.cell_set_text_formatting','table.cell_set_text_halign',
  'table.cell_set_text_size','table.cell_set_text_valign','table.cell_set_tooltip','table.cell_set_width',
  'table.set_bgcolor','table.set_border_color','table.set_border_width','table.set_frame_color',
  'table.set_frame_width','table.set_position',
])

export function verifyQuoteTables(run,view,runtime,renderer,read) {
  if(!run || !view || ![run,view].every(r=>r.fixture===fixture && r.fixture_sha256===fixtureHash) ||
      !validHash(run.runtime_sha256) || run.runtime_sha256!==view.runtime_sha256 ||
      runtime && runtime!==run.runtime_sha256 || !validHash(view.renderer_sha256) ||
      renderer && renderer!==view.renderer_sha256 ||
      digest(JSON.stringify([run.cases,run.repeated,run.images]))!==oracleHash)return
  const raw=read(fixture,fixtureHash)
  const baseline=read('pine-site-taiwan-table-cells-20261202-before.json.gz',beforeHash)
  if(!raw || !baseline)return
  const spec=JSON.parse(raw),before=JSON.parse(gunzipSync(baseline))
  if(![spec.source,spec.logs,spec.site,spec.periodCalendars,spec.stockHistory.inputs,spec.stockHistory.api,...spec.images]
    .every(ref=>read(ref.file,ref.sha256)))return
  if(before.renderer_sha256===view.renderer_sha256 || before.charts.length!==8 ||
    !before.charts.every(c=>c.differences.some(d=>d.name==='name-column-width')))return
  const seen=new Set(),modes=new Map()
  if(!Array.isArray(view.charts) || view.charts.length!==8)return
  for(const chart of view.charts){
    const key=chart.backend+'/'+chart.id, image=spec.images.find(i=>i.id===chart.id && i.id.startsWith('otc-'))
    if(!['webgl2','canvas2d'].includes(chart.backend) || !image || seen.has(key) ||
      chart.reference!==image.sha256 || chart.actualTooltip!==image.priceCellTooltip ||
      chart.price!=='562.00' || chart.shares!=='154000' || !isDeepStrictEqual(chart.differences,[]) ||
      !chart.measured?.descriptionClipped || !validHash(chart.measured.grid_sha256) ||
      !validHash(chart.png_sha256) || !read('pine-site-taiwan-table-cells-20261202-'+chart.backend+'-'+chart.id+'.png',chart.png_sha256))return
    seen.add(key)
    modes.set(key,chart.measured.grid_sha256)
  }
  for(const backend of ['canvas2d','webgl2']){
    const get=id=>modes.get(backend+'/otc-'+id)
    if(get('setters')!==get('direct') || get('setters')!==get('clear') || get('setters')===get('overwrite'))return
  }
  return {native:560,site:422,excluded:138,snapshots:view.charts.length}
}

export function verifyTableRows(run,view,runtime,renderer,read) {
  const name='pine-tv-taiwan-table-row-metrics-20261202.json'
  const hash='c9fda5c87238d0792c86a476f3dba8c55da5a0679d99e654d1ca79298a8fb9ee'
  if (![run,view].every(r=>r?.fixture===name && r.fixture_sha256===hash) ||
      !validHash(run.runtime_sha256) || run.runtime_sha256!==view.runtime_sha256 ||
      runtime && runtime!==run.runtime_sha256 || !validHash(view.renderer_sha256) ||
      renderer && renderer!==view.renderer_sha256) return
  if (digest(JSON.stringify([run.cases,run.repeated]))!=='1c4f1e3b7a19596754ec3406b592cc596daecf311eab880f2d544dc08d5f3c14' ||
      digest(JSON.stringify([view.charts,view.borders]))!=='8883eeea0d52c6c64940a6a093e29c3ad9ee7370b0680ab510df69acd017597a') return
  const raw=read(name,hash)
  const before=read('pine-site-taiwan-table-row-metrics-20261202-before.json.gz',
    '6699b53226976757704e9e6320b1932fae846ddb8ccbcf9ff770068fc1f8f884')
  if (!raw || !before || JSON.parse(gunzipSync(before)).renderer_sha256===view.renderer_sha256) return
  const spec=JSON.parse(raw), refs=[spec.source,spec.logs,spec.marketReference,spec.borders.source,spec.borders.log,...spec.images,...spec.borders.images]
  if (!refs.every(ref=>read(ref.file,ref.sha256))) return
  const market=JSON.parse(read(spec.marketReference.file,spec.marketReference.sha256))
  if (![market.site,market.periodCalendars,market.stockHistory.inputs,market.stockHistory.api].every(ref=>read(ref.file,ref.sha256))) return
  const charts=[...view.charts,...view.borders]
  for (const item of charts) {
    const image=spec.images.find(i=>i.id===item.id && i.source==='chart') ??
      spec.borders.images.find(i=>i.id===item.id && i.maximized)
    if (!image || item.reference!==image.sha256 || item.differences.length ||
        !read('pine-site-taiwan-table-row-metrics-20261202-'+item.backend+'-'+item.id+'.png',item.png_sha256)) return
  }
  const count=(kind,field)=>run.cases.reduce((n,r)=>n+r[kind][field].length,0)
  return {native:count('control','compared'),site:count('site','compared'),excluded:count('site','excluded'),
    snapshots:charts.length,rows:charts.reduce((n,r)=>n+r.measured.flat().length,0)}
}

export function verifyTableIndices(run,view,runtime,renderer,read) {
  const name='pine-tv-taiwan-table-indices-20261202.json'
  const hash='8687cb9ffa2c12276fe48ab8c135c1deb464b0c90e5cad6cad8efd2f20237659'
  if (![run,view].every(r=>r?.fixture===name && r.fixture_sha256===hash) ||
      !validHash(run.runtime_sha256) || run.runtime_sha256!==view.runtime_sha256 ||
      runtime && runtime!==run.runtime_sha256 || !validHash(view.renderer_sha256) ||
      renderer && renderer!==view.renderer_sha256 || !Array.isArray(view.charts) ||
      digest(JSON.stringify(view.charts))!=='87c30afa2675cc29108aff9cd362109ed3447cc54a0f9d7c9aa623267433ecc3') return
  const raw=read(name,hash)
  if (!raw) return
  const spec=JSON.parse(raw),artifact=ref=>read(ref.file,ref.sha256)
  const obs=artifact(spec.observations),logs=artifact(spec.logs),market=artifact(spec.marketReference)
  if (!obs || !logs || !market || !spec.images.every(artifact)) return
  for (const chart of view.charts) {
    const original=spec.images.find(img=>img.id===chart.id)
    if (chart.reference!==original?.sha256 ||
        !read('pine-site-taiwan-table-indices-20261202-'+chart.backend+'-'+chart.id+'.png',chart.png_sha256)) return
  }
  const quotes=JSON.parse(market)
  if (![quotes.stockHistory.inputs,quotes.stockHistory.api,quotes.site,quotes.periodCalendars].every(artifact)) return
  const site=JSON.parse(artifact(quotes.site))
  if (!artifact(site.base) || !artifact(site.api.verified) || !artifact(JSON.parse(artifact(site.base)).inputs)) return
  const native=JSON.parse(gunzipSync(obs)),csv=JSON.parse(gunzipSync(logs))
  const control=messagesFromCSV(csv[spec.csvByCase['control-base']])
  const times=control.map(line=>Number(line.split('|')[4]))
  if (!isDeepStrictEqual(run.siteInput,{compared:times,excluded:[]}) ||
      run.cases?.length!==native.attempts.length || native.confirmed.length!==38) return
  const confirmed=new Map(native.confirmed.map(c=>[c.id,c])),names=new Set()
  // Pixel counts and locations come from the two positive controls and the
  // skipped setter on the same layout. The manifest pins all five PNGs.
  const origin={pixels:2172,cells:[[0,0]]}
  const paint={'origin-bg':origin,'missing-col-bg':origin,'missing-row-bg':origin,
    'inside-bg':{pixels:2030,cells:[[1,2]]},'skip-bg':{pixels:0,cells:[]}}
  if (!isDeepStrictEqual(run.images,paint)) return
  for (const [i,entry] of native.attempts.entries()) {
    const row=run.cases[i], d=confirmed.get(entry.id)
    if (row?.id!==entry.id || row.source_sha256!==digest(entry.source)) return
    let editorHash=2166136261
    for(let pos=0;pos<entry.source.length;pos++)editorHash=Math.imul(editorHash^entry.source.charCodeAt(pos),16777619)
    if ((editorHash>>>0).toString(16).padStart(8,'0')!==entry.editorFNV) return
    names.add('table.'+entry.source.match(/\.(cell_set_\w+)\(/)[1])
    let expectedLog,expectedPlot
    if (d) {
      if (entry.editorFNV!==d.editorFNV || !isDeepStrictEqual(row.nativeDiagnostic,{code:d.code,msg:d.msg,stack:d.stack})) return
    } else {
      const csvHash=spec.csvByCase[entry.id]
      if (row.csv_sha256!==csvHash || digest(csv[csvHash])!==csvHash) return
      const lines=messagesFromCSV(csv[csvHash])
      expectedLog=digest(JSON.stringify(lines))
      expectedPlot=digest(JSON.stringify(lines.map(line=>{
        const parts=line.split('|')
        return [Number(parts[4]),Number(parts[9])]
      })))
    }
    for (const result of [row.control,row.site]) {
      if (!isDeepStrictEqual(result?.differences,[])) return
      if (d) {
        if (result.status!=='diagnostic' || !result.message?.includes(d.code+' · '+d.msg) ||
            !d.stack.every(frame=>result.message.includes(frame))) return
      } else if (result.status!=='model' || result.rows!==times.length || result.output_sha256!==expectedLog ||
          result.plot_sha256!==expectedPlot || paint[entry.id] && !isDeepStrictEqual(result.blueCells,paint[entry.id].cells)) return
    }
  }
  return {names,diagnostics:confirmed.size,rows:Object.keys(spec.csvByCase).length*times.length,snapshots:view.charts.length}
}
