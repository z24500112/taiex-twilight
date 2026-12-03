// node --experimental-strip-types scripts/pine-taiwan-legacy-ranks.cjs <preview> <report> <API receipt> [before-report]
const { replayLegacyCharts } = require('./pine-taiwan-legacy-type-checks.cjs')

replayLegacyCharts('pine-tv-taiwan-legacy-ranks-20261126.json')
  .catch(error=>{ console.error(error); process.exitCode = 1 })
