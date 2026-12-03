const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {input, sha, verified} = require('./pine-taiwan-market.cjs')
const {withPineBrowser} = require('./pine-test-browser.cjs')
const volume = require('./pine-taiwan-signed-volume.cjs')

const fixture = 'pine-tv-taiwan-signed-volume-repeat-20261129.json'

async function main() {
  const [preview, out] = process.argv.slice(2)
  assert.ok(preview && out, 'Pass a preview directory and report path')
  const state = await volume.data()
  const raw = await input(fixture), spec = JSON.parse(raw)
  assert.equal(spec.signedFixture.file, volume.fixture)
  assert.equal(sha(state.raw), spec.signedFixture.sha256)
  for (const field of ['version','through','layout','chartNumber','session','timezone','chartType','adjustForDividends','titles','library']) {
    assert.deepEqual(spec[field], state.spec[field])
  }
  assert.deepEqual(spec.sources.direct, state.spec.sources.direct)
  assert.equal((await verified(spec.sources.direct)).toString('utf8'), state.sources.direct)
  const report = {fixture, fixture_sha256:sha(raw), priorFixture:spec.signedFixture, cases:[]}
  await withPineBrowser(preview, async (page, hash) => {
    report.runtime_sha256 = hash
    for (const ref of spec.captures) {
      const prior = state.spec.captures.find(c => c.id === ref.prior)
      for (const field of ['source','symbol','requested','timeframe']) assert.equal(ref[field], prior[field])
      const rows = await volume.observations(ref, spec.titles)
      const priorRows = state.captures.get(prior.id)
      const byTime = new Map(priorRows.map(row => [row.bar.time, row]))
      const overlap = rows.filter(row => byTime.has(row.bar.time))
      const changed = {}
      for (const row of overlap) {
        const older = byTime.get(row.bar.time)
        for (const field of ['time','open','high','low','close']) {
          if (row.bar[field] !== older.bar[field]) changed[field] = (changed[field] ?? 0) + 1
        }
        row.values.forEach((value, i) => {
          const title = spec.titles[i]
          if (value !== older.values[i]) changed[title] = (changed[title] ?? 0) + 1
        })
      }
      assert.deepEqual([overlap.length, rows.length-overlap.length, priorRows.length-overlap.length, changed],
        [ref.comparedBars, ref.currentOnly, ref.earlierOnly, ref.differences])
      assert.equal(ref.byteIdentical, ref.csv_sha256 === prior.csv_sha256)
      if (ref.timeframe === '1') {
        // The long one-minute history comes from a separate Pine Logs export.
        const archive = state.nativeMarkets.get(volume.key(ref.symbol,'1'))
        const minutes = new Map(archive.map(bar => [bar.time, bar]))
        for (const row of rows) for (const field of volume.fields) {
          assert.equal(row.bar[field], minutes.get(row.bar.time)?.[field], field)
        }
      }
      state.captures.set(ref.id, rows)
      const native = await volume.execute(page, state, ref, 'native')
      const site = await volume.execute(page, state, ref, 'site')
      report.cases.push(volume.entry(state, ref, native, site))
      console.log(ref.id, report.cases.at(-1).native.status, report.cases.at(-1).native.differences)
    }
  })
  report.totals = volume.totals(report.cases)
  await writeFile(out, JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify(report.totals))
  if (report.cases.some(c => [c.native,c.sameInputs].some(run => run.status !== 'model' || run.differences))) process.exitCode = 1
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode=1 })
