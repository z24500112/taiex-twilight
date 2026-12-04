import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {logCertificates} from '../scripts/pine-probe-certificates.mjs'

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
