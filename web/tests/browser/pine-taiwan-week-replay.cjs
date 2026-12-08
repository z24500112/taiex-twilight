const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, sha, verified} = require('./pine-taiwan-market.cjs')
const {chartBar, workerFeeds} = require('./pine-taiwan-adjusted-weeks.cjs')
const {executeChart, withPineBrowser} = require('./pine-test-browser.cjs')
const {pineMessages} = require('./pine-logs.cjs')

// The capture date names the stock page capture and worker replay of the
// adjusted weeks this replay repeats: 20261208 for the current build.
async function replay(dist, output, capture = '20261208') {
  assert.ok(dist && output, 'Expected the preview build directory and output JSON path')
  const name = 'pine-tv-taiwan-week-replay-20261203.json'
  const bytes = await input(name), spec = JSON.parse(bytes)
  const original = JSON.parse(await verified(spec.parent))
  const {replayEditorText} = await import('../../scripts/pine-week-replay.mjs')
  const values = replayEditorText(await verified(spec.sources.values),'values',spec)
  const bounds = replayEditorText(await verified(spec.sources.bounds),'bounds',spec)
  assert.deepEqual(spec.sources.values, original.source)
  const prior = 'pine-site-taiwan-adjusted-weeks-' + capture + '-'
  const workspaceBytes = await input(prior + 'workspace.json.gz')
  const workspace = JSON.parse(gunzipSync(workspaceBytes))
  const priorResult = JSON.parse(gunzipSync(await input(prior + 'after.json.gz')))
  assert.equal(priorResult.workspace.sha256, sha(workspaceBytes))
  assert.equal(workspace.fixture_sha256, spec.parent.sha256)
  const calendar = JSON.parse(await verified(original.site.calendar))
  const settings = {logs:true, fullDiagnostic:true, calendars:Object.groupBy(calendar, d=>d.date.slice(0,4))}
  const feeds = workerFeeds(workspace.sources, workspace.symbolInfo)
  const receipt = {fixture:name, fixture_sha256:sha(bytes), editor_sha256:{values:sha(values),bounds:sha(bounds)},
    workspace:priorResult.workspace, charts:{}}
  await withPineBrowser(dist, async (page, hash) => {
    receipt.runtime_sha256 = hash
    for (const [id, chart] of Object.entries(workspace.charts)) {
      const [stock, timeframe] = id.split('/')
      const symbol = 'TWSE:' + stock, bars = chart.bars.map(chartBar)
      const market = {symbol, timeframe, session:spec.session, symbolInfo:workspace.symbolInfo[symbol]}
      const run = async (source, titles) => {
        const result = await executeChart(page, source, bars, market, false, titles, feeds, [], 'static', {}, [], settings)
        assert.equal(result.status, 'model', id + ' ' + (result.message ?? result.status))
        return result
      }
      const titles = ['TSMC weekly SMA 20', 'United printed weekly SMA 20']
      const model = await run(values, titles)
      const logs = pineMessages(model.logs, /^CW6\|/)
      const plots = titles.map(title=>model.plots[title].map(p=>[p.time,p.value]))
      assert.deepEqual(logs, chart.logs, id + ' rerun versus individual stock page')
      assert.deepEqual(plots, priorResult.outputs[id].site.plots, id + ' rendered series')
      const diagnostic = await run(bounds, ['Host close'])
      const observed = pineMessages(diagnostic.logs, /^WB6\|/)
      assert.equal(observed.length, 3, id + ' final three bars')
      receipt.charts[id] = {rows:logs.length, logs_sha256:sha(JSON.stringify(logs)),
        plots_sha256:sha(JSON.stringify(plots)), bounds:observed}
    }
  })
  await writeFile(output, JSON.stringify(receipt, null, 2)+'\n')
}

if (require.main===module) replay(...process.argv.slice(2)).catch(err=>{console.error(err);process.exitCode=1})
