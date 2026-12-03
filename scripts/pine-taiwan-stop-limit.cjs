// Usage: node --experimental-strip-types scripts/pine-taiwan-stop-limit.cjs <preview> <report> <site API log> [baseline report]
const { main } = require('./pine-taiwan-strategy-replay.cjs')

main('pine-tv-taiwan-stop-limit-20261125.json', 'TWSL').catch(error => {
  console.error(error)
  process.exitCode = 1
})
