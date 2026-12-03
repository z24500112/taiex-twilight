// Usage: node --experimental-strip-types scripts/pine-taiwan-close-oca.cjs <preview> <report> <site API log> [baseline report]
const { main } = require('./pine-taiwan-strategy-replay.cjs')

main('pine-tv-taiwan-close-oca-20261125.json', 'TWOCA').catch(error => {
  console.error(error)
  process.exitCode = 1
})
