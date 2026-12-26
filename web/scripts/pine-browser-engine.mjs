// The release check of the Rust engine the stock page runs (pine-engine.wasm,
// with its worker pine-rust-worker.js): the report that
// tests/browser/pine-browser-engine.cjs writes must be of these very files and
// the JavaScript engine beside them, and must have found nothing unexplained.
import {createHash} from 'node:crypto'
import {existsSync,readFileSync} from 'node:fs'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
// Differences that are known and change nothing on the page.
//  extra-variable: the engine names one more variable of the script (a branch that never runs);
//  loop-limit: the JavaScript engine takes longer than a loop may, the Rust one does not.
export const knownDifferences = ['extra-variable','loop-limit']
// Differences on a chart that goes on in which the JavaScript engine is wrong, or began
// later: the check asked it again in a way that leaves the error out (`witnesses` of the
// report), and it said what the Rust engine says, at every step. A script of a few lines
// for each is in pine-rs/tools/going-js-errors.txt. Each entry has the place where they
// differ first and what both said there (`at`), and none may be of a chart that stands.
export const witnessedDifferences = {
  '1D, going on':['lower-window','chart-asked-twice','taken-over'],
  '60, replayed':['lower-window','kept-request'],
}
// The version 6 scripts of testdata and the templates.
const leastScripts = 1250

/** Why the report does not vouch for these files; undefined when it does. */
export function browserEngineProblem(report,{engine,worker,runtime}) {
  for (const [name,hash] of [['engine_sha256',engine],['worker_sha256',worker],['runtime_sha256',runtime]])
    if (report?.[name] !== hash) return name+' 不是這次建置的檔案'
  const runs = Array.isArray(report.runs) ? report.runs : []
  for (const part of ['1D, inputs changed','1D, last bar forming','60, last bar forming',...Object.keys(witnessedDifferences)])
    if (!runs.some(run => String(run.name).startsWith(part))) return '缺少「'+part+'」的對照'
  for (const run of runs) {
    const {name,scripts,same,both_failed:failed,fell_back:fell,clock,once,different} = run
    if (![scripts,same,failed].every(Number.isInteger) || ![fell,clock,once,different].every(Array.isArray) || !/^[a-f0-9]{64}$/.test(run.corpus_sha256))
      return name+' 的內容不完整'
    if (scripts < leastScripts) return name+' 只有 '+scripts+' 支腳本'
    // A script came out the same (or failed with the same words in both), read
    // the clock of its own moment, or is listed.
    if (same+clock.length+different.length !== scripts || failed > same) return name+' 的支數對不起來'
    // Some 280 of the scripts are wrong on purpose: TradingView's words for a
    // wrong type, too many plots or requests, a length below 1 and so on.
    if (failed > scripts*0.25) return name+' 有 '+failed+' 支兩邊都失敗，對照沒有意義'
    const wrong = witnessedDifferences[name] ?? []
    const witnessed = different.filter(d => wrong.includes(d.kind) && report.witnesses?.[d.kind] && /^\/update \d+\/.+: JavaScript .+, Rust ./s.test(d.at))
    const unexplained = different.filter(d => !knownDifferences.includes(d.kind) && !witnessed.includes(d))
    if (unexplained.length) return name+' 有 '+unexplained.length+' 支結果不同 · '+unexplained.slice(0,5).map(d => d.script).join('、')
    if (different.length-witnessed.length > scripts*0.02) return name+' 的已知不同太多（'+(different.length-witnessed.length)+' 支）'
    // Some 30 scripts of testdata are about just this.
    if (witnessed.length > scripts*0.03) return name+' 有 '+witnessed.length+' 支是原本的引擎算錯，比預期多'
    if (clock.length > 10) return name+' 有 '+clock.length+' 支因為讀取時刻而沒有比到'
    // A busy machine stops a loop now and then; an engine that is not sure of
    // itself would do so with many.
    if (once.length > 5) return name+' 有 '+once.length+' 支要重試才相同'
    // What falls back is right but slow: many of them mean a broken build.
    if (fell.length > scripts*0.02) return name+' 有 '+fell.length+' 支改用原本的引擎'
  }
}

/** Stops a release whose Rust engine for browsers is not the one compared. */
export function assertBrowserEngine(files,path) {
  const report = existsSync(path) ? JSON.parse(readFileSync(path,'utf8')) : undefined
  const problem = report ? browserEngineProblem(report,Object.fromEntries(Object.entries(files).map(([k,bytes]) => [k,sha256(bytes)]))) : '沒有對照報告'
  if (problem) throw Error('個股頁的 Rust 引擎還沒有完成對照：'+problem+'。')
}
