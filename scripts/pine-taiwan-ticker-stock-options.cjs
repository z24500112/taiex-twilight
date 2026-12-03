// Usage: node --experimental-strip-types scripts/pine-taiwan-ticker-stock-options.cjs <preview> <report> [before-report]
const {runTickerReplay} = require('./pine-taiwan-ticker-inherit.cjs')

const [dist,output,before]=process.argv.slice(2)
const requestInputs={raw:'rawDay',flaggedDaily:'rawDay',flaggedWeek:'rawWeek',defaultWeek:'rawWeek',
  splitWeek:'splitWeek',inheritedDay:'rawDay',cashDay:'chart',standardWeek:'splitWeek',
  split:'splitDay',bareToRaw:'rawDay',standardized:'splitDay'}
const expected={models:7,quotesCompared:3707,quoteDifferences:0,idsCompared:111,idDifferences:0,
  diagnosticsEqual:14,diagnosticsPending:['conditional-series-v6']}
runTickerReplay({dist,output,before,reference:'pine-tv-taiwan-ticker-stock-options-20261126.json',requestInputs,expected})
  .catch(error=>{console.error(error);process.exitCode=1})
