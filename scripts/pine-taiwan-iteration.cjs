const {replayLogCases}=require('./pine-taiwan-format-types.cjs')

replayLogCases({manifest:'pine-tv-taiwan-iteration-20261126.json',quoteTag:'PITQ',valueTag:'PITV',plotTitle:'PIT Close'})
  .catch(error=>{console.error(error);process.exitCode=1})
