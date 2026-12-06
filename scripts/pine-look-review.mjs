// node scripts/pine-look-review.mjs <receipt.json>
//
// After reviewing the stock page's charts of a looks receipt side by side with
// TradingView's snapshots, keep them: every chart (and its measured plot
// layers) is copied into testdata under the review's names, the review's site
// list is rewritten with their digests, and the receipt becomes
// reports/pine-taiwan-v6-looks-legend.json. The rows' verdicts in the review
// are written by hand; a chart whose digest changes has to be looked at again.
import {createHash} from 'node:crypto'
import {copyFileSync,readFileSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'

const sha256=bytes=>createHash('sha256').update(bytes).digest('hex')
const [receiptPath]=process.argv.slice(2)
if(!receiptPath)throw Error('usage: node scripts/pine-look-review.mjs <receipt.json>')
const reviewFile='testdata/pine-taiwan-v6-looks-20261206-verdicts.json'
const review=JSON.parse(readFileSync(reviewFile,'utf8'))
const receipt=JSON.parse(readFileSync(receiptPath,'utf8'))
if(receipt.fixture!==review.fixture||receipt.fixture_sha256!==review.fixture_sha256)throw Error('The receipt draws another fixture')
const keep=(name,digest)=>{
  const bytes=readFileSync(join(dirname(receiptPath),name))
  if(sha256(bytes)!==digest)throw Error('Digest of '+name+' differs from the receipt')
  const file='pine-site-taiwan-v6-looks-20261206-'+name.replace(/^looks-/,'')
  copyFileSync(join(dirname(receiptPath),name),join('testdata',file))
  return {png:name,file,sha256:digest}
}
review.site=receipt.charts.flatMap(chart=>[keep(chart.png,chart.png_sha256),...chart.layers?[keep(chart.layers,chart.layers_sha256)]:[]])
writeFileSync(reviewFile,JSON.stringify(review,null,1)+'\n')
writeFileSync('reports/'+review.receipt,readFileSync(receiptPath))
console.log(review.site.length,'charts kept for',receipt.renderer_sha256.slice(0,8))
