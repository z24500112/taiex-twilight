import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {logCertificates, probeCertificates} from '../scripts/pine-probe-certificates.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const hash = 'a'.repeat(64)

// A reports/ and testdata/ pair with one Pine Logs evidence file and its report.
function fixture(change = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pine-certificates-'))
  mkdirSync(join(root, 'reports')); mkdirSync(join(root, 'testdata'))
  const source = '//@version=6\nindicator("P v6 logs")\nif barstate.islast\n    log.info("x")\nplot(close)\n'
  writeFileSync(join(root, 'testdata', 'probe.pine'), source)
  const evidence = JSON.stringify({program: 'probe.pine', source_sha256: change.sourceSha ?? sha(source),
    logs: [{level: 'info', text: 'x'}], rows: [{kind: 'Functions', name: 'log.info'}]})
  writeFileSync(join(root, 'testdata', 'probe.json'), evidence)
  const report = {evidence: 'probe.json', evidence_sha256: change.evidenceSha ?? sha(evidence),
    runtime_sha256: hash, status: 'model', passed: change.passed ?? true}
  writeFileSync(join(root, 'reports', 'pine-v6-logs-probe.json'), JSON.stringify(report))
  return {root, directory: pathToFileURL(join(root, 'reports') + '/')}
}

test('a Pine Logs report certifies its evidence rows only for the same build and unchanged inputs', () => {
  const cases = [
    [{}, hash, true],
    [{}, 'b'.repeat(64), false],
    [{passed: false}, hash, false],
    [{evidenceSha: '0'.repeat(64)}, hash, false],
    [{sourceSha: '0'.repeat(64)}, hash, false],
  ]
  for (const [change, build, certified] of cases) {
    const {root, directory} = fixture(change)
    try {
      const certificates = logCertificates(directory, build)
      assert.equal(certificates.has('Functions|log.info'), certified, JSON.stringify(change) + ' ' + build.slice(0, 1))
      if (certified) assert.equal(certificates.get('Functions|log.info'), 'pine-v6-logs-probe.json · probe.pine')
    } finally { rmSync(root, {recursive: true, force: true}) }
  }
})

// A probe with one daily capture whose replay read the site's own prices.
function probeFixture({from, windowStart, availableFrom}) {
  const root = mkdtempSync(join(tmpdir(), 'pine-certificates-'))
  mkdirSync(join(root, 'reports')); mkdirSync(join(root, 'testdata'))
  const source = '//@version=6\nindicator("P v6 site")\nplot(close, "A")\n'
  writeFileSync(join(root, 'testdata', 'probe.pine'), source)
  const capture = Buffer.from('capture')
  writeFileSync(join(root, 'testdata', 'probe-1D.json.gz'), capture)
  const site = JSON.stringify({through: '2026-12-04', responses: {'/prices/2330?history=all': {status: 200, body: {available_from: availableFrom}}}})
  writeFileSync(join(root, 'testdata', 'site.json'), site)
  const index = JSON.stringify({program: 'probe.pine', source_sha256: sha(source), site: {file: 'site.json', sha256: sha(site)},
    captures: [{file: 'probe-1D.json.gz', packed_sha256: sha(capture), resolution: '1D', first: '1994-09-05'}],
    rows: [{kind: 'Semantics', name: 'adjusted', columns: ['A']}], ...(from && {from})})
  writeFileSync(join(root, 'testdata', 'probe.json'), index)
  const report = {index: 'probe.json', index_sha256: sha(index), source_sha256: sha(source), runtime_sha256: hash, window_start: windowStart,
    captures: [{status: 'model', columns: {A: {compared: 10, differences: 0, valid: 10}}}],
    rows: [{kind: 'Semantics', name: 'adjusted', passed: true, compared: 10, differences: 0}]}
  writeFileSync(join(root, 'reports', 'pine-v6-probe-probe.json'), JSON.stringify(report))
  return {root, directory: pathToFileURL(join(root, 'reports') + '/')}
}

test('a probe on the site prices may start at the first day the site holds, and no later', () => {
  const cases = [
    [{windowStart: '2020-12-31T16:00:00.000Z', availableFrom: '2021-08-02'}, true],
    [{from: '2021-08-02', windowStart: '2021-08-01T16:00:00.000Z', availableFrom: '2021-08-02'}, true],
    [{windowStart: '2021-08-01T16:00:00.000Z', availableFrom: '2021-08-02'}, false],
    [{from: '2021-09-01', windowStart: '2021-08-31T16:00:00.000Z', availableFrom: '2021-08-02'}, false],
    [{from: '2021-08-02', windowStart: '2021-09-01T16:00:00.000Z', availableFrom: '2021-08-02'}, false],
  ]
  for (const [change, certified] of cases) {
    const {root, directory} = probeFixture(change)
    try {
      assert.equal(probeCertificates(directory, hash).has('Semantics|adjusted'), certified, JSON.stringify(change))
    } finally { rmSync(root, {recursive: true, force: true}) }
  }
})
