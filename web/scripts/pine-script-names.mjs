import {createHash} from 'node:crypto'
import {gunzipSync} from 'node:zlib'
import {isDeepStrictEqual} from 'node:util'
import {messagesFromCSV} from '../tests/browser/pine-logs.cjs'

export const nameBaseline = {
  file:'pine-site-taiwan-script-names-20261202-before.json.gz',
  sha256:'5d7bdca03fceb9b26d8843996eabf96f3d2955266653bf5378b4020faf0218b1',
}
const fixture='pine-tv-taiwan-script-names-20261202.json'
const fixtureHash='51d810b1630963314b37624d8335f1d4f1f2297ee619ea3455f36a0f9167e863'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')

export function formatNativeNameDiagnostic(marker) {
  const position=marker.label.match(/, Error at (\d+):(\d+)\.\s*$/)
  if (!position) throw Error('The native diagnostic has no source position')
  return '第 '+position[1]+' 行，第 '+position[2]+' 欄：'+marker.text.replace(/\s*\(CE(\d+)\)$/,' (CE$1)')
}

// Native classification is independent of which worker currently serves
// the chart. A report from another build cannot certify the site diagnostics.
export function nativeScriptNames(read) {
  const raw=read(fixture,fixtureHash)
  if (!raw) return
  const spec=JSON.parse(raw), records=read(spec.diagnostics.file,spec.diagnostics.sha256)
  if (!records) return
  const diagnostics=JSON.parse(records), names=new Map()
  for (const {id,markers} of diagnostics) {
    if (['variables','box-styles','outside-local','outside-block'].includes(id)) continue
    const label=markers[0].text.match(/(?:identifier "|reference '|input ")([^"']+)["']/)?.[1]
    if (!label || names.has(label)) return
    names.set(label,id)
  }
  if (names.size!==28 || diagnostics.length!==32) return
  return {spec,diagnostics,names}
}

export function verifyScriptNames(report,hash,read,oracle=nativeScriptNames(read)) {
  if (!oracle || !report || report.fixture!==fixture || report.fixture_sha256!==fixtureHash ||
      !/^[a-f0-9]{64}$/.test(report.runtime_sha256) || hash && report.runtime_sha256!==hash ||
      !Array.isArray(report.examples) || !Array.isArray(report.diagnostics) || !isDeepStrictEqual(report.before,nameBaseline)) return
  const {spec,diagnostics,names}=oracle, get=ref=>read(ref.file,ref.sha256)
  if (!isDeepStrictEqual(report.site,spec.site) || !isDeepStrictEqual(report.periodCalendars,spec.periodCalendars) ||
      !Object.values(spec.sources).every(get) || !get(spec.periodCalendars)) return
  const siteBytes=get(spec.site), beforeBytes=get(nameBaseline)
  if (!siteBytes || !beforeBytes) return
  const exchange=JSON.parse(siteBytes),baseBytes=get(exchange.base)
  if (!baseBytes || !get(JSON.parse(baseBytes).inputs) || !get(exchange.api.verified)) return
  const before=JSON.parse(gunzipSync(beforeBytes))
  if (before.fixture_sha256!==fixtureHash || !isDeepStrictEqual(before.examples,report.examples) ||
      report.examples.length!==spec.captures.length || report.diagnostics.length!==diagnostics.length ||
      sha(JSON.stringify({examples:report.examples,diagnostics:report.diagnostics}))!==
        'f98365d9ee478a8f2382e4ab65d75eb3d5bcd5534da414c77051e233af0e4602') return
  const seen=new Set()
  let native=0, site=0
  for (const [i,ref] of spec.captures.entries()) {
    const packed=get(ref),run=report.examples[i]
    if (!packed || run.id!==ref.id || run.csv_sha256!==ref.csv_sha256) return
    const csv=gunzipSync(packed),lines=messagesFromCSV(csv.toString('utf8'))
    if (sha(csv)!==ref.csv_sha256 || lines.length!==16 || run.control.output_sha256!==sha(JSON.stringify(lines)) ||
        run.control.status!=='model' || run.control.compared.length!==lines.length || run.control.differences.length ||
        run.site.status!=='model' || run.site.compared.length+run.site.excluded.length!==lines.length ||
        run.site.differences.length) return
    if (!seen.has(ref.csv_sha256)) {seen.add(ref.csv_sha256);native+=lines.length;site+=run.site.compared.length}
  }
  for (const [i,{id,markers}] of diagnostics.entries()) {
    const d=report.diagnostics[i], messages=[...new Set(markers.map(formatNativeNameDiagnostic))]
    if (d.id!==id || d.status!=='diagnostic' || d.prepared || d.message!==messages.join('\n') ||
        d.matched.length!==messages.length || !d.matched.every(Boolean) || before.diagnostics[i]?.id!==id ||
        before.diagnostics[i].matched.some(Boolean)) return
  }
  if (seen.size!==12 || native!==192 || site!==168) return
  return {names,native,site}
}
