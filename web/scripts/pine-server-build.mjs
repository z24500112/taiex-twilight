// The Pine engine's files for the server, written apart from the web build:
//   pine-runtime.js        the stock page's Pine worker
//   pine-screen-host.cjs   the Node host that runs it on one stock at a time
//   pine-markers-addon.js  the reading of the texts a script can draw
// The Pine script notification service runs them from PINE_DIR. They do not
// depend on the web build's mode: a site whose pages do not offer the Pine
// workspace yet can still calculate notifications on the server.
//
//   node --experimental-strip-types scripts/pine-server-build.mjs <directory>
import {createHash} from 'node:crypto'
import {mkdirSync, writeFileSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {markersAddonBundle, screenHostBundle, workerBundle} from '../pine-worker-build.ts'

const out = process.argv[2]
if (!out) {
  console.error('usage: node --experimental-strip-types scripts/pine-server-build.mjs <directory>')
  process.exit(2)
}
const directory = resolve(out)
mkdirSync(directory, {recursive: true})
const runtime = await workerBundle()
writeFileSync(join(directory, 'pine-runtime.js'), runtime)
writeFileSync(join(directory, 'pine-screen-host.cjs'), await screenHostBundle())
writeFileSync(join(directory, 'pine-markers-addon.js'), await markersAddonBundle())
// The same hash the host reports and each run records.
console.log('pine-runtime.js sha256 ' + createHash('sha256').update(runtime).digest('hex'))
console.log('Pine server files written to ' + directory)
