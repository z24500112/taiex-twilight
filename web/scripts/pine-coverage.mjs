import { languageSpec } from 'openpinescript'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { isDeepStrictEqual } from 'node:util'
import { tradeLedger, tradeFields, sameTradeField, plottedTradeAmounts, comparePlottedTradeAmounts } from './pine-trade-ledger.mjs'
import { strokeDifferences } from './pine-stroke-comparison.mjs'
import { assertResolutionEvidence } from './pine-resolution-units.mjs'
import { messagesFromCSV } from '../tests/browser/pine-logs.cjs'
import {nativeScriptNames,verifyScriptNames} from './pine-script-names.mjs'
import {quoteTableFunctions,verifyQuoteTables,verifyTableRows,verifyTableIndices} from './pine-quote-tables.mjs'
import {applyProbeCertificates,logCertificates,probeCertificates} from './pine-probe-certificates.mjs'
import {accountSourceRevision,calendarSourceRevision,changedHalfYearQuery,halfYearSourceRevision,quarterlyCatalogRevision,verifyEquityAccountReplay,verifyHalfYearBalances,verifyHalfYearWorkspace} from './pine-half-year-balances.mjs'
import {verifyQuarterlyPrecision} from './pine-quarterly-precision.mjs'
import {verifyFunctionOverloads,verifyMethodDispatch} from './pine-function-overloads.mjs'
import {verifyCollectionLoops} from './pine-collection-loops.mjs'
import {verifyAdjustedWeeks} from './pine-adjusted-weeks.mjs'
import {verifyWeekReplay} from './pine-week-replay.mjs'
import {verifyClosedWindows} from './pine-closed-windows.mjs'
import {verifyTradeMinutes} from './pine-trade-minutes.mjs'
import {verifiedColorChannels} from './pine-color-channels.mjs'
import {verifiedOcaFills} from './pine-oca-fills.mjs'

const specPath = new URL('../pine-reference.json', import.meta.url)
const official = existsSync(specPath) ? JSON.parse(readFileSync(specPath, 'utf8')) : {}
const referenceText=readFileSync(new URL('../pine-data-reference.json',import.meta.url),'utf8').replaceAll('\r\n','\n')
const dataReference = JSON.parse(referenceText)
const colorReference=JSON.parse(readFileSync(new URL('../pine-color-reference.json',import.meta.url),'utf8'))
const sha256=value=>createHash('sha256').update(value).digest('hex')
const loopVersionRule='https://www.tradingview.com/pine-script-docs/v3/language/expressions-declarations-and-statements/#for-statement'
// The downloadable client contains its reports beside package.json. In a
// checkout and in the Docker builder, reports live one level above the client.
export const parityDirectory = new URL(
  existsSync(new URL('../reports/pine-language-parity.json',import.meta.url)) ? '../reports/' : '../../reports/',
  import.meta.url)
// Lower bounds from the pinned captures. A report that silently dropped the
// bulk of its bars cannot certify a release just because its remaining cells match.
const parityMinimums = {
  series:[7,97,240075], strategy:[13,154,101223], language:[2,124,309970],
  volume:[6,27,8073], ta:[34,925,124861], footprint:[3,30,220],
  security:[1,31,31000], session:[5,39,38640], legacy:[11,132,326678], margin:[1,18,146285],
  'request-depth':[1,9,2493],
}
export const parityKinds = Object.keys(parityMinimums)
export const taiwanPineReleaseScope = Object.freeze({taiwanStocks:true,version:6})

export function assertParityReport(kind,report,hash,{taiwanStocks=false}={}) {
  if(!/^[a-f0-9]{64}$/.test(hash) || report?.runtime_sha256!==hash)throw Error('Pine 報告與本次引擎不符 · '+kind)
  if(kind==='dataset-syntax'){
    const id=(v,k,n)=>JSON.stringify([v,k,n])
    const expected=new Set(dataCoverageRows().filter(row=>row.version>=5).map(row=>id(row.version,row.kind,row.name)))
    if(report.reference_sha256!==sha256(referenceText) || report.inputs!=='synthetic' || report.bars!==5 || report.requestLimit!==40 ||
       report.merges?.join(',')!=='gaps_off,gaps_on' || report.items!==expected.size ||
       report.comparisons!==10*expected.size || report.differences!==0 || !Array.isArray(report.results))
      throw Error('資料集語法報告的欄位清單或執行資料不完整')
    for(const r of report.results){
      if(r.matched!==10 || r.diagnostic || !expected.delete(id(r.version,r.category,r.name)))throw Error('資料集語法重複、缺少或有差異')
    }
    if(expected.size)throw Error('資料集語法缺少欄位')
    if(!nativeCashFlowEvidence(report.nativeCashFlows))throw Error('資料集報告缺少完整 TradingView 現金流逐棒對照')
    if(!nativeFiscalStatementEvidence(report.nativeFiscalStatements))
      throw Error('資料集報告缺少 TradingView 網頁財報逐棒對照或台積電原始申報差異')
    if(!nativeCompanyEventEvidence(report.nativeCompanyEvents))throw Error('資料集報告缺少 TradingView 股利、分割與收棒時間對照')
    if(!nativeActualEarningsEvidence(report.nativeActualEarnings,report.nativeCompanyEvents))
      throw Error('資料集報告缺少 TradingView 實際 EPS 逐棒對照或已知落點差異')
    if(!nativeCurrencyEvidence(report.nativeCurrencyRates))
      throw Error('資料集報告缺少 TradingView 匯率逐棒對照或幣別常數的同版結果')
    if(!taiwanStocks && !nativeEconomicEvidence(report.nativeEconomic))
      throw Error('資料集報告缺少 TradingView 經濟資料逐棒對照、原生診斷、央行利率來源、BLS 歷史版本或主計總處月資料')
    return
  }
  if(kind==='drawing-limits'){
    const sizes={HIST:30,LF:2,LOOP:30,AFTER:1}
    if(report.completed!==true || report.passed!==true || report.reference_log_count!==33 || report.worker_log_count!==33 ||
       report.compared_counts!==63 || report.differences!==0 || report.same_ohlcv_verified!==false ||
       report.script_sha256!=='510817cc65c7249f11912f5e905800dbf5a29070e9c56f089dfa738ec818eca3' ||
       report.reference_sha256!=='bfa7024bd4c3bb6289ba70fe807064043cfb5c0561c58055f4e73eeb1c040ea0' ||
       report.model_survivors?.oldest_first!==true || report.synthetic_delete_regression?.passed!==true ||
       Object.entries(sizes).some(([name,size])=>report.checks?.[name]?.compared!==size || report.checks[name].differences!==0))
      throw Error('Pine v5 繪圖物件數量未通過對照')
    return
  }
  const [minCases,minFields,minPoints]=parityMinimums[kind]
  if(kind==='series'){
    const atr=report.gridAtr
    const tickerSource=readFileSync(new URL('../src/pine-tickers.ts',import.meta.url),'utf8').replaceAll('\r\n','\n')
    if(atr?.implementation_sha256!==sha256(tickerSource) || atr.length!==14 || atr.compared!==2475 || atr.differences!==0 ||
      atr.firstValid!==13 || atr.actualFirstValid!==13 ||
      atr.source_sha256!=='ac943dd0047104b05b52182828642ef699230e8ed4e65dbbd20453973d095ad3' ||
      atr.reference_sha256!=='0ffc62dc16b3f39dc99b8e01d2b9bcc006da96bfcaec72e6dd9d785a65f8a62b')
      throw Error('非標準圖表的 ATR 期數、暖機或原始逐棒對照不完整')
    if(!nativeSyntheticChartEvidence(report.nativeSyntheticCharts))
      throw Error('系列報告缺少 TradingView 合成行情的原生輸出、逐棒結果或已知差異')
    if(!nativeRenkoModeEvidence(report.nativeSyntheticCharts.renkoModes))
      throw Error('系列報告缺少 TradingView Renko 的 OHLC、成磚順序、合併或格距對照')
    if(!nativePriceSizeEvidence(report.nativeSyntheticCharts.priceSizes))
      throw Error('系列報告缺少 TradingView 百分比格距、原始版本執行結果或已知差異')
    if(!nativeRenkoParameterEvidence(report.nativeSyntheticCharts.gridParameters))
      throw Error('系列報告缺少 TradingView ATR 參數、原生重跑結果或已知格距差異')
  }
  if(kind==='request-depth'){
    const c=report.captures?.[0]
    if(report.captures?.length!==1 || c?.version!==5 || c.bars!==277 || c.loggedBars!==277 || c.liveModels!==2 ||
       c.headerExact!==true || c.summaryExact!==true ||
       c.summary!=='OPSCSUM|bars=5464,h_bi_na=0,h_bi_first=0,l_cbc_empty=0,l_cbc_first=0' ||
       c.source_sha256!=='5a6a52a91e11ec6daf3290bb1aed29a44cab565a83feb84abdd195e9df2c4ec8' ||
       c.reference_sha256!=='1e3544a919e092966a46163df0dd556cfcd9621db2bcb7d01c5725df821d33ff' ||
       report.minuteInputs?.minuteCandles!=='763376f87d38e0f8e9b4f22ca8f69ed5d79a725cf9c4c8b76028c3283156376b' ||
       report.minuteInputs?.aggregateTrades!=='9a37644c220c551aa8ccd3816e0febd211c7aef86b0dba61af12546da1fb8738' ||
       report.precedingHourSha256!=='0f22d3795ad45fd8543b8e82dd3da624b02d2debe576938f5d02c965c511cdb4' ||
       report.mainBars!==5464 || report.minuteBars!==27316 || report.hourBars!==457 ||
       report.referenceHourlyOffset!==6983 || report.snapshot!==1794006925353 ||
       ['bar_index','time','h_bi','h_cum','h_all','l_cbc_size','l_cbc_first','l_all_size','l_all_first'].some(k=>c.checks?.[k]?.compared!==277))
      throw Error('v5 歷史深度對照缺少完整圖表、匯出來源或兩次即時狀態')
  }
  if(kind==='margin'){
    const c=report.captures?.[0], change=c?.checks?.netprofit_change, fees=c?.commissionPercent
    if(report.captures?.length!==1 || c?.version!==6 || c.bars!==8127 || c.loggedBars!==c.bars || !c.headerExact ||
       c.source_sha256!=='e6fae226720f9115a3ff8ffc9b38c94717331c765cd2d5c6bda0c09d0da30a82' ||
       c.reference_sha256!=='a645084c25444e29ae0c7cda3a71c24641c146d2a785f92ea40c061211fbf1e8' ||
       c.closedTrades!==218 || c.liquidations!==20 || c.liquidationPrices!==1849 ||
       change?.compared!==8126 || !Number.isFinite(change.maxError) || change.maxError>3e-10 ||
       ['time','open','high','low','close','volume','bar_index','position_size','position_avg_price','equity','netprofit',
        'openprofit','closedtrades','opentrades','first_index','margin_liquidation_price','closed_now'].some(k=>c.checks[k]?.compared!==8127))
      throw Error('v6 保證金與每棒淨利變動對照不完整')
    if(fees?.rate!==0.02 || fees.compared!==218 || fees.shorts!==88 || fees.longs!==130 ||
       fees.marginCalls!==20 || fees.partialCloses!==82 || fees.marginRemainders!==12 || fees.distinct!==218 ||
       fees.differences!==0 || fees.profitDifferences!==0 || !Number.isFinite(fees.maxError) || fees.maxError>3e-10 ||
       !Number.isFinite(fees.maxProfitError) || fees.maxProfitError>3e-10)
      throw Error('v6 百分比手續費、部分強制平倉後的剩餘費用或逐筆損益對照不完整')
  }
  if(kind==='volume'){
    const names='accdist,iii,nvi,obv,pvi,pvt,wad,wvad'
    if(report.history_sha256!=='b42647081646ec74bef199523dc58e9110a0dcc314940ecf996594cae47c9224' ||
       report.recordedInputBars!==3368 || report.inputBars!==3375 ||
       sha256(JSON.stringify(report.revisions??[]))!=='5e33abdd9b648545da2683a83a337e8a871790b39e2a43cba3e823b6ba804a33' ||
       report.captures?.map(c=>c.version).join(',')!=='1,2,3,4,5,6' || report.captures.some(c=>
         c.reference!=='volume_builtins.v'+Math.max(4,c.version)+'.expected.csv' || c.bars!==299 ||
         Object.keys(c.series).join(',')!==(c.version<4?'accdist':names) ||
         Object.values(c.series).some(s=>s.mode!=='absolute' || s.compared!==299)))throw Error('成交量對照缺少原始水位或歷史輸入')
  }
  if(kind==='session'){
    const captures=report.captures??[], native=captures[0]
    const columns=captures.map(c=>[c.version,c.source_sha256,Object.entries(c.checks??{}).map(([name,m])=>[name,m.referenceColumn,m.compared])])
    if(report.symbol!=='BATS:AAPL' || report.hourBars!==90 || report.dayBars!==13 || report.localIndexOffset!==4382 ||
       !native?.headerExact || native.loggedBars!==1000 || captures.some(c=>c.bars!==1000 || c.referenceVersion!==5 ||
         c.reference_sha256!=='9d5b7c92d033ef446c45e72bcb14dbc829e93bbac5fa7db1c9be86eae989bdcd' ||
         c.version!==5 && sha256(c.code)!==c.source_sha256) ||
       sha256(JSON.stringify(columns))!=='73c0e1cdfb80a1b1370963aefdfe35140403e0e7efbece5903eef22d7b91e304')
      throw Error('交易時段報告缺少原始腳本、來源週期或逐版本資料')
    const expected=[
      [4,true,'60','5','tc60,c60',1000,'2db0bf926bcbda6dc8ef8300ba023e44159c6944d0e00c6dd878093683148929'],
      [4,false,'60','5','h60',991,'11d9a110a4dbf30f4508f85a9703d501d59e71cc3f9872b3c4c79f01119d0156'],
      [4,null,'60','5','tc60,c60',1000,'e02747014e8a86ac3d4d1b3522fd6e6136aad823f8e278cf6337a7bb17689d85'],
      [4,undefined,'5','60','close',90,'edef265e51c0fbc1ad71133045bf6833ff5b58c2501bc8840b28c4bc269fa1fb'],
      [5,true,'60','5','tc60,c60',1000,'e9b4de39a41f8201ecb3d2b610581eadbe2bc0a9ed50e142905aed57976d194f'],
      [5,false,'60','5','h60',991,'eee621017de8f765d9643ddbb39f56b1a63330e1e521ea8cf36065bee11c43bc'],
      [5,undefined,'5','60','close',90,'68ab6c574c8150b7ed8f8547921bfdc9fd631a1f3d3267de9b4f711de21c290b'],
      [6,true,'60','5','tc60,c60',1000,'9c2bac19bba3c147052c05da4f206eca8a05c87c84d4b3e48805b247854f0738'],
      [6,false,'60','5','h60',991,'f6016d2490ac883215d9f0b28177ab43e3c855b76ed528b7ca5953d7a2e0bc7a'],
      [6,undefined,'5','60','close',90,'e19232ff3fc0383a161e5aeeebd6e6d2d806a043949c699de844bb3b76d117ec'],
    ]
    if(report.declarationTimeframes?.length!==expected.length || !expected.every((fields,i)=>{
      const c=report.declarationTimeframes[i]
      return c?.status==='model' && c.differences===0 &&
        [c.version,c.gaps,c.timeframe,c.chartTimeframe,c.referenceColumn,c.compared,c.source_sha256].every((value,j)=>value===fields[j])
    }))throw Error('交易時段報告缺少宣告週期的高低週期對照')
    const discrepancy=report.intrabarInputDifferences?.[0]
    if(report.intrabarInputDifferences?.length!==1 || discrepancy.time!==1793644200000 || discrepancy.fiveMinute!==336.89 || discrepancy.hourly!==336.79)
      throw Error('交易時段報告缺少五分 K 與小時 K 的原始收價差異')
    const lookahead=report.lookaheadConstants
    const probes=[['c60','60','on',1000],['h60','60','off',991],['cd','D','on',1000],['d1','D','off',937]]
    if(lookahead?.status!=='model' || lookahead.version!==5 || lookahead.distinct?.hour!==901 || lookahead.distinct?.day!==924 ||
      lookahead.source_sha256!=='69d161f81703cd26006829f535e6b0c9da8119f26467b754eb76dba53e3bfcaa' ||
      !probes.every(([column,timeframe,mode,compared])=>{
        const check=lookahead.checks?.[column], original=native.checks?.[column]
        return check?.timeframe===timeframe && check.mode===mode && check.compared===compared && check.differences===0 &&
          original?.compared===compared && original.differences===0
      }))throw Error('交易時段報告缺少 v5 兩種 lookahead 常值與原始序列的對照')
    const gaps=report.gapConstants
    const gapProbes=[['hour_ff','60','off','off','h60',undefined,991,991],['daily_ff','D','off','off','d1',undefined,937,937],
      ['hour_open','60','on','on','c60','t60',1000,89],['hour_close','60','on','off','c60','tc60',1000,90]]
    if(gaps?.status!=='model' || gaps.version!==5 ||
       gaps.source_sha256!=='11ef1499fa260c6268abba0dfd8cfd556e577ba863ddae20a16277197f65ac63' ||
       !gapProbes.every(([title,...fields])=>{
         const m=gaps.checks?.[title]
         return m?.differences===0 && [m.timeframe,m.gaps,m.lookahead,m.referenceColumn,m.edge,m.compared,m.values]
           .every((value,index)=>value===fields[index])
       }))throw Error('交易時段報告缺少 v5 顯式補值與開收棒缺值對照')
    if(!nativePaletteMergeEvidence(report.nativePaletteMerge))
      throw Error('交易時段報告缺少 TradingView 網頁色彩、顯式資料合併或 v1 拒編對照')
    if(!nativeRealtimeEvidence(report.nativeRealtime))
      throw Error('交易時段報告缺少 TradingView 網頁的即時開棒、收棒及重載對照')
    if(!nativeSessionClocksEvidence(report.nativeSessionClocks))
      throw Error('交易時段報告缺少 TradingView v1 至 v6 棒時間或缺值的逐棒對照')
  }
  if(kind==='legacy'){
    const captures=report.captures??[]
    const files=captures.map(c=>[c.version,c.script,c.source_sha256,c.reference,c.reference_sha256,c.bars,Object.keys(c.checks??{})])
    const ternary=captures.find(c=>c.version===3 && c.script.endsWith('/harness_control.pine'))?.checks?.probe_ternary_both_arms
    const v1LoopHashes=['a657479f506d56154098eb95df836bb0160255a7c3e291055f5e4cea1404fe35',
      '48d97b89af5a440651e443233f4ebf22b3e3b2a361cc1458c0f7dc249a656865']
    if(sha256(JSON.stringify(files))!=='7a8e76693e08a2b53f8d79578fb589ca246766dc5f9fa056a08871822722db7f' ||
       ternary?.basis!=='v3 documented eager branches' || ternary.v5ReferenceDifferences!==2376 ||
       captures.some(c=>c.referenceVersion!==5 || c.version===5 && c.loggedBars!==c.bars ||
         c.version===3 && c.script.endsWith('/harness_strategy.pine') && c.properties?.initial_capital!==1000000 ||
         Object.values(c.checks).some(m=>m.compared!==c.bars || m.firstReferenceTime!==m.firstActualTime)) ||
       report.loopVersionReference!==loopVersionRule || report.rejectedV1Loops?.length!==2 ||
       !v1LoopHashes.every((hash,index)=>{
         const c=report.rejectedV1Loops[index]
         return c?.source_sha256===hash && c.explicitVersion===Boolean(index) && c.status==='diagnostic' &&
           c.prepared===false && c.rendered===false && /^for requires Pine Script v2 or later\b/.test(c.message)
       }))
      throw Error('舊版腳本對照缺少原始版本、暖機位置或分支語意依據')
    if(!nativeLegacyEvidence(report.nativeLegacy))throw Error('舊版報告缺少 TradingView 同版本的序列、暖機或迴圈對照')
    if(!nativeMonthlyEvidence(report.nativeMonthly))throw Error('序列報告缺少 TradingView 同版本的月 K 起始暖機或診斷對照')
  }
  if(kind==='language' && !matrixDefaultsEvidence(report,hash))
    throw Error('缺少與 TradingView v5 相同矩陣參數、切片及串接結果的對照')
  if(kind==='language' && !unusedArrayReadEvidence(report,hash))
    throw Error('缺少 v5 已使用及未使用陣列讀取的原始腳本對照')
  if(kind==='language' && !nativeNumericEvidence(report.nativeNumeric))
    throw Error('缺少 TradingView 同版本的數值序列、繪圖界線與編譯診斷對照')
  if(kind==='footprint' && !footprintContextEvidence(report))
    throw Error('足跡對照缺少次要週期買賣量、資料讀取或跨環境配額的重播')
  if(kind==='security'){
    const c=report.captures?.[0]
    if(report.captures?.length!==1 || c?.source_sha256!=='699d71ddbe3812556c0d44610dd4cc2f15195f926a2f00172f97e9e4217fb530' ||
       c.reference_sha256!=='e70cbf723970ed8df916ff7dfc7ac056021edf65177166da2df3f99e80d825cc' ||
       !c.headerExact || !c.summaryExact || c.bars!==1000 || c.loggedBars!==1000 ||
       report.matchedInputBars!==1000 || report.comparedSourceFields!==10424 || report.revisions?.length!==6 ||
       report.inputHashes?.minuteCandles!=='763376f87d38e0f8e9b4f22ca8f69ed5d79a725cf9c4c8b76028c3283156376b' ||
       report.inputHashes?.aggregateTrades!=='9a37644c220c551aa8ccd3816e0febd211c7aef86b0dba61af12546da1fb8738' ||
       sha256(JSON.stringify(report.revisions))!=='840d67c8eea33b30226069a366d6bf80c02299b7ea78e15914f5a4819965b75e' ||
       report.mainBars!==5462 || report.minuteBars!==27309 || report.lastTradeMicroseconds!==1794006537169476)
      throw Error('跨週期對照缺少完整的輸入、即時棒或摘要')
    if(!requestCountEvidence(report.requestCounts))
      throw Error('跨週期對照缺少重複請求、日週資料或單一腳本請求上限的重播')
    if(!dynamicRequestEvidence(report.dynamicRequests))
      throw Error('跨週期對照缺少動態請求作用域、即時資料限制或函式庫週 K 的重播')
    if(!requestedStateEvidence(report.requestedState))
      throw Error('跨週期對照缺少同週期狀態隔離、集合快照或即時回滾的重播')
    if(!requestOperandEvidence(report.requestOperands))
      throw Error('跨週期對照缺少請求運算式隔離、空陣列或低週期拒編的重播')
    if(!tradingViewArgumentEvidence(report.tradingViewArguments))
      throw Error('跨週期對照缺少 TradingView 網頁的請求副作用、商品資料及開收棒時間對照')
    if(!nativeIntrabarEvidence(report.nativeIntrabars))
      throw Error('跨週期對照缺少 TradingView 原生低週期陣列、合併值或無效週期對照')
    if(!nativeIntrabarGapEvidence(report.nativeIntrabarGaps))
      throw Error('跨週期對照缺少 TradingView 休市空窗、來源差異或無效商品對照')
    if(!nativeLiveIntrabarEvidence(report.nativeLiveIntrabars))
      throw Error('跨週期對照缺少 TradingView 即時跨棒值與陣列對照')
    if(!nativeBoundaryEvidence(report.nativeV5Boundary,5))
      throw Error('跨週期對照缺少 Pine v5 即時開收棒、重載或相同成交輸入')
    if(!nativeBoundaryEvidence(report.nativeV6Boundary,6))
      throw Error('跨週期對照缺少 Pine v6 逐次開收棒、重載或子棒獨立更新')
    if(!twseIntrabarRecheckEvidence(report.twseIntrabarRecheck))
      throw Error('跨週期對照缺少台積電 09:58 的原生日誌、缺棒或來源差異紀錄')
    if(!nativePriceCurrencyEvidence(report.nativePriceCurrency))
      throw Error('跨週期對照缺少 TradingView 同版本的換匯行情、日曆或動態商品代碼重播')
    if(!nativeCalendarMergeEvidence(report.nativeCalendarMerge))
      throw Error('跨週期對照缺少 TradingView 日 K、小時 K 合併選項、月 K 暖機或 v5 貨幣常數重播')
    if(!nativeLegacyCalendarEvidence(report.nativeLegacyCalendar))
      throw Error('跨週期對照缺少 TradingView v1 到 v4 的合併欄位、預設版本或拒編案例')
    if(!nativeLegacyRequestEvidence(report.nativeLegacyRequestBudget,'testdata/pine-tv-legacy-request-budget-20261124.json',
      '06d5f71dac8658a45c66230469ae24814f48d0602bed3b07e34f744ead90ec84',2700,12))
      throw Error('跨週期對照缺少 TradingView v1 到 v4 的 40 請求邊界逐棒結果或編譯診斷')
    if(!nativeLegacyRequestEvidence(report.nativeLegacyRequestBudget.scopes,'testdata/pine-tv-legacy-request-scopes-20261124.json',
      '97c924c6ebfcf181752b85650b1f12edfbddaa0934d93894473454a13ec73ef5',3000,28))
      throw Error('跨週期對照缺少 TradingView 舊版迴圈、重賦值或資料請求作用域的原生對照')
    if(!nativeLegacyRequestEvidence(report.nativeLegacyRequestBudget.transfers,'testdata/pine-tv-legacy-loop-transfers-20261124.json',
      '76f2a57b5c19db4ba831113abc952a485073ca733b977216db738ad849aadc72',6300,26))
      throw Error('跨週期對照缺少 TradingView 舊版迴圈跳轉、回傳值或請求錯誤的原生對照')
    if(!nativeLegacyRequestEvidence(report.nativeLegacyRequestBudget.extraction,'testdata/pine-tv-legacy-request-extraction-20261124.json',
      '25e812e3303bd3ef8196340c68a6084699a180673043a18328223397daeea7a8',5400,1))
      throw Error('跨週期對照缺少 TradingView v4 複合函式、巢狀迴圈或元組的原生對照')
    if(!nativeLegacyRequestEvidence(report.nativeLegacyRequestBudget.tuples,'testdata/pine-tv-request-tuples-20261124.json',
      '67d7c5ad07f1d946da019002ad3e1c4f66e41397e35d429771959479f87e96fc',6283,30))
      throw Error('跨週期對照缺少 TradingView v4 至 v6 的元組、獨立週 K 或編譯診斷')
  }
  const v4Ledger=kind==='strategy' && report.captures?.find(c=>c.version===4)
  if(kind==='strategy' && (v4Ledger?.source_sha256!=='fb7a6ad1f55914cced884eee9b0d1a2c651b8834c587eadd56b91b4bd3982d38' ||
      v4Ledger.reference_sha256!=='ab9caeaeae11e2ff2939988c04df9bfca16e0ee8a746bca4e2900ea59f6bce4d' ||
      v4Ledger.inputs_sha256!=='ac543185c79d049d2032dc4a9f5972521266651362a3cfc3de41e3788d9904ee' ||
      v4Ledger.bars!==300 || v4Ledger.expectedTrades!==9 || v4Ledger.checks?.closed_count?.compared!==1 ||
      ['side','size','entry','exit','price_cents','close_cents','profit_cents'].some(k=>v4Ledger.checks[k]?.compared!==9)))
    throw Error('缺少完整的 v4 策略逐筆交易對照')
  const strategyLogs=new Set()
  if(kind==='strategy'){
    if(!nativeLiveBrokerEvidence(report.nativeLiveBroker))
      throw Error('策略報告缺少 TradingView 網頁的即時成交、收棒及重載對照')
    if(!nativeSecondaryBrokerEvidence(report.nativeSecondaryBroker))
      throw Error('策略報告缺少同商品子棒更新時的委託等待、重載或原生成交價差異')
    if(!nativeFillCallbackEvidence(report.nativeFillCallback))
      throw Error('策略報告缺少 TradingView 成交回呼的新低成交價及完整 K 棒對照')
    if(!nativeConditionalOrdersEvidence(report.nativeConditionalOrders))
      throw Error('策略報告缺少 TradingView 停損限價、互斥委託或放大 K 棒對照')
    if(!nativeFillRecalcEvidence(report.nativeFillRecalc))
      throw Error('策略報告缺少 TradingView 網頁的成交後重算與收盤成交對照')
    if(!nativeHistoricalFillsEvidence(report.nativeHistoricalFills))
      throw Error('策略報告缺少 TradingView 網頁的歷史成交回呼與載入計算範圍對照')
    const mix=report.captures.find(c=>c.script==='v5/parity/harness_strategy_exit_mix.pine'), oca=mix?.ocaCancel
    const expected=[
      ['A','Q',102,106,9642.18],['B','Q',103,106,9642.18],['C','Q',104,106,9642.18],['Q','Close position order',106,113,16552.9],
    ]
    if(mix?.version!==5 || mix.bars!==120 || mix.expectedTrades!==21 ||
       mix.source_sha256!=='e70a9b0bc9e30a8b3dabe1b670a169d4012c246f9b6c1eb39f92be588f032457' ||
       mix.reference_sha256!=='33533b9a916f8cac7dbe6e7589242b91ba3eff36b6d05459545a4cbd2a8336c1' ||
       oca?.first!==100 || oca.last!==119 || oca.pairedBar!==106 || oca.comparisons!==160 || oca.differences!==0 ||
       oca.columns?.join(',')!=='bar_index,tag,position_size,avg_price,opentrades,closedtrades,netprofit,open_ids' ||
       oca.sameLedger!==true || [oca.referenceTrades,oca.observed].some(trades=>JSON.stringify(trades)!==JSON.stringify(expected)) ||
       oca.extraSlot?.grouped?.status!=='model' || oca.extraSlot.grouped.filled!==false ||
       oca.extraSlot?.separate?.status!=='model' || oca.extraSlot.separate.filled!==true ||
       oca.extraSlot.separate.bar!==106 || oca.extraSlot.separate.price!==9858.64)
      throw Error('v5 OCA 策略缺少原始部位、成交明細或同組與分組的對照')
    const fingerprints=[
      [5,'6013b41a448493f0e9ddcecebfe777c728603f94b6e462607b95e782a84c037f','b42647081646ec74bef199523dc58e9110a0dcc314940ecf996594cae47c9224'],
      [6,'254c75f4b96a5e95612eea81db86f28d67ea649878931a388c578b364c398ac9','fd78e78d84042aefdcd2fb128a8607ed559a68b228bf707062341e809d69c4b3'],
    ]
    for(const [version,source,reference] of fingerprints){
      const c=report.captures.find(c=>c.source_sha256===source && c.reference_sha256===reference && c.version===version)
      if(!c?.headerExact || c.bars!==3368 || c.loggedBars!==3368 || c.properties?.initial_capital!==(version===6?100000:undefined) ||
         ['time','open','high','low','close','volume','bar_index','tag','position_size','avg_price','opentrades','closedtrades','netprofit']
           .some(name=>c.checks?.[name]?.compared!==c.bars))throw Error('移動停損策略的逐棒對照不完整')
      strategyLogs.add(c)
    }
  }
  const identities=new Set()
  let fields=0,points=0
  for(const c of report.captures??[]){
    const id=JSON.stringify([c.version,c.file??c.reference??c.market,c.script])
    if(identities.has(id) || !Number.isSafeInteger(c.bars) || c.bars<1)throw Error('Pine 缺少獨立的對照案例 · '+kind)
    identities.add(id)
    const complete=kind==='series' ? c.originalStatus==='model' && c.observedStatus==='model' : c.status==='model'
    if(!complete || (kind==='strategy' && c!==v4Ledger && !strategyLogs.has(c) && c.plotRun!=='model') ||
       (kind==='language' && (!c.headerExact || c.loggedBars!==c.bars)))throw Error('Pine 參考腳本未執行完成 · '+id)
    const values=Object.values(c.series??c.checks??{})
    if(!values.length || values.some(v=>!Number.isSafeInteger(v.compared)||v.compared<1||v.differences!==0))
      throw Error('Pine 比對欄位缺少數值或存在差異 · '+id)
    if(['series','language','security'].includes(kind) && values.some(v=>v.compared!==c.bars))throw Error('Pine 序列缺少參考棒 · '+id)
    fields+=values.length
    points+=values.reduce((sum,v)=>sum+v.compared,0)
  }
  if(identities.size<minCases || fields<minFields || points<minPoints || report.comparisons!==points || report.differences!==0)
    throw Error('Pine 參考案例、欄位或比對數不足 · '+kind)
}

const matchesReplayValues=(check,compared,values,distinct)=>check?.compared===compared && check.values===values &&
  check.distinct===distinct && check.differences===0

function requestCountEvidence(counts) {
  const {v5,v6}=counts??{}
  const reads=frames=>frames.map(frame=>['bars','BINANCE:BTCUSDT',String(frame)])
  const same=(observed,expected)=>JSON.stringify(observed)===JSON.stringify(expected)
  const price=matchesReplayValues
  if(counts?.captureContainsScriptOutputs!==false || counts.minuteBars!==25920 ||
    counts.first!==1792368000000 || counts.end!==1793923200000 || v5?.timeframe!=='5' || v5.bars!==5184 ||
    v5.script!=='v5/v5-error-messages-02.pine' || v5.source_sha256!=='94b3e4a6e13b2deda7620bffcd5af9546cae07615dca0bd2b851a6bdbe9daa31' ||
    v5.reference!=='https://www.tradingview.com/pine-script-docs/v5/error-messages/#script-requesting-too-many-securities' ||
    v5.status!=='model' || !same(v5.reads,reads(['42','D','W'])))return false
  for(const [name,valid,distinct] of [['first42',5176,626],['first42Plus2',5176,626],['repeated42',5176,626],
    ['daily',4897,18],['weekly',3169,2]]){
    if(!price(v5.plots?.[name],5184,valid,distinct))return false
  }
  const repeated=v6?.repeated
  if(v6?.reference!=='https://www.tradingview.com/pine-script-docs/writing/limitations/#number-of-calls' ||
    v6.timeframe!=='1' || v6.bars!==4 || repeated?.iterations!==50 || repeated.status!=='model' ||
    repeated.source_sha256!=='e6a784279aff4e6439e85a34b96e8e211b3aa0a295e09ba604ddb736ff27d8c1' ||
    !same(repeated.reads,reads(['1D'])) || !price(repeated.check,4,4,1))return false
  const sources={
    40:'76b5e47963e981ed0ac0908cb8e370a22664be5d7382a503da237c1e5beeea00',
    41:'c0672cedbff4f0681171b4f4405ab44224f6cc68ab3b1bb1b35a61c9425b5577',
    50:'89b88b1cfc44d79e82044f0d2765c51daf1de43d5196f2c944fb495744ea47a6',
    64:'744b59cfeaa4cf5065b6e658aa87eaa1e7e24161e53678eb5427ac36d4b5a0e6',
    65:'1c8b66cb7a5b01c4e0e80dcee41833f08d773ab14c39eb2dbb571fa66ff72156',
  }
  for(const [profile,limit,iterations] of [[v6.standard,40,[40,41,50]],[v6.extended,64,[64,65]]]){
    if(profile?.requestLimit!==limit || profile.results?.length!==iterations.length)return false
    const expectedReads=reads(Array.from({length:limit-1},(_,i)=>i+2))
    if(!iterations.every((n,i)=>{
      const r=profile.results[i]
      return r?.iterations===n && r.source_sha256===sources[n] && same(r.reads,expectedReads) &&
        (n===limit?r.status==='model' && price(r.check,4,4,4):
          r.status==='diagnostic' && r.rendered===false && r.message?.endsWith('Limit: '+limit+'.'))
    }))return false
  }
  return true
}

function dynamicRequestEvidence(replay) {
  const prefix='https://www.tradingview.com/pine-script-docs/'
  const anchor='concepts/other-timeframes-and-data/#dynamic-requests'
  const stock=['AMEX:SPY','NASDAQ:MSFT','NASDAQ:AMD','NASDAQ:INTC'].map(symbol=>[symbol,'5'])
  const forex='EURUSD USDJPY GBPUSD AUDUSD USDCAD USDCHF NZDUSD EURJPY GBPJPY EURGBP'.split(' ').map(symbol=>['OANDA:'+symbol,'5'])
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
  if(replay?.reference!==prefix+'v5/'+anchor || replay.v6Reference!==prefix+anchor ||
    replay.captureContainsScriptOutputs!==false || replay.syntheticMultiSymbol!==true || replay.bars!==24 ||
    !replay.sourceHashes || sha256(JSON.stringify(replay.sourceHashes))!=='db4758c6e2f3331ed735419414eff630b106f081650303f9870601843477074e' ||
    replay.switching?.status!=='model' || !same(replay.switching.reads,stock) ||
    !matchesReplayValues(replay.switching.check,24,24,24))return false
  const live=replay.realtime
  if(live?.status!=='diagnostic' || live.prepared!==true || live.rendered!==false || live.historicalBars!==20 ||
    live.formingTime!==1792460400000 || !same(live.reads,stock) || !live.message?.includes('歷史 K 棒已存取'))return false
  const loops=replay.loops??[]
  if(sha256(JSON.stringify(loops.map(({version,source_sha256})=>[version,source_sha256])))!=='2f98d1b8062088b2c0251974b9d752df4af6d42b6e7181eac2719f183cf73bd1' ||
    loops.some(run=>run.status!=='model' || !same(run.reads,forex) ||
      !['Average volume','Highest volume','Lowest volume'].every(name=>matchesReplayValues(run.checks?.[name],24,24,24))))return false
  const invalid=replay.invalid??[]
  const reasons={
    'loop-expression':'expression 不能依賴迴圈變數 i',
    'fixed-loop':'局部呼叫需要 dynamic_requests=true',
    'fixed-series':'必須是 simple 或更弱的型別',
  }
  if(sha256(JSON.stringify(invalid.map(({version,reason,source_sha256})=>[version,reason,source_sha256])))!=='35738014d1335fa61dd48e6a84bc95deb5d8808220e06203af4816f8b90303c5' ||
    invalid.some(run=>run.status!=='diagnostic' || run.rendered!==false || !Array.isArray(run.reads) || run.reads.length ||
      !run.message?.startsWith('Failed to transpile Pine Script version '+run.version+':') ||
      !run.message?.includes(reasons[run.reason])))return false
  const library=replay.library,runs=library?.runs??[],guard=library?.equalTimeframe
  const importRead=['library','Manual','DynamicRequests',1],imports=[importRead,importRead]
  return library?.source_sha256===replay.sourceHashes[9] && library.bars===24 && library.first===1793574000000 && library.last===1793580900000 &&
    sha256(JSON.stringify(runs.map(({version,source_sha256})=>[version,source_sha256])))==='24fa19f449503e02c69a508bbc3b62b51eea5ed820667cc55b2333c8baeeb541' &&
    runs.every(run=>run.status==='model' && same(run.reads,[...imports,['bars','BINANCE:BTCUSDT','W']]) &&
      ['open','high','low','close'].every(name=>matchesReplayValues(run.checks?.[name],24,24,2))) &&
    guard?.source_sha256==='12449530a3904877b95592965e067ddb9d62c410cb924b7851e0fa5c41936a1e' &&
    guard.status==='diagnostic' && guard.prepared===true && guard.rendered===false &&
    guard.message?.includes('must be higher than the chart') && same(guard.reads,imports)
}

function requestedStateEvidence(replay) {
  const docs='https://www.tradingview.com/pine-script-docs/'
  const runs=replay?.runs,live=replay?.live
  if(replay?.reference!==docs+'concepts/other-timeframes-and-data/#declared-variables' ||
    replay.collectionReference!==docs+'errors/RE10139/' ||
    replay.intrabarReference!==docs+'v5/concepts/other-timeframes-and-data/#requesting-intrabar-data' ||
    replay.executionReference!==docs+'language/execution-model/#executions-on-realtime-bars' ||
    replay.objectsReference!==docs+'language/objects/#creating-objects' ||
    replay.captureContainsScriptOutputs!==false || replay.bars!==10 || replay.comparisons!==979 || replay.differences!==0 ||
    !Array.isArray(runs) || sha256(JSON.stringify(runs.map(({name,version,source_sha256})=>[name,version,source_sha256])))!==
      'a2b950bf70380032487675ecc723d5094cef39632e402a4db9e75648d787455b')return false
  const checksByCase={
    counter:['chart',['requested',10,1]],
    'function-counter':['chart','requested'],
    'lower-tuple':['counter',['previous',9,9],'chart'],
    'separate-prefixes':['early','late','chart'],
    'independent-requests':[...Array.from({length:24},(_,i)=>'r'+(i+1)),'chart'],
    'bounded-history':[['requested',3,3],'chart'],
    'nested-call-paths':['chart1','requested1','chart2','requested2'],
    'collection-snapshots':[['previous',9,9],'size','last','chart'],
    'object-snapshots':[['value',10,1],'size','chartValue','chartSize'],
  }
  const localRun=run=>run?.status==='model' && Array.isArray(run.reads) && run.reads.length===0
  const replayChecks=(checks,keys,bars)=>keys && Object.keys(checks??{}).length===keys.length && keys.every(key=>{
    const [name,values,distinct]=Array.isArray(key)?key:[key,bars,bars]
    return matchesReplayValues(checks[name],bars,values,distinct)
  })
  if(!runs.every(run=>localRun(run)&&replayChecks(run.checks,checksByCase[run.name],10)))return false
  const liveFields=['requested','requestedIntrabar','chart','chartIntrabar','close',
    'requestedArray','requestedTickArray','chartArray','chartTickArray',
    'requestedBars','requestedTicks','chartBars','chartTicks','requestedMap','requestedMatrix','chartMap','chartMatrix']
  if(!localRun(live) || live.source_sha256!=='ccade13f48eed7b45482126cb6415eb85fb634939ec65a9fd392da93a5778263' ||
    live.frames?.length!==5)return false
  return live.frames.every((frame,i)=>frame.bars===(i<3?5:6) && frame.forming===(i!==2) &&
    replayChecks(frame.checks,liveFields,frame.bars))
}

function requestOperandEvidence(replay) {
  const docs='https://www.tradingview.com/pine-script-docs/'
  const concept='concepts/other-timeframes-and-data/'
  const sourceIds=rows=>sha256(JSON.stringify(rows.map(({name,version,source_sha256})=>[name,version,source_sha256])))
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
  const lookup='NASDAQ:CONTEXT',bars=10
  if(replay?.reference!==docs+'writing/profiling-and-optimization/#when-requesting-other-contexts' ||
    replay.staticReference!==docs+concept+'#nested-requests' ||
    !same(replay.intrabarReferences,[docs+'v5/'+concept+'#requesting-intrabar-data',docs+concept+'#requesting-intrabar-data']) ||
    replay.captureContainsScriptOutputs!==false || replay.syntheticForeignTicker!==lookup ||
    replay.bars!==bars || replay.comparisons!==180 || replay.differences!==0 ||
    !Array.isArray(replay.runs) || sourceIds(replay.runs)!=='64ad7abedc3e2fdd7550e726cd1243db2c85394937a1ee677241b2c10d6b6b38' ||
    !Array.isArray(replay.diagnostics) || sourceIds(replay.diagnostics)!=='96291122d92fed1e880831863ef7d9d8bbcc26406c6e6529da8878e6dc38d5e1')return false
  const fields={
    'sparse-tuple':{closeSize:2,volumeSize:2,last:6},
    'empty-tuple':{closeSize:1,volumeSize:1},
    'wrapped-collection':{close:10,size:1},
    'source-timeframe':{value:4},
    'fixed-nested':{result:1},
    'dynamic-nested':{result:1},
  }
  const oneMinute=[['bars','BINANCE:BTCUSDT','1']],other=[['bars',lookup,'5'],['symbol',lookup]]
  const reads={'sparse-tuple':oneMinute,'empty-tuple':oneMinute,'source-timeframe':[['bars','BINANCE:BTCUSDT','15']],
    'fixed-nested':other,'dynamic-nested':other}
  return replay.runs.every(run=>{
    const columns=fields[run.name]
    return run.status==='model' && same(run.reads,reads[run.name]??[]) &&
      same(Object.keys(run.checks??{}),Object.keys(columns)) &&
      Object.entries(columns).every(([name,distinct])=>matchesReplayValues(run.checks[name],bars,name==='last'?6:bars,distinct))
  }) && replay.diagnostics.every(run=>
    run.status==='diagnostic' && run.prepared===true && run.rendered===false && same(run.reads,[]) &&
    run.message?.startsWith('Failed to transpile Pine Script version '+run.version+': request.security_lower_tf()') &&
    run.message.includes(run.name.startsWith('mutable-')?'不能直接引用可變變數 n':'不能直接回傳集合'))
}

function tradingViewArgumentEvidence(replay) {
  if(replay?.fixture!=='testdata/pine-tv-request-arguments-20261123.json' ||
    replay.fixture_sha256!=='3b41d3f4298d98bca429ca3229b5fa2423e1f5154990e90aac68c73226c6f2ed' ||
    replay.source!=='TradingView Pine Logs, recorded from the browser Pine Editor' ||
    replay.captureContainsScriptOutputs!==true || replay.capturedDate!=='2026-11-23' ||
    replay.firstSession!=='2026-11-16' || replay.lastSession!=='2026-11-20' ||
    replay.chart?.symbol!=='TWSE_DLY:2330' || replay.chart?.timeframe!=='1D' ||
    replay.chart?.timezone!=='Asia/Taipei' || replay.chart?.dividendsAdjusted!==false ||
    replay.requestedSymbol!=='TWSE:0050' || replay.comparisons!==350 || replay.differences!==0 ||
    !Array.isArray(replay.cases) ||
    sha256(JSON.stringify(replay.cases.map(({id,version,source_sha256,reference_sha256})=>
      [id,version,source_sha256,reference_sha256])))!==
      '977643f84a71d28749f9669f99436ad9e36c2a124e9dba1287b0453611569a45')return false
  const components=['time','closeTime','open','high','low','close','volume']
  const pair=['chartSymbol','timeframe',
    ...components.map(key=>'chart_'+key),...components.map(key=>'requested_'+key),
    'nestedCount','chartCount','innerClose']
  const fields={
    'v5-static':pair,
    'v6-static':[...pair,'plainCount','plainChartCount','lowerCount','lowerChartCount'],
    'v6-dynamic':[...pair,'plainCount','plainChartCount','lowerCount','lowerChartCount'],
    'v6-effects':['time','ordinary','requested','chartCount','discardedCount'],
  }
  return replay.cases.every(({id,version,status,rows,loggedRows,shapeExact,checks,reads})=>{
    const expected=fields[id]
    const timeframe=version===5?'D':'1D'
    return status==='model' && rows===5 && loggedRows===5 && shapeExact===true &&
      Array.isArray(reads) && reads.some(([kind,symbol,tf])=>
        kind==='bars'&&symbol===replay.requestedSymbol&&tf===timeframe) &&
      reads.every(([kind,symbol,tf])=>
        (symbol===replay.requestedSymbol||symbol===replay.chart.symbol)&&
        (kind==='symbol'||kind==='bars'&&tf===timeframe)) &&
      JSON.stringify(Object.keys(checks??{}))===JSON.stringify(expected) &&
      expected.every(field=>checks[field].compared===5&&checks[field].differences===0)
  })
}

const nativePaletteFile='testdata/pine-tv-palette-merge-20261123.json'
const nativePaletteHash='61a18ed32def15217a23bad43a1b605c2557d8b9efbb36cee2094974593f7d1e'
const mergeConstants=new Set(['barmerge.gaps_off','barmerge.gaps_on','barmerge.lookahead_off','barmerge.lookahead_on'])

const nativeRealtimeColumns=['state','ordinary','intrabar','tick','accumulated','previousIntrabar','previousClose',
  'ema','sma','cumulative','highest']
function nativeRealtimeEvidence(replay){
  const name='testdata/pine-tv-btcusdt-realtime-20261123.json'
  const pinned='33bfe6829095244657da10807b1c0e730d37e2d8935bf2d6977df5a9741b3068'
  if(replay?.fixture!==name || replay.fixture_sha256!==pinned || replay.comparisons!==16014 ||
     replay.differences!==0 || replay.captures?.length!==2)return false
  const file=new URL('../'+name,parityDirectory)
  if(!existsSync(file))return false
  const text=readFileSync(file,'utf8').replaceAll('\r\n','\n')
  if(sha256(text)!==pinned)return false
  const fixture=JSON.parse(text)
  if(replay.source!==fixture.source || !Object.entries(fixture.chart).every(([k,v])=>replay.chart?.[k]===v))return false
  const plans=[
    {ticks:[94,104,101],models:300,combined:5,queuedUpdates:true,liveBatches:57,liveValues:5429,historyBatches:8,historyValues:93},
    {ticks:[124,121],models:246,combined:0,queuedUpdates:false,liveBatches:42,liveValues:4410,historyBatches:3,historyValues:43},
  ]
  const checksMatch=(checks,count)=>Object.keys(checks??{}).length===nativeRealtimeColumns.length &&
    nativeRealtimeColumns.every(name=>checks[name]?.compared===count && checks[name].differences===0)
  const logsMatch=(logs,batches,values)=>logs?.batches===batches && logs.emittedBatches===batches &&
    logs.compared===values && logs.differences===0 && logs.orderExact===true
  return fixture.captures.every((expected,i)=>{
    const c=replay.captures[i],p=plans[i]
    if(!c || c.version!==expected.version || c.begin!==expected.begin || c.end!==expected.end ||
       c.source_sha256!==expected.source_sha256 || sha256(expected.sourceLines.join('\n'))!==c.source_sha256 ||
       c.liveStatus!=='model' || c.historyStatus!=='model' || c.tickCounts?.join(',')!==p.ticks.join(',') ||
       c.models!==p.models || c.expectedModels!==p.models || c.combined!==p.combined || c.queuedUpdates!==p.queuedUpdates ||
       c.matchedClosedBars!==p.ticks.length || c.tailObservedAtOpen!==(i===0) ||
       !checksMatch(c.liveChecks,p.ticks.reduce((n,t)=>n+t,0)) || !checksMatch(c.histChecks,p.ticks.length) ||
       !logsMatch(c.liveLogs,p.liveBatches,p.liveValues) || !logsMatch(c.historyLogs,p.historyBatches,p.historyValues))
      return false
    return ['live','reload'].every(stage=>{
      const input=expected[stage]
      if(c[stage]?.file!==input.file || c[stage].sha256!==input.sha256)return false
      const csv=new URL('../testdata/'+input.file,parityDirectory)
      return existsSync(csv)&&sha256(readFileSync(csv))===input.sha256
    })
  })
}

function recordedPineCSVMatches(actual,expected){
  if(!Object.entries(expected).every(([key,value])=>typeof value==='object'||actual?.[key]===value))return false
  const csv=new URL('../testdata/'+expected.file,parityDirectory)
  return existsSync(csv)&&sha256(readFileSync(csv))===expected.sha256
}

function nativeSessionClocksEvidence(replay){
  const name='testdata/pine-tv-session-clocks-20261123.json'
  const hash='37008e544e2fea1905615e12aa18c6d511be3fa4c78a0026e86b86a77c5e56d2'
  if(replay?.fixture!==name || replay.fixture_sha256!==hash || replay.captures?.length!==9 ||
     replay.comparisons!==165907 || replay.missing!==48304 || replay.differences!==0)return false
  const file=new URL('../'+name,parityDirectory)
  if(!existsSync(file))return false
  const raw=readFileSync(file,'utf8').replaceAll('\r\n','\n')
  if(sha256(raw)!==hash)return false
  const fixture=JSON.parse(raw)
  if(replay.source!==fixture.source || JSON.stringify(replay.calendar)!==JSON.stringify(fixture.calendar))return false
  const capturesMatch=fixture.captures.every((expected,i)=>{
    const c=replay.captures[i], program=fixture.programs[expected.version]
    const warmup=expected.version===6?[expected.timeframe==='60'?1790744400000:1790745600000]:[]
    const reads=expected.chart==='twse'?[['calendar',2026]]:[]
    return c?.status==='model' && c.source_sha256===program.source_sha256 &&
      sha256(program.sourceLines.join('\n'))===c.source_sha256 && recordedPineCSVMatches(c,expected) &&
      JSON.stringify(c.addedWarmup)===JSON.stringify(warmup) && JSON.stringify(c.reads)===JSON.stringify(reads)
  })
  return capturesMatch && sha256(JSON.stringify(replay.captures.map(c=>c.checks)))===
    '8191fcabbb9ca2bc8757a912e15967dcb892700c5cc6bc2a1824cfd6a9f15bb1'
}

function nativeIntrabarEvidence(replay){
  const name='testdata/pine-tv-intrabars-20261123.json'
  const hash='bd26f9162ad2b4fba6a8b8779fb2b5f8517a4ca85474d78991aecc852ff930a5'
  if(replay?.fixture!==name || replay.fixture_sha256!==hash || replay.captures?.length!==6 || replay.tapes?.length!==2 ||
     replay.comparisons!==135416 || replay.missing!==0 || replay.differences!==0)return false
  const file=new URL('../'+name,parityDirectory)
  if(!existsSync(file))return false
  const raw=readFileSync(file,'utf8').replaceAll('\r\n','\n')
  if(sha256(raw)!==hash)return false
  const fixture=JSON.parse(raw), same=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
  if(replay.source!==fixture.source || !same(replay.chart,fixture.chart) ||
     sha256(fixture.tape.sourceLines.join('\n'))!==fixture.tape.source_sha256 ||
     !fixture.tapes.every((expected,i)=>recordedPineCSVMatches(replay.tapes[i],expected)))return false
  const matches=fixture.captures.every((expected,i)=>{
    const capture=replay.captures[i], program=fixture.programs[expected.version], modern=expected.version>=5
    const reads=fixture.tapes.flatMap(t=>Array.from({length:modern?5:1},()=>['bars',fixture.chart.symbol,t.timeframe]))
    return capture?.status==='model' && recordedPineCSVMatches(capture,expected) && same(capture.reads,reads) &&
      capture.source_sha256===program.source_sha256 && sha256(program.sourceLines.join('\n'))===capture.source_sha256 &&
      (!modern || capture.logs===capture.bars && same(capture.inputs,{matched:2439,differences:0}))
  })
  const d=replay.diagnostic, expected=fixture.diagnostics
  return matches && sha256(JSON.stringify(replay.captures.map(c=>[c.checks,c.tuples??null])))===
    '2808692035a616c3d3732870a6909196903a31e4a2e2102edaff2d1133e30928' &&
    d?.matched===true && d.prepared===true && d.status==='diagnostic' && d.code===expected.code && d.line===expected.line &&
    d.reference===expected.message && d.source_sha256===expected.source_sha256 &&
    sha256(expected.sourceLines.join('\n'))===d.source_sha256 &&
    /cannot (?:call array methods when id of array is|use an? array ID that is) ['"]?na\b/i.test(d.message??'')
}

function nativeIntrabarGapEvidence(replay){
  const name='testdata/pine-tv-intrabar-gaps-20261123.json'
  const hash='f21a30079c597ae5fd81d20c78a48c2d6f65e8a6b6ca93cedc4893b3e2a3d93a'
  if(replay?.fixture!==name || replay.fixture_sha256!==hash || replay.captures?.length!==6 ||
     replay.invalid?.length!==2 || replay.comparisons!==119146 || replay.missing!==52162 || replay.differences!==0)return false
  const file=new URL('../'+name,parityDirectory)
  if(!existsSync(file))return false
  const raw=readFileSync(file,'utf8').replaceAll('\r\n','\n')
  if(sha256(raw)!==hash)return false
  const fixture=JSON.parse(raw),same=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
  if(replay.source!==fixture.source || !same(replay.chart,fixture.chart) ||
     replay.tapeFixture!==fixture.tapeFixture || replay.tapeFixture_sha256!==fixture.tapeFixture_sha256 ||
     !same(replay.mismatchedInput,fixture.mismatchedInput))return false
  const ticker='TWSE_DLY:2330',barRead=tf=>['bars',ticker,tf],symbolRead=['symbol',ticker]
  const reads=[barRead('2'),barRead('3')], modernReads=[barRead('2'),symbolRead,
    ...Array.from({length:4},()=>barRead('2')),...Array.from({length:5},()=>barRead('3'))]
  const matches=fixture.captures.every((expected,i)=>{
    const c=replay.captures[i],{version,program}=expected,modern=version>=5
    return c?.status==='model' && recordedPineCSVMatches(c,expected) && same(c.reads,modern?modernReads:reads) &&
      c.source_sha256===program.source_sha256 && sha256(program.sourceLines.join('\n'))===c.source_sha256 &&
      (!modern || c.logs===c.bars && same(c.empty,{'2':1372,'3':1372}) &&
        sha256(JSON.stringify(c.inputs))==='947f6be92e128d160f922067efe3c2340b5c2f832743e4462b6504241e803111' &&
        c.tuples?.['2']?.volume?.excluded===1)
  })
  const invalidReads=[...Array.from({length:3},()=>['bars',fixture.invalidTicker,'2']),barRead('2'),symbolRead]
  const invalid=fixture.invalid.every((expected,i)=>{
    const c=replay.invalid[i],d=c?.diagnostic,ref=expected.diagnostic
    return c?.status==='model' && c.logs===2 && same(c.instants,[1795411200000,1795411500000]) &&
      recordedPineCSVMatches(c,expected) && same(c.reads,invalidReads) &&
      c.source_sha256===expected.program.source_sha256 && sha256(expected.program.sourceLines.join('\n'))===c.source_sha256 &&
      d?.matched===true && d.status==='diagnostic' && d.prepared===true && d.message===ref.message && d.reference===ref.message &&
      d.source_sha256===ref.program.source_sha256 && sha256(ref.program.sourceLines.join('\n'))===d.source_sha256
  })
  return matches && invalid && sha256(JSON.stringify(replay.captures.map(c=>[c.checks,c.tuples??null])))===
    '574b2cbf8ec61265a5744ccb0e95861af2750bd1ca23c2466ecba01d0beef4ae' &&
    sha256(JSON.stringify(replay.invalid.map(c=>c.checks)))==='f4889457133a14f1bb19a878c769f52b0e8cb7969eeb9e41aebbbf8a7f59abe4'
}

function nativeLiveIntrabarEvidence(replay){
  const name='testdata/pine-tv-btcusdt-intrabar-live-20261123.json'
  const hash='b9cf28de14f2a920c86f0dd5291bea0910c4c13fbdc8de4372309afe6b117885'
  const input='testdata/pine-binance-intrabar-live-20261123.json'
  const inputHash='fbd058aa560fc35d06dc8b4e2234cd2ba7e98599da3d854f430d273a34b9c1a4'
  if(replay?.fixture!==name || replay.fixture_sha256!==hash || replay.version!==6 ||
     replay.status!=='model' || replay.captured!==4 || replay.logged!==4 || replay.comparisons!==320 ||
     replay.differences!==0 || replay.first!==1795445150608 || replay.last!==1795445150830)return false
  const file=new URL('../'+name,parityDirectory),sourceFile=new URL('../'+input,parityDirectory)
  if(!existsSync(file)||!existsSync(sourceFile))return false
  const raw=readFileSync(file,'utf8').replaceAll('\r\n','\n')
  if(sha256(raw)!==hash || sha256(readFileSync(sourceFile,'utf8').replaceAll('\r\n','\n'))!==inputHash)return false
  const fixture=JSON.parse(raw)
  const expectedInput={fixture:input,sha256:inputHash,aggregateTrades:2995,individualFills:3,minuteBars:5,fields:91}
  return replay.source===fixture.source && JSON.stringify(replay.chart)===JSON.stringify(fixture.chart) &&
    fixture.program.source_sha256===replay.source_sha256 &&
    sha256(fixture.program.sourceLines.join('\n'))===replay.source_sha256 &&
    JSON.stringify(replay.inputs)===JSON.stringify(expectedInput) &&
    sha256(JSON.stringify(replay.reads))==='ae820e49c37baff50bee3f572e2e2adc3377d8fc86f9eb83116b3dba608f9dd0' &&
    sha256(JSON.stringify(replay.checks))==='400fca91f238e767c5e493600624c2a6825418d4f58672610070679d9b6c4b56'
}

function readPinnedReportFixture(replay,name,hash){
  if(replay?.fixture!==name || replay.fixture_sha256!==hash)return
  const file=new URL('../'+name,parityDirectory)
  if(!existsSync(file))return
  const raw=readFileSync(file,'utf8').replaceAll('\r\n','\n')
  if(sha256(raw)===hash)return JSON.parse(raw)
}

function taiwanRequestCountEvidence(hash){
  const file=new URL('pine-taiwan-request-count.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  const fixture=readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},'testdata/pine-tv-taiwan-request-count-20261125.json',
    '86245110e4e2ea99714c3afebc30026f62eeb41435e367341de790d4da80a2c8')
  if(!fixture||!/^[0-9a-f]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256 ||
     report.diagnostics?.length!==24||report.results?.length!==9)return false
  return fixture.diagnostics.every((spec,i)=>{
    const row=report.diagnostics[i]
    return row?.id===spec.id&&row.version===spec.version&&row.source_sha256===spec.source_sha256&&row.matched===true&&
      row.actual?.status==='diagnostic'&&row.actual.phase===spec.phase&&row.actual.message?.includes(spec.message)&&
      (spec.phase!=='compile'||row.actual.location?.line===spec.line&&row.actual.location?.column===spec.column)
  })&&fixture.valid.every((spec,i)=>{
    const row=report.results[i]
    return row?.id===spec.id&&row.version===spec.version&&row.source_sha256===spec.source_sha256&&
      row.csv_sha256===spec.csv_sha256&&row.status==='model'&&row.matched===true&&row.time===spec.first&&
      row.output?.length===1&&row.output[0]===row.reference
  })
}

const intrabarBoundaries={
  5:{hash:'22ccf317593131bbb2651e5811b55db5db918b410b7ab4173819300d0b1a7ca9',comparisons:5788,
    live:[61,2660,[488,1708,817,1708,684]],reload:[4,147,[32,112,74,112,53]],models:61},
  6:{hash:'cc0839251244d100b5bfbab550ba8c878373337aaf9d5f980aca2d7ed36c70d3',comparisons:51963,
    live:[588,25221,[4704,16464,6930,16464,7119]],reload:[3,105,[24,84,52,84,38]],models:588},
}

function nativeBoundaryEvidence(replay,version){
  const expected=intrabarBoundaries[version]
  const fixture=readPinnedReportFixture(replay,'testdata/pine-tv-btcusdt-intrabar-boundary-v'+version+'-20261123.json',expected.hash)
  if(!fixture || replay.version!==version || replay.source!==fixture.source ||
     replay.comparisons!==expected.comparisons || replay.differences!==0)return false
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
  if(!same(replay.chart,fixture.chart) || replay.source_sha256!==fixture.program.source_sha256 ||
     sha256(fixture.program.sourceLines.join('\n'))!==replay.source_sha256 ||
     !recordedPineCSVMatches(replay.inputs,fixture.inputs) ||
     !['live','reload'].every(mode=>recordedPineCSVMatches(replay.captures?.[mode],fixture[mode])))return false
  const valid=(run,rows,inputs,counts)=>{
    if(run?.status!=='model' || run.expected!==rows || run.logged!==rows ||
       run.differences!==0 || run.verifiedInputFields!==inputs)return false
    const checks=[run.checks?.main,...fixture.timeframes.flatMap(tf=>[run.checks?.[tf]?.scalar,run.checks?.[tf]?.array])]
    return run.comparisons===counts.reduce((sum,n)=>sum+n,0) &&
      checks.every((check,i)=>check?.compared===counts[i] && check.differences===0)
  }
  const {live,reload}=replay, {begin,end}=fixture, closes=[begin]
  if(version===5)closes.push(begin+300000)
  return valid(live,...expected.live) && valid(reload,...expected.reload) &&
    live.models===expected.models && live.batched===1 && same(live.opens,[...closes,end]) && same(live.closes,closes) &&
    (version===5 || live.sameChartChanges?.updates===348 && sha256(JSON.stringify(live.sameChartChanges))===
      '8882a49fdbff47e50fc0cbd55a8fbf3124b92a4917a381f87c9fed0a68757e2f')
}

function twseIntrabarRecheckEvidence(replay){
  const fixture=readPinnedReportFixture(replay,'testdata/pine-tv-twse-2330-0958-20261123.json',
    '6081b9b9142a7be1605dc366beb03a7cba52de2661bf4758452035682277d702')
  if(!fixture || replay.source!==fixture.source || replay.version!==6 || replay.status!=='model' ||
     replay.chartBars!==6 || replay.verifiedChartFields!==42 || replay.verifiedChildFields!==294 ||
     replay.comparisons!==336 || replay.differences!==0 || replay.suspectTime!==fixture.suspectTime)return false
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
  const matches=(actual,refs)=>Object.entries(refs).every(([k,ref])=>recordedPineCSVMatches(actual?.[k],ref))
  if(!same(replay.primaryChart,fixture.primaryChart) || !same(replay.secondaryChart,fixture.secondaryChart) ||
     !matches(replay.captures,fixture.captures) || !matches(replay.previous,fixture.previous) ||
     !recordedPineCSVMatches(replay.exchange,fixture.exchange) ||
     !Object.entries(fixture.programs).every(([key,p])=>replay.source_sha256?.[key]===p.source_sha256 &&
       sha256(p.sourceLines.join('\n'))===p.source_sha256))return false
  const {suspectTime,precedingTime}=fixture
  const old=[suspectTime,suspectTime+120000,2020,2020,2015,2020]
  if(!same(replay.previousSuspect,{chart:[...old,6000],v5:[...old,11000],v6:[...old,11000]}) ||
     !same(replay.currentSuspect,{chart1m:[],chart2m:[],request1m:[],request2m:[]}) ||
     !same(replay.preceding,{previous:[precedingTime,suspectTime,2015,2020,2010,2020,163000],
       current:[precedingTime,suspectTime,2015,2015,2010,2010,61000]}))return false
  const ticker=fixture.secondaryChart.symbol
  return same(replay.reads,[['bars',ticker,'1'],['symbol',ticker],['bars',ticker,'2']]) &&
    ['1','2'].every((tf,i)=>{
      const c=replay.checks?.[tf]
      return c?.compared===[224,112][i] && c.differences===0 && c.unexpected===0
    })
}

function nativeCompanyEventEvidence(replay){
  const name='testdata/pine-tv-company-events-20261123.json'
  const hash='e3ce4593cc503db4929da18b17995a34848d4a1704dafc675cc909d12dde8756'
  if(replay?.fixture!==name || replay.fixture_sha256!==hash || replay.comparisons!==508973 ||
     replay.missing!==302091 || replay.differences!==0 || replay.captures?.length!==6 ||
     replay.diagnostics?.length!==2 || sha256(JSON.stringify(replay.actions??[]))!==
       '9fa132ea605a28d45ea4858e4635d9cfe7a9b484ebd01acb72fb65de592b8ad7')return false
  const file=new URL('../'+name,parityDirectory)
  if(!existsSync(file))return false
  const raw=readFileSync(file,'utf8').replaceAll('\r\n','\n')
  if(sha256(raw)!==hash)return false
  const fixture=JSON.parse(raw)
  if(replay.source!==fixture.source || replay.etf!==fixture.etf ||
     !Object.entries(fixture.chart).every(([key,value])=>replay.chart?.[key]===value))return false
  const fields=fixture.fields.filter(f=>f.kind!=='earnings').flatMap(f=>['on_on','off_on','on_off','off_off'].map(s=>f.name+'_'+s))
  const price=['time','closeTime','open','high','low','close','volume']
  const exported=['chart_time','chart_close_time','chart_open','chart_high','chart_low','chart_close','chart_volume']
  const bars=[603,3020,601,3005,601,3005]
  const start=[1717030800000,1716944400000,1717376400000,1717376400000,1717376400000,1717376400000]
  const matches=(checks,names,points)=>Object.keys(checks??{}).length===names.length && names.every(n=>{
    const c=checks[n]
    return c?.compared===points && c.differences===0 && Number.isSafeInteger(c.missing) && c.missing>=0 && c.missing<=points &&
      (c.missing===points?c.firstValid===null:Number.isSafeInteger(c.firstValid))
  })
  const capturesMatch=fixture.captures.every((expected,i)=>{
    const c=replay.captures[i],legacy=expected.version===4
    const source=fixture.sources[expected.version]
    const requests=fixture.fields.filter(f=>!legacy||f.field!=='standardized').map(f=>['events',f.kind,f.ticker])
    return c?.version===expected.version && c.timeframe===expected.timeframe && c.format===expected.format &&
      recordedPineCSVMatches(c,{file:expected.file,sha256:expected.sha256}) &&
      c.status==='model' && c.source_sha256===source.source_sha256 && sha256(source.sourceLines.join('\n'))===c.source_sha256 &&
      c.bars===bars[i] && c.first===start[i] && c.last===(c.timeframe==='1D'?1795395600000:1795410000000) &&
      c.logs===(legacy?0:c.bars) && JSON.stringify(c.reads)===JSON.stringify(requests) &&
      matches(c.checks,legacy?[...fields,...exported]:fields,c.bars) && matches(c.logChecks,[...price,...fields],c.logs)
  })
  if(!capturesMatch || sha256(JSON.stringify(replay.captures.map(c=>c.earningsNative)))!==
     '36e5d92be676fa9c011beca73ebd610a8b9b638ff7793f85c1d3634d9ec3d696')return false
  const checked=replay.captures.flatMap(c=>[...Object.values(c.checks),...Object.values(c.logChecks)])
  if(checked.reduce((n,c)=>n+c.missing,0)!==replay.missing)return false
  return fixture.diagnostics.every((expected,i)=>{
    const d=replay.diagnostics[i]
    return d?.reference===expected.message && d.line===expected.line && d.source_sha256===expected.source_sha256 &&
      sha256(expected.sourceLines.join('\n'))===d.source_sha256 && d.status==='diagnostic' && d.prepared===false &&
      d.matched===true && typeof d.message==='string' && d.message.includes(expected.message.split("'")[1])
  })
}

function nativeActualEarningsEvidence(replay,company){
  const minute='testdata/pine-tv-tsmc-intraday-eps-20261123.json'
  const minuteHash='bc06753086ade3efa5b9b2216441bf9e8a45301c9e7a288ae90850d304956e45'
  const issuer='internal/httpapi/pine_tsmc_earnings_releases.json'
  const issuerHash='254e1494ab857f9b02c3757139c3a3d50d2f0b425f7ca1dbdcdaa6d6ab48c9ec'
  if(replay?.company_fixture!==company.fixture || replay.minute_fixture!==minute || replay.minute_fixture_sha256!==minuteHash ||
     replay.earnings_source!==issuer || replay.earnings_source_sha256!==issuerHash || replay.releases!==11 ||
     replay.captures?.length!==9 || replay.comparisons!==119200 || replay.missing!==59466 || replay.differences!==0)return false
  const timing=readPinnedReportFixture(replay.timing,'testdata/pine-tv-tsmc-earnings-clock-20261124.json',
    '7c71a6adc605cb8e720942a7f317361b4c968b658b24709f205c9e2f7c4c7391')
  const observations='internal/httpapi/pine_tsmc_earnings_observations.json'
  const observationsHash='a6dcdd31fb8b61d7fc1f2f9b68233cd7abae94f77d3584a11a5e373263b13edd'
  const observationsFile=new URL('../'+observations,parityDirectory)
  if(!timing || replay.timing.observations!==observations || replay.timing.observations_sha256!==observationsHash ||
     !existsSync(observationsFile) || sha256(readFileSync(observationsFile,'utf8').replaceAll('\r\n','\n'))!==observationsHash)return false
  if(replay.timing.captures?.length!==timing.captures.length || !timing.captures.every((capture,i)=>{
    const {id,file,rows,sha256:digest,source_sha256}=capture
    return sha256(capture.sourceLines.join('\n'))===source_sha256 && recordedPineCSVMatches(replay.timing.captures[i],
      {id,file,rows,sha256:digest,source_sha256,pulses:[15,89][i]})
  }))return false
  const availableAt=Date.parse('2026-04-16T12:00:18Z')
  if(replay.availability?.availableAt!==availableAt || replay.availability.before!==availableAt-1 ||
     JSON.stringify(replay.availability.values)!=='[[null,null,1],[22.08,22.08,1]]')return false
  const minuteFile=new URL('../'+minute,parityDirectory),issuerFile=new URL('../'+issuer,parityDirectory)
  if(!existsSync(minuteFile)||!existsSync(issuerFile))return false
  const nativeText=readFileSync(minuteFile,'utf8').replaceAll('\r\n','\n')
  const issuerText=readFileSync(issuerFile,'utf8').replaceAll('\r\n','\n')
  if(sha256(nativeText)!==minuteHash || sha256(issuerText)!==issuerHash)return false
  const fixture=JSON.parse(nativeText)
  if(sha256(fixture.sourceLines.join('\n'))!==fixture.source_sha256 || JSON.parse(issuerText).length!==replay.releases)return false
  const minuteReads=Array.from({length:3},()=>['events','earnings',fixture.symbol])
  const bounds=[[1775005200000,1795410900000],[1775005200000,1795411200000],[1791766800000,1795411440000]]
  const expected=[...company.captures,...fixture.captures.map((capture,i)=>({...capture,version:fixture.version,
    source_sha256:fixture.source_sha256,first:bounds[i][0],last:bounds[i][1],reads:minuteReads}))]
  const capturesMatch=expected.every((e,i)=>{
    const c=replay.captures[i]
    return c?.status==='model' && c.version===e.version && c.timeframe===e.timeframe && c.bars===e.bars &&
      c.first===e.first && c.last===e.last && c.source_sha256===e.source_sha256 &&
      JSON.stringify(c.reads)===JSON.stringify(e.reads) && recordedPineCSVMatches(c,{file:e.file,sha256:e.sha256})
  })
  if(!capturesMatch)return false
  const checks=replay.captures.map(c=>Object.entries(c.checks??{}))
  const reference=checks.map(c=>c.map(([key,m])=>[key,m.compared,m.missing,m.firstValid,m.pulseTimes?.expected??null]))
  return sha256(JSON.stringify(reference))==='d034f2eb64c996db73455fe028b968e16f4c2bd038a4e70907e4f2a8c1f9a490' &&
    checks.flat().every(([,m])=>m.differences===0 && m.differingBars?.length===0 && (!m.pulseTimes ||
      m.pulseAmountsMatch===true && JSON.stringify(m.pulseTimes.expected)===JSON.stringify(m.pulseTimes.actual)))
}

const taiwanDollarFixture='testdata/pine-tv-taiwan-dollar-20261126.json'
const taiwanDollarDigest='667743773a483240b9dc9963714fa400fc361d823b63016ba7af5859d48b4444'
function nativeCurrencyEvidence(replay){
  const fixture=readPinnedReportFixture(replay,'testdata/pine-tv-btcusdt-fx-20261124.json',
    'cf7bfbab07df9832193ceab16e833358867db5658a9895528b397e5d57cb7329')
  if(!fixture || replay.bars!==754 || replay.comparisons!==20432 || replay.missing!==3016 || replay.differences!==0 ||
     JSON.stringify(replay.chart)!==JSON.stringify(fixture.chart) ||
     sha256(JSON.stringify(replay.fxPairs??null))!=='f7eaba46d8d606c7d6dfa438147556195bd0335f9378aeae25fcf270104cc693')return false
  const captureMatches=(actual,expected)=>{
    const {id,category,version,timeframe,file,sha256:digest,source_sha256}=expected
    return sha256(expected.sourceLines.join('\n'))===source_sha256 &&
      recordedPineCSVMatches(actual,{id,category,version,timeframe,file,sha256:digest,source_sha256})
  }
  const observed=fixture.captures.filter(c=>['quotes','clock','security'].includes(c.category))
  if(replay.observations?.length!==observed.length || !observed.every((ref,i)=>{
    const c=replay.observations[i]
    if(!captureMatches(c,ref) || c.bars!==ref.distinctRows-(ref.category==='clock'?1:0))return false
    if(ref.category!=='clock')return true
    return ['usd_twd','twd_usd','usd_jpy','eur_usd','eur_jpy'].every((name,index)=>{
      const comparison=c.candidateDifferences?.[name]
      return comparison?.compared===330 && comparison.differences===(index<2?0:330)
    })
  }))return false
  const rates=fixture.captures.filter(c=>c.category==='rates')
  if(replay.captures?.length!==rates.length || !rates.every((ref,i)=>{
    const c=replay.captures[i], count=ref.distinctRows
    const length=ref.timeframe==='1D'?86_400_000:Number(ref.timeframe)*60_000
    const logNames=ref.columns, plotNames=logNames.slice(7)
    const runs=(checks,names)=>JSON.stringify(Object.keys(checks??{}))===JSON.stringify(names) &&
      names.every(name=>{
        const value=checks[name],missing=['none_to_usd','invalid'].includes(name)
        return value.compared===count && value.differences===0 && value.missing===(missing?count:0) && !value.first
      })
    const reads=['USD','TWD','NONE','?'].map(code=>['events','currency_rate',code])
    return captureMatches(c,ref) && c.status==='model' && c.bars===count && c.first===1794268800000 &&
      c.last===c.first+(count-1)*length && c.logs?.rows===count && c.logs.exactWidth===true &&
      runs(c.logs.checks,logNames) && runs(c.plots,plotNames) && JSON.stringify(c.reads)===JSON.stringify(reads) &&
      plotNames.every(name=>c.plots[name].firstValid===(c.plots[name].missing?null:c.first) &&
        c.plots[name].lastValid===(c.plots[name].missing?null:c.last))
  }))return false
  const constants=fixture.captures.filter(c=>c.category==='constants')
  if(replay.constants?.length!==constants.length || !constants.every((ref,i)=>{
    const c=replay.constants[i]
    return captureMatches(c,ref) && c.status==='model' && c.emitted===ref.codes.length &&
      c.logTime===(ref.version===6?1795449600000:1795176000000) &&
      JSON.stringify(Object.keys(c.values??{}))===JSON.stringify(ref.codes) &&
      ref.codes.every(code=>c.values[code].actual===code && c.values[code].expected===code)
  }))return false
  const diagnostics=fixture.diagnostics.filter(d=>d.id!=='clock6-named-to')
  return replay.diagnostics?.length===diagnostics.length && diagnostics.every((ref,i)=>{
    const d=replay.diagnostics[i]
    if(d.id!==ref.id||d.reference!==ref.compilerMessage||d.source_sha256!==ref.source_sha256||
      sha256(ref.sourceLines.join('\n'))!==ref.source_sha256||d.status!=='diagnostic'||d.matched!==true)return false
    const actual=d.message?.replace(/^Failed to transpile Pine Script version 5: /,'')
    if(d.historicalMessageMatched!==(actual===ref.compilerMessage))return false
    if(i===0)return d.historicalMessageMatched===true
    const repeat=d.repeatedReference
    const updated=readPinnedReportFixture({fixture:'testdata/'+repeat?.file,fixture_sha256:taiwanDollarDigest},taiwanDollarFixture,taiwanDollarDigest)
    const observation=updated?.diagnostics.find(c=>c.id===repeat.id&&c.source.sha256===ref.source_sha256)
    return observation!==undefined&&actual===observation.message&&repeat.message===actual
  })
}

function nativeEconomicEvidence(replay){
  const fixture=readPinnedReportFixture(replay,'testdata/pine-tv-economic-20261124.json',
    '9b2c67e947fcf528f2d5106c607cdd2c855e2e82188ec6815b6e435b320247a5')
  if(!fixture || replay.source!==fixture.source || replay.captures?.length!==fixture.captures.length ||
     replay.diagnostics?.length!==fixture.diagnostics.length || replay.observations?.length!==fixture.datasets.length)
    return false
  const policy=replay.cbcPolicyRate, policyFile='internal/httpapi/pine_economic_tw_rate.json'
  const policyHash='f6588aa7efcb21e9618d730b7ed34f09db554877fd97dde7522fc2bd82b1c71d'
  const published=new URL('../'+policyFile,parityDirectory)
  if(policy?.source!==policyFile || policy.source_sha256!==policyHash || policy.matched!==38 ||
     policy.first!=='2017-06-22' || policy.last!=='2026-09-17' || !existsSync(published) ||
     sha256(readFileSync(published,'utf8').replaceAll('\r\n','\n'))!==policyHash)return false
  const fed=replay.fedPolicyRate, fedFile='internal/httpapi/pine_economic_us_rate.json'
  const fedHash='a26a51096092eb1d064a581a18289d1063ad1997f556df38d85bbef8ef099b51'
  const fedSource=new URL('../'+fedFile,parityDirectory)
  if(fed?.source!==fedFile || fed.source_sha256!==fedHash || fed.matched!==76 || fed.first!=='2017-07-26' ||
     fed.last!=='2026-10-28' || fed.publicationTimes?.join(',')!=='10:00,14:00,17:00' || !existsSync(fedSource) ||
     sha256(readFileSync(fedSource,'utf8').replaceAll('\r\n','\n'))!==fedHash ||
     !nativeRateCandleEvidence(replay.rateCandles) || !nativeBlsMonthlyEvidence(replay.blsMonthly) ||
     !nativeDgbasMonthlyEvidence(replay.dgbasMonthly))return false
  const points=[38,112,112,112,38,10,76,111,112,10]
  if(!fixture.datasets.every((expected,i)=>{
    const actual=replay.observations[i]
    return Object.entries(expected).every(([k,v])=>actual?.[k]===v) &&
      actual.points===points[i] && /^[a-f0-9]{64}$/.test(actual.observations_sha256)
  }))return false
  const totals={economic:0,security:0,barState:0}
  const matched=fixture.captures.every((ref,i)=>{
    const c=replay.captures[i], warmup=ref.market==='tw'?1:0
    const {id,version,market,timeframe,category,file,sha256:digest,csv_sha256,source_sha256,exportedAt,formingBar,liveOnExport}=ref
    if(!recordedPineCSVMatches(c,{id,version,market,timeframe,category,file,sha256:digest,csv_sha256,source_sha256,exportedAt,formingBar,liveOnExport}) ||
       sha256(ref.sourceLines.join('\n'))!==source_sha256 ||
       c.status!=='model' || c.prepared!==true || c.rendered!==true || c.message!==null ||
       c.inputBars!==ref.rows-1 || c.warmup!==warmup || c.bars!==ref.rows-1-warmup ||
       !(warmup?c.first>ref.firstBar:c.first===ref.firstBar) || c.first>c.last || c.last>=formingBar ||
       JSON.stringify(Object.keys(c.checks??{}))!==JSON.stringify(ref.titles))return false
    const hasReads=(kind,key,symbol)=>c.reads?.some(r=>r[0]===kind&&r[1]===key&&r[2]===symbol)
    if(category==='data' && (c.reads?.length!==40 || !fixture.datasets.every(d=>
      hasReads('bars',d.symbol,'1D')&&hasReads('events','economic',d.region))))return false
    if(category==='identifiers' && (c.reads?.length!==6 ||
      !c.reads.every(r=>r[0]==='events'&&r[1]==='economic') ||
      !['TW',' TW ','ZZ'].every(region=>hasReads('events','economic',region))))return false
    return ref.titles.every(name=>{
      const check=c.checks[name]
      const group=name.endsWith(' realtime')?'barState':/ (date|end|source)$/.test(name)?'security':'economic'
      totals[group]+=check.compared
      return check.compared===c.bars && check.differences===0 && check.maxError===0 && !check.first
    })
  })
  if(!matched)return false
  const chartRanges=replay.captures.map(c=>[c.id,c.first,c.last,
    Object.values(c.checks).map(k=>[k.missing,k.firstValid,k.lastValid])])
  return sha256(JSON.stringify(chartRanges))==='fb57e9297176f1deadcdcd81b4185b6a08e8feb810feafe07567da5c5c4d320c' &&
    totals.economic===329176 && totals.security===310920 && totals.barState===10364 &&
    Object.entries(totals).every(([key,count])=>replay.totals?.[key]?.compared===count&&replay.totals[key].differences===0) &&
    fixture.diagnostics.every(({sourceLines,...ref},i)=>{
      const d=replay.diagnostics[i]
      return Object.entries(ref).every(([k,v])=>d?.[k]===v) &&
        sha256(sourceLines.join('\n'))===ref.source_sha256 && d.status==='diagnostic' &&
        d.prepared===true && d.rendered===false && d.localMessage===ref.message &&
        JSON.stringify(d.reads)===JSON.stringify([['events','economic',ref.region]])
    })
}

function nativeRateCandleEvidence(replay){
  const fixture=readPinnedReportFixture(replay,'testdata/pine-tv-policy-rates-iab-20261124.json',
    '73fee8d11cbd055a933bc49a55b909be3e9ca09e9c3d1f3f064e335979fe0a3a')
  if(!fixture || replay.source!==fixture.source || replay.comparisons!==23840 || replay.differences!==0 ||
     replay.captures?.length!==fixture.captures.length ||
     JSON.stringify(replay.directSourceChart)!==JSON.stringify(fixture.directSourceChart) ||
     JSON.stringify(replay.reads)!==JSON.stringify(['TW','US'].map(region=>'/pine-data/'+region+'?function=economic&field=INTR&end=2026-11-24')))
    return false
  return fixture.captures.every(({sourceLines,titles,...ref},i)=>{
    const c=replay.captures[i]
    return recordedPineCSVMatches(c,ref) && sha256(sourceLines.join('\n'))===ref.source_sha256 &&
      c.status==='model' && c.prepared===true && c.rendered===true && c.message===null &&
      c.inputBars===299 && c.comparedBars===298 && c.warmup===1 &&
      JSON.stringify(Object.keys(c.checks??{}))===JSON.stringify(titles) &&
      ['US','TW'].every(region=>c.reads?.some(r=>r.join('/')==='bars/ECONOMICS:'+region+'INTR/1D') &&
        c.reads?.some(r=>r.join('/')==='events/economic/'+region)) &&
      titles.every(name=>{
        const v=c.checks[name]
        return v.compared===298 && v.differences===0 && v.maxError===0 && !v.first &&
          (name.endsWith(' volume')?v.missing===298&&v.firstValid===null&&v.lastValid===null:v.missing<298)
      })
  })
}

function nativeBlsMonthlyEvidence(replay){
  const fixture=readPinnedReportFixture(replay,'testdata/pine-tv-us-labor-iab-20261124.json',
    'e193af0b8d209dabf17a745162ec2a7eed7da44741b69b67db4d727dff0e4ba0')
  const source='internal/httpapi/pine_economic_us_monthly.json'
  const hash='d873a58d1dcf1337b18bf00982fa3d83bb3ac1acbbe960bb1758689fe488fd83'
  const published=new URL('../'+source,parityDirectory)
  if(!fixture || replay.source!==source || replay.source_sha256!==hash || !existsSync(published) ||
     sha256(readFileSync(published,'utf8').replaceAll('\r\n','\n'))!==hash ||
     replay.comparisons!==6888 || replay.differences!==0 || replay.captures?.length!==4 || replay.series?.length!==2 ||
     JSON.stringify(replay.cutoffs)!==JSON.stringify(fixture.cutoffs) ||
     JSON.stringify(replay.priceFeedReads)!==JSON.stringify(['CPI','NFP'].map(field=>'/pine-data/US?function=economic&field='+field+'&end=2026-11-24')))
    return false
  const versions={CPI:[111,111,[]],NFP:[781,112,['2020-05-11']]}
  const complete=fixture.series.every(({id,field,file,sha256,csv_sha256,url,api,records,vintages},i)=>{
    const data=replay.series[i], [revisions,matched,dateOnly]=versions[field]
    return recordedPineCSVMatches(data,{id,field,file,sha256,csv_sha256,url,api,records,vintages,revisions,matched}) &&
      data.first===Date.parse('2017-07-31') && data.last===Date.parse('2026-10-31') &&
      JSON.stringify(data.dateOnlyClocks)===JSON.stringify(dateOnly)
  })
  return complete && fixture.captures.every(({sourceLines,titles,...ref},i)=>{
    const c=replay.captures[i], expectedBars=ref.rows-2
    if(!recordedPineCSVMatches(c,ref) || sha256(sourceLines.join('\n'))!==ref.source_sha256 ||
       c.status!=='model' || c.prepared!==true || c.rendered!==true || c.message!==null ||
       c.inputBars!==ref.rows-1 || c.comparedBars!==expectedBars ||
       JSON.stringify(c.reads)!=='[["events","economic","US"],["events","economic","US"]]' ||
       JSON.stringify(Object.keys(c.checks??{}))!==JSON.stringify(titles))return false
    const shutdown=ref.timeframe==='1W'?{time:Date.parse('2025-10-27'),plots:[324.8,null,-140,-140]}:undefined
    return JSON.stringify(c.shutdown)===JSON.stringify(shutdown) && titles.every(name=>{
      const check=c.checks[name]
      return check.compared===expectedBars && check.differences===0 && check.maxError===0 && !check.first
    })
  })
}

function nativeDgbasMonthlyEvidence(replay){
  const fixture=readPinnedReportFixture(replay,'testdata/pine-tv-tw-monthly-iab-20261124.json',
    'ab09a5705040febdce488de47e83617a477e76ccb76751ac7b7afd283754b56f')
  if(!fixture || replay.publications!==224 ||
     JSON.stringify(replay.dateOnly)!=='[{"kind":"labor","period":"2018-11","published":"2018-12-22"}]' ||
     JSON.stringify(replay.dataset)!==JSON.stringify(fixture.dataset))return false
  const source='internal/httpapi/pine_economic_tw_monthly.json'
  const hash='9077d36ad66853100d0fdd4fa90500b94b1e22b0982dc0a9afd85997d53bc39d'
  const file=new URL('../'+source,parityDirectory)
  const archive=new URL('../testdata/'+fixture.dataset.file,parityDirectory)
  if(replay.source!==source || replay.source_sha256!==hash || !existsSync(file) || !existsSync(archive) ||
     sha256(readFileSync(file,'utf8').replaceAll('\r\n','\n'))!==hash ||
     sha256(readFileSync(archive))!==fixture.dataset.sha256) return false
  const fields=['CPI','IRYY','UR'], revisionCounts=[311,253,248], differences=[14,1,59], earlierValues=[13,1,59]
  if(replay.series?.length!==fields.length || replay.rawDaily?.length!==fields.length ||
     JSON.stringify(replay.priceFeedReads)!==JSON.stringify(fields.map(field=>'/pine-data/TW?function=economic&field='+field+'&end='+fixture.asOf)))return false
  if(!fields.every((field,i)=>{
    const s=replay.series[i], raw=replay.rawDaily[i]
    return s.field===field && s.symbol==='ECONOMICS:TW'+field && s.revisions===revisionCounts[i] &&
      s.observations===112 && s.matched===112-differences[i] && s.differences?.length===differences[i] &&
      s.differences.filter(d=>d.earlierAvailability?.length).length===earlierValues[i] &&
      raw.field===field && raw.times===112 && raw.closeDifferences===differences[i]
  }))return false
  if(replay.captures?.length!==fixture.captures.length ||
     !['sameInputs','siteInputs','siteVsNative'].every(key=>replay[key]?.compared===8944 &&
        replay[key].differences===(key==='siteVsNative'?638:0)))return false
  if(replay.forming?.sameInputs?.compared!==16 || replay.forming.sameInputs.differences!==0 ||
     replay.forming.siteVsNative?.compared!==16 || replay.forming.siteVsNative.differences!==2)return false
  return fixture.captures.every(({sourceLines,titles,...ref},i)=>{
    const c=replay.captures[i], bars=ref.rows-Number(ref.lastBarRealtime)-1
    return recordedPineCSVMatches(c,ref) && sha256(sourceLines.join('\n'))===ref.source_sha256 &&
      c.status==='model' && c.prepared===true && c.rendered===true && c.warmup===1 &&
      c.inputBars===bars+1 && c.comparedBars===bars &&
      JSON.stringify(c.reads)===JSON.stringify(fields.map(()=>['events','economic','TW'])) &&
      ['sameInputs','siteInputs','siteVsNative'].every(key=>{
        const checks=c[key]
        return JSON.stringify(Object.keys(checks??{}))===JSON.stringify(titles) && titles.every(title=>{
          const check=checks[title], native=c.sameInputs[title]
          return check.compared===bars && check.missing===native.missing &&
            check.firstValid===native.firstValid && check.lastValid===native.lastValid &&
            (key==='siteVsNative' || check.differences===0 && check.maxError===0 && !check.first)
        }) && (key!=='siteVsNative' || Object.values(checks).reduce((n,m)=>n+m.differences,0)===(ref.timeframe==='1W'?196:123))
      }) && (ref.lastBarRealtime
        ? c.forming?.replayAt===Date.parse(ref.exportedAt) && titles.every(title=>{
          const exact=c.forming.sameInputs?.[title], site=c.forming.siteVsNative?.[title]
          if(exact?.compared!==1 || exact.differences!==0 || site?.compared!==1)return false
          return title==='TW UR on'
            ? site.differences===1 && site.first?.time===ref.lastBar && site.first.expected===null && site.first.actual===3.33
            : site.differences===0
        })
        : c.forming===null)
  })
}

function nativePriceCurrencyEvidence(replay){
  const fixture=readPinnedReportFixture(replay,'testdata/pine-tv-price-currency-20261124.json',
    '0f3d34aa8484303a7588376ade8f38973406f6d29eaacd9a443df083b5caf530')
  if(!fixture || replay.comparisons!==11242 || replay.differences!==0 || replay.missing!==24 || replay.rateSamples!==32 ||
     replay.sourceInputs_sha256!=='84d983e89e8870d9484cbb37b41ce75816f6787df73ac1cbce113a5c036a9529' ||
     JSON.stringify(replay.sourceBars)!=='[["TWSE_DLY:2330","1D",28],["TWSE_DLY:2330","60",140],["TWSE_DLY:2330","1W",6],["FX_IDC:TWDUSD","1D",33]]')
    return false
  const captureMatches=(actual,expected)=>{
    const {id,version,symbol,timeframe,file,rows,sha256:digest,source_sha256}=expected
    return sha256(expected.sourceLines.join('\n'))===source_sha256 &&
      recordedPineCSVMatches(actual,{id,version,symbol,timeframe,file,rows,sha256:digest,source_sha256})
  }
  const captures=new Map(fixture.captures.map(c=>[c.id,c]))
  if(!captureMatches(replay.observed?.forex,captures.get('fx'))||replay.observed.forex.uniqueBars!==33||
     !captureMatches(replay.observed?.context,captures.get('context')))return false
  const nativeContext=replay.observed.context.metadata
  const target=(code,tick,scale,move)=>['='+JSON.stringify({'currency-id':code,symbol:'TWSE_DLY:2330'}),code,tick,scale,move,1]
  if(JSON.stringify(nativeContext)!==JSON.stringify({
    orig:['TWSE_DLY:2330','TWD',5,1,5,1],same:target('TWD',5,1,5),empty:['TWSE_DLY:2330','TWD',5,1,5,1],
    usd:target('USD',0.01,100,1),jpy:target('JPY',1,1,1),eur:target('EUR',0.01,100,1),inner:target('USD',0.01,100,1),
  }))return false
  const diagnostic=replay.diagnostic, ref=fixture.diagnostic
  if(sha256(ref.sourceLines.join('\n'))!==ref.source_sha256 || diagnostic?.source_sha256!==ref.source_sha256 ||
     diagnostic.version!==4 || diagnostic.line!==3 || diagnostic.compilerMessage!==ref.compilerMessage ||
     diagnostic.status!=='diagnostic' || diagnostic.matched!==true || !diagnostic.message?.includes('security(currency)'))return false
  return replay.captures?.length===3 && ['v5','v6','same'].every((id,i)=>{
    const expected=captures.get(id), c=replay.captures[i], same=id==='same'
    if(!captureMatches(c,expected)||c.status!=='model'||c.inputChartBars!==(same?28:42)||c.warmupChartBars!==(same?0:7)||
       JSON.stringify(Object.keys(c.logs??{}))!==JSON.stringify(Object.keys(expected.columns)))return false
    const allLogs=Object.entries(expected.columns).every(([tag,names])=>{
      const log=c.logs[tag],rows=tag==='FXSAME'?28:tag==='CONVERT'?35:115
      return log?.rows===rows && log.emitted===rows && log.chronological===true &&
        JSON.stringify(Object.keys(log.checks??{}))===JSON.stringify(names) &&
        names.every(name=>log.checks[name].compared===rows && log.checks[name].differences===0 &&
          log.checks[name].missing===0 && !log.checks[name].first)
    })
    const plots=same?['currency_series','currency_scalar','currency_lower']:['daily_usd','daily_sma_usd','week_usd','hour_last_usd']
    return allLogs && JSON.stringify(Object.keys(c.plots??{}))===JSON.stringify(plots) && plots.every(name=>{
      const check=c.plots[name], low=name==='hour_last_usd'
      return check.compared===(same?28:35) && check.differences===0 && check.missing===(low?12:0) && !check.first &&
        check.firstValid===(same?1791766800000:1792368000000) &&
        check.lastValid===(same?1795136400000:low?1795132800000:1795305600000)
    }) && c.reads?.some(r=>r.join('/')==='events/currency_rate/TWD')
  })
}

function nativeCalendarMergeEvidence(replay){
  const fixture=readPinnedReportFixture(replay,'testdata/pine-tv-calendar-merge-20261124.json',
    '467b4acf7cf58a3da3ef51d854a56bc3991a5314b7cb3ce6e6e775cb3c1555e3')
  if(!fixture || replay.source!==fixture.source || replay.comparisons!==60720 || replay.differences!==0 ||
     replay.missing!==21090 || replay.sourceInputs_sha256!=='28b13f4d386bc0d92ef5ca509a7b165384d733afdb80c3004e6fed054f607274' ||
     JSON.stringify(replay.sourceBars)!=='[["TWSE_DLY:2330","1D",46],["TWSE_DLY:2330","1W",11],["TWSE_DLY:2330","1M",4],["FX_IDC:TWDUSD","1D",51]]')return false
  const recorded=(actual,ref)=>{
    const {sourceLines,capturedAt,...proof}=ref
    return sha256(sourceLines.join('\n'))===proof.source_sha256 && recordedPineCSVMatches(actual,proof)
  }
  const {input,monthlyWarmup,currency,captures}=replay
  if(!recorded(input,fixture.captures[4]) || !recorded(currency,fixture.captures[5]) ||
     currency.status!=='model' || currency.matched!==true ||
     JSON.stringify(Object.entries(currency.values??{}))!==JSON.stringify(fixture.constants.map(code=>[code,code])) ||
     sha256(JSON.stringify(monthlyWarmup??null))!=='d4a0bcb8813e384b31c2f5284b9d8a4fd94eac7035b5efd69f85fe0f4f215945' ||
     !Object.values(monthlyWarmup).every(proof=>recordedPineCSVMatches(proof,proof)))return false
  return captures?.length===4 && captures.every((c,i)=>recorded(c,fixture.captures[i])&&c.status==='model'&&
      c.metaMatched===true&&c.logs?.chronological===true) &&
    sha256(JSON.stringify(captures.map(c=>[c.chartBars,c.warmupBars,c.chart_sha256,c.metadata])))===
      '676e889fa03e7906cc3df2d06033fc4adb6cc32b70cc2458ac1c608b007b8854' &&
    sha256(JSON.stringify(captures.map(c=>c.logs)))==='0002b8906fd473fb201d513375fcb4714f50850f17ee7a3062275d4b630aaf7f'
}

function nativeLegacyCalendarEvidence(replay){
  const fixture=readPinnedReportFixture(replay,'testdata/pine-tv-legacy-calendar-20261124.json',
    '96079a9c98d3bc22a9bf1e39499eb679e33eca483c6328eb146d43dee1ab9543')
  if(!fixture || replay.source!==fixture.source || replay.comparisons!==49444 || replay.differences!==0 || replay.missing!==20659 ||
     replay.sourceInputs_sha256!=='28b13f4d386bc0d92ef5ca509a7b165384d733afdb80c3004e6fed054f607274' ||
     replay.captures?.length!==10 || replay.diagnostics?.length!==6)return false
  const capturesMatch=fixture.captures.every((ref,i)=>{
    const program=fixture.programs[ref.explicitVersion?ref.version:'implicit']
    const {symbol,exportedAt,exportName,...record}=ref
    const caseResult=replay.captures[i]
    return ref.source_sha256===program.source_sha256 && sha256(program.sourceLines.join('\n'))===ref.source_sha256 &&
      caseResult?.status==='model' && recordedPineCSVMatches(caseResult,record)
  })
  const diagnosticsMatch=fixture.diagnostics.every((ref,i)=>{
    const {sourceLines,...metadata}=ref,actual=replay.diagnostics[i]
    const messageMatches=actual?.message==='第 '+ref.line+' 行，第 '+ref.column+' 欄：Pine Script v'+
      ref.version+' Error at @L'+ref.line+':C'+(ref.column-1)+': '+ref.compilerMessage
    return sha256(sourceLines.join('\n'))===ref.source_sha256 &&
      Object.entries(metadata).every(([name,value])=>actual?.[name]===value) &&
      actual.status==='diagnostic' && actual.prepared===false && actual.reads?.length===0 && actual.matched===true &&
      messageMatches
  })
  return capturesMatch && diagnosticsMatch &&
    sha256(JSON.stringify(replay.captures.map(c=>c.checks)))==='915f1115ea91e5071b36d517227d874e73d25c51b76bcc5a3fa6eebacef1c7b3' &&
    sha256(JSON.stringify(replay.captures.map(c=>[c.chartBars,c.warmup,c.checkedBars,c.chart_sha256])))===
      'cda740eab34da775bea9b21398618cab8258632bc17e58b6ddc7df811cea86f2'
}

function nativeLegacyRequestEvidence(replay,name,hash,comparisons,diagnostics){
  const fixture=readPinnedReportFixture(replay,name,hash)
  if(!fixture || replay.source!==fixture.source || replay.symbol!==fixture.symbol || replay.timeframe!==fixture.timeframe ||
     replay.comparisons!==comparisons || replay.differences!==0 || replay.diagnostics!==diagnostics ||
     replay.captures?.length!==fixture.captures.length || replay.compilations?.length!==fixture.compilations.length)return false
  const fileMatches=ref=>{
    const file=new URL('../testdata/'+ref.file,parityDirectory)
    return existsSync(file)&&sha256(readFileSync(file))===ref.sha256
  }
  const metadataMatches=(entry,{sourceLines,...ref})=>sha256(sourceLines.join('\n'))===ref.source_sha256&&
    Object.entries(ref).every(([field,value])=>entry?.[field]===value||value&&typeof value==='object'&&
      JSON.stringify(entry?.[field])===JSON.stringify(value))
  if(!fileMatches(fixture.warmup)||!Object.entries(fixture.warmup).every(([field,value])=>replay.warmup?.[field]===value))return false
  const requested=fixture.requestedData
  if(requested&&(!fileMatches(requested)||!metadataMatches(replay.requestedData,requested)||
    replay.requestedData.deliveredBars!==requested.confirmedRows||replay.requestedData.lastClose!==requested.lastBar))return false
  const captures=fixture.captures.every((ref,index)=>{
    const c=replay.captures[index]
    const rows=ref.confirmedRows??ref.rows
    const plotMatches=(check,sample)=>check?.compared===rows&&check.differences===0&&
      Object.entries(sample).every(([field,value])=>check[field]===value)
    const plots=ref.plots?Object.keys(c?.checks??{}).length===ref.plots.length&&
      ref.plots.every(plot=>plotMatches(c.checks[plot],ref.plotSamples[plot])):
      plotMatches(c?.check,{missing:0,firstValid:ref.firstBar,lastValid:ref.lastBar})
    const hostMatches=ref.expectedHostDifferences?JSON.stringify(c?.hostDifferences)===JSON.stringify(ref.expectedHostDifferences):
      c?.hostDifferences?.length===2&&c.hostDifferences.every(d=>d.time===ref.lastBar&&['close','volume'].includes(d.field))
    return metadataMatches(c,ref)&&fileMatches(ref)&&c.status==='model'&&c.expected==='model'&&c.prepared===true&&c.rendered===true &&
      JSON.stringify(c.reads)===JSON.stringify(ref.expectedReads??[])&&c.openAtExport===true&&c.inputBars===rows+fixture.warmup.bars &&
      c.warmupFirst===ref.firstBar-fixture.warmup.bars*86400000&&hostMatches&&plots
  })
  const compilations=fixture.compilations.every(({status:expected,...ref},index)=>{
    const c=replay.compilations[index], accepted=expected==='model'
    return metadataMatches(c,ref)&&c.expected===expected&&c.status===expected&&c.prepared===accepted&&c.rendered===accepted &&
      c.reads?.length===0&&c.matched===true&&c.message===(accepted?null:`第 ${ref.line} 行，第 ${ref.column} 欄：${ref.text}`)
  })
  if(!captures||!compilations)return false
  if(!fixture.runtimeErrors)return true
  return replay.runtimeErrors?.length===fixture.runtimeErrors.length&&fixture.runtimeErrors.every(({status:expected,...ref},index)=>{
    const c=replay.runtimeErrors[index]
    return metadataMatches(c,ref)&&c.expected===expected&&c.status==='diagnostic'&&c.prepared===true&&c.rendered===false&&
      c.matched===true&&c.message?.endsWith(ref.text)&&JSON.stringify(c.reads)===JSON.stringify([['bars',ref.invalidSymbol,fixture.timeframe]])
  })
}

function nativeLiveBrokerEvidence(replay){
  const name='testdata/pine-tv-btcusdt-live-broker-20261123.json'
  const hash='814117eae434e0aa0cc2ca65a81654259aababa0623faaf9dc6fd194013508f3'
  if(replay?.fixture!==name || replay.fixture_sha256!==hash || replay.comparisons!==5849 ||
     replay.differences!==0 || replay.captures?.length!==2)return false
  const file=new URL('../'+name,parityDirectory)
  if(!existsSync(file))return false
  const raw=readFileSync(file,'utf8').replaceAll('\r\n','\n')
  if(sha256(raw)!==hash)return false
  const fixture=JSON.parse(raw)
  const sourceMatches=(source,digest)=>sha256(source.join('\n'))===digest
  if(replay.source!==fixture.source || !Object.entries(fixture.chart).every(([key,value])=>replay.chart?.[key]===value) ||
     !recordedPineCSVMatches(replay.boundary,fixture.boundary) ||
     !sourceMatches(replay.boundary.sourceLines??[],fixture.boundary.source_sha256))return false
  const plans=[
    {ticks:5,rows:5,closed:5,history:5,openings:6,models:14,liveBatches:8,liveValues:151,historyBatches:8,historyValues:151},
    {ticks:143,rows:144,closed:2,history:3,openings:0,models:144,liveBatches:29,liveValues:3765,historyBatches:6,historyValues:99},
  ]
  const columns=fixture.resultColumns.slice(0,10)
  const matches=(check,compared)=>check?.compared===compared && check.differences===0
  const logsMatch=(check,batches,count)=>matches(check,count) && check.orderExact===true &&
    check.batches===batches && check.emittedBatches===batches
  const plotsMatch=(plots,rows)=>Object.keys(plots??{}).length===columns.length &&
    columns.every(name=>matches(plots[name],rows))
  const ledgerMatches=(ledger,record)=>matches(ledger,1+7*record.closed) &&
    ledger.trades===record.closed && ledger.net===record.net
  return fixture.captures.every((expected,i)=>{
    const c=replay.captures[i], p=plans[i]
    return c?.version===expected.version && c.begin===expected.begin && c.end===expected.end &&
      c.source_sha256===expected.source_sha256 && sourceMatches(expected.sourceLines,c.source_sha256) &&
      c.liveStatus==='model' && c.historyStatus==='model' && c.models===p.models && c.expectedModels===p.models &&
      c.ticks===p.ticks && c.liveRows===p.rows && c.closedBars===p.closed && c.historyRows===p.history &&
      c.openingInputs===p.openings && matches(c.uncapturedOpens,p.openings*columns.length) &&
      plotsMatch(c.livePlots,p.rows) && plotsMatch(c.historyPlots,p.history) &&
      logsMatch(c.liveLogs,p.liveBatches,p.liveValues) && logsMatch(c.historyLogs,p.historyBatches,p.historyValues) &&
      ledgerMatches(c.liveLedger,expected.live) && ledgerMatches(c.historyLedger,expected.reload) &&
      recordedPineCSVMatches(c.live,expected.live) && recordedPineCSVMatches(c.reload,expected.reload)
  })
}

function nativeSecondaryBrokerEvidence(replay){
  const fixture=readPinnedReportFixture(replay,'testdata/pine-tv-btcusdt-secondary-broker-v6-20261124.json',
    'be9d0b8bc3bf05b17b207170a37f5169169d3a1d36dddb2385ef693d57f8e7f6')
  if(!fixture || replay.version!==6 || replay.source!==fixture.source ||
     replay.comparisons!==14242 || replay.differences!==0)return false
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
  if(!same(replay.chart,fixture.chart) || replay.source_sha256!==fixture.program.source_sha256 ||
     sha256(fixture.program.sourceLines.join('\n'))!==replay.source_sha256 ||
     !recordedPineCSVMatches(replay.inputs,fixture.inputs) ||
     !['live','reload'].every(mode=>recordedPineCSVMatches(replay.captures?.[mode],fixture[mode])))return false
  const {live,reload}=replay
  if(live?.status!=='model' || live.rows!==344 || live.logged!==344 || live.batches!==344 ||
     live.models!==346 || live.primed!==1 || live.verifiedInputFields!==7224 || live.secondaryUpdates!==159 ||
     reload?.status!=='model' || reload.rows!==2 || reload.logged!==2 || reload.verifiedInputFields!==42)return false
  const keys=['flags','chart','requested','orderState','amounts','plot']
  const check=(entry,count)=>entry?.compared===count&&entry.differences===0
  const matches=(run,counts)=>keys.every((key,i)=>check(run.checks?.[key],counts[i]))
  if(!matches(live,[2064,2408,4816,2408,2064,344]) || !matches(reload,[12,14,28,14,12,0]) ||
     !check(live.ledger,57) || live.ledger.trades!==8 || live.ledger.net!==-5.22777046 ||
     !check(reload.ledger,1) || reload.ledger.trades!==0 || reload.ledger.net!==0 ||
     !check(live.nativePriceAmounts,2064) || !check(live.marketSnapshotAmounts,2064) ||
     !check(live.marketSnapshotLedger,57) || live.marketSnapshotLedger.trades!==8)return false
  return sha256(JSON.stringify(live.orders??null))==='a5f58a083d362fb185a743dc6304d3b07970688b594b1349a64b6ac25a8a06e8' &&
    sha256(JSON.stringify(live.tradePriceDifferences??null))==='a4d8ea8fddd01ee021d90765d60023994ea04023fcd706f142794ce855cc85bc'
}

function nativeFillCallbackEvidence(replay){
  const fixture=readPinnedReportFixture(replay,'testdata/pine-tv-btcusdt-fill-callback-v6-20261124.json',
    '6e1654b4ad9435debdb575f666c5caa6b41d5d6a7533f17e6e28a1cdf1e5818c')
  if(!fixture || replay.version!==6 || replay.source!==fixture.source || replay.status!=='model' ||
     replay.comparisons!==8589 || replay.differences!==0 || replay.verifiedInputFields!==4074 ||
     replay.windowStart!==fixture.windowStart || replay.windowEnd!==fixture.windowEnd ||
     JSON.stringify(replay.chart)!==JSON.stringify(fixture.chart) ||
     !['program','live','inputs'].every(kind=>recordedPineCSVMatches(replay[kind],fixture[kind])))return false
  const {logs,plot,ledger}=replay
  const check=(entry,count)=>entry?.compared===count&&entry.differences===0
  return replay.frames===194 && replay.expectedFrames===194 && replay.orderFills===16 &&
    check(logs,8340) && logs.observed===194 && logs.expected===194 &&
    check(plot,192) && check(ledger,57) && ledger.trades===8 && ledger.net===-5.7647146 &&
    Array.isArray(replay.extremePriceDifferences) && replay.extremePriceDifferences.length===0 &&
    sha256(JSON.stringify(replay.closePriceDifferences??null))==='9acd6b3e1513f6fa2bba4ccc6a9cf08e01d6e26df989856eab01cc146548ec61'
}

function nativeConditionalOrdersEvidence(replay){
  const fixture=readPinnedReportFixture(replay,'testdata/pine-tv-btcusdt-conditional-orders-20261124.json',
    '41add33dd379757adf106c22246431b4e3f761adda8546b667f21218abfb97b3')
  if(!fixture || replay.source!==fixture.source || replay.cases!==16 ||
     replay.comparisons!==12764 || replay.differences!==0 || replay.captures?.length!==2 ||
     JSON.stringify(replay.chart)!==JSON.stringify(fixture.chart) || JSON.stringify(replay.window)!==JSON.stringify(fixture.window) ||
     !recordedPineCSVMatches(replay.inputs,fixture.inputs))return false
  const {magnifierRestriction,localMagnifier}=replay
  if(JSON.stringify(magnifierRestriction)!==JSON.stringify(fixture.magnifierRestriction) ||
     !recordedPineCSVMatches(magnifierRestriction.program,fixture.magnifierRestriction.program) ||
     localMagnifier?.status!=='diagnostic' || !localMagnifier.message?.includes('尚未實作 use_bar_magnifier=true'))return false
  const count={chart:721,lower:3708,orders:1648,plots:206,ledger:99}
  return fixture.captures.every((expected,i)=>{
    const c=replay.captures[i]
    return c?.version===expected.version && c.status==='model' && c.logged===103 && c.verifiedInputs===4326 &&
      recordedPineCSVMatches(c.program,expected.program) && recordedPineCSVMatches(c.capture,expected.capture) &&
      Object.entries(count).every(([key,compared])=>c.checks?.[key]?.compared===compared && c.checks[key].differences===0) &&
      c.checks.ledger.trades===14 && c.checks.ledger.net===-13.06201982 &&
      Array.isArray(c.orderDifferences) && c.orderDifferences.length===0 &&
      sha256(JSON.stringify(c.nativeCases??null))==='fcc82c41b2f019d73d93edd139db86d1d2274b391ea34aa9d7d97f667a94d835'
  })
}

function nativeFillRecalcEvidence(replay){
  const name='testdata/pine-tv-btcusdt-fill-recalc-20261123.json'
  const hash='0d2e85d88cf6157572c5cbc8973d69431037f23983c283ac421390677dc362b6'
  if(replay?.fixture!==name || replay.fixture_sha256!==hash || replay.differences!==0 ||
     replay.captures?.length!==3)return false
  const file=new URL('../'+name,parityDirectory)
  if(!existsSync(file))return false
  const raw=readFileSync(file,'utf8').replaceAll('\r\n','\n')
  if(sha256(raw)!==hash)return false
  const fixture=JSON.parse(raw)
  if(replay.source!==fixture.source || replay.comparisons!==fixture.comparisons ||
     !Object.entries(fixture.chart).every(([key,value])=>replay.chart?.[key]===value) ||
     !recordedPineCSVMatches(replay.tape,fixture.tape) ||
     sha256((replay.tape.sourceLines??[]).join('\n'))!==fixture.tape.source_sha256)return false
  const columns=fixture.resultColumns.slice(0,12)
  const matches=(check,compared)=>check?.compared===compared && check.differences===0
  const logsMatch=(check,rows)=>matches(check,rows*(7+fixture.resultColumns.length)) &&
    check.rows===rows && check.emitted===rows && check.sequenceExact===true
  const plotsMatch=(plots,rows)=>Object.keys(plots??{}).length===columns.length &&
    columns.every(name=>matches(plots[name],rows))
  const ledgerMatches=(ledger,ref)=>matches(ledger,1+7*ref.trades) &&
    ledger.trades===ref.trades && ledger.net===ref.net
  return fixture.captures.every((sample,i)=>{
    const c=replay.captures[i], p=sample.observations
    return c?.version===sample.version && c.begin===sample.begin && c.end===sample.end &&
      c.processOnClose===sample.processOnClose && c.historyBoundary===sample.historyBoundary &&
      c.source_sha256===sample.source_sha256 && sha256(sample.sourceLines.join('\n'))===c.source_sha256 &&
      c.liveStatus==='model' && c.historyStatus==='model' && c.ticks===p.ticks &&
      c.models===p.models && c.expectedModels===p.models && c.openings===p.openings &&
      c.closedTapeMatches===p.closedTapeMatches &&
      sha256(JSON.stringify(c.actions??[]))===p.actions_sha256 &&
      logsMatch(c.liveLogs,p.liveRows) && logsMatch(c.historyLogs,p.historyRows) &&
      plotsMatch(c.livePlots,p.livePlotRows) && plotsMatch(c.historyPlots,p.historyRows) &&
      ledgerMatches(c.liveLedger,sample.live) && ledgerMatches(c.historyLedger,sample.reload) &&
      recordedPineCSVMatches(c.live,sample.live) && recordedPineCSVMatches(c.reload,sample.reload)
  })
}

function nativeHistoricalFillsEvidence(replay){
  const name='testdata/pine-tv-btcusdt-historical-fills-20261123.json'
  const hash='71e92df328f904a6c30cecaab467501adfb0f800cba13105e4c0b5619992fc6f'
  if(replay?.fixture!==name || replay.fixture_sha256!==hash || replay.comparisons!==14512 || replay.differences!==0 ||
     replay.captures?.length!==4 || replay.windows?.length!==3 || replay.diagnostics?.length!==1)return false
  const file=new URL('../'+name,parityDirectory)
  if(!existsSync(file))return false
  const raw=readFileSync(file,'utf8').replaceAll('\r\n','\n')
  if(sha256(raw)!==hash)return false
  const fixture=JSON.parse(raw)
  const sourceMatches=(sample,digest)=>sample.source_sha256===digest && Array.isArray(sample.sourceLines) &&
    sha256(sample.sourceLines.join('\n'))===digest
  const matches=(check,compared)=>check?.compared===compared && check.differences===0
  const columnsMatch=(checks,columns,rows)=>Object.keys(checks??{}).length===columns.length &&
    columns.every(name=>matches(checks[name],rows))
  const sampleMatches=(actual,sample)=>actual?.version===sample.version && actual.status==='model' &&
    sourceMatches(sample,actual.source_sha256) && recordedPineCSVMatches(actual,{file:sample.file,sha256:sample.sha256})
  const local=replay.localRestriction
  if(replay.source!==fixture.source || !Object.entries(fixture.chart).every(([key,value])=>replay.chart?.[key]===value) ||
     !recordedPineCSVMatches(replay.boundary,fixture.boundary) || !sourceMatches(replay.boundary,fixture.boundary.source_sha256) ||
     !Object.entries(fixture.nativeRestriction).every(([key,value])=>replay.nativeRestriction?.[key]===value) ||
     local?.status!=='diagnostic' || local.prepared!==true || local.rendered!==false ||
     !local.message?.includes('尚未實作 calc_on_every_history_tick=true'))return false
  const strategyStarts=[1795432860000,1795432920000,1795432860000,1795432920000]
  const recalc=[[1795436100000,4],[1795436160000,3],[1795436280000,2]]
  if(!fixture.captures.every((sample,i)=>{
    const c=replay.captures[i], onClose=sample.onClose
    const rows=onClose?79:85, trades=onClose?1:4
    const first=strategyStarts[i]
    return sampleMatches(c,sample) && c.onClose===onClose && c.bars===79 && c.logged===rows && c.observed===rows &&
      c.exactSequence===true && c.first===first && c.last===first+78*60000 &&
      JSON.stringify(c.recalcBars)===JSON.stringify(onClose?[]:recalc) &&
      columnsMatch(c.checks,fixture.historicalColumns,rows) && columnsMatch(c.plots,fixture.historicalPlots,79) &&
      matches(c.ledger,1+7*trades) && c.ledger.trades===trades && c.ledger.net===(onClose?-8.1617415:-16.5434765)
  }))return false
  if(!fixture.windows.every((sample,i)=>{
    const c=replay.windows[i], limited=sample.limited, rows=[10,20,7][i], previous=limited?2:1
    const first=limited?1795437660000:1795437780000
    const columns=fixture.windowColumns.filter(name=>limited||name!=='index')
    return sampleMatches(c,sample) && c.limited===limited && c.logged===rows && c.observed===rows &&
      c.first===first && c.seedTime===first+previous*60000 && c.seedState===21 &&
      c.models===rows-previous && c.expectedModels===rows-previous &&
      columnsMatch(c.checks,columns,rows) && columnsMatch(c.plots,limited?['index','prior']:['prior'],rows)
  }))return false
  return fixture.diagnostics.every((sample,i)=>{
    const d=replay.diagnostics[i]
    return d?.version===sample.version && sourceMatches(sample,d.source_sha256) && d.referenceStage===sample.stage &&
      d.reference===sample.message && d.status==='diagnostic' && d.message?.endsWith(sample.message) && d.matched===true
  })
}

function nativePaletteMergeEvidence(replay) {
  if(replay?.fixture!==nativePaletteFile || replay.fixture_sha256!==nativePaletteHash ||
     replay.source!=='TradingView Pine Logs and editor diagnostics, recorded from the browser Pine Editor' ||
     replay.capturedDate!=='2026-11-23' || replay.firstSession!=='2026-11-16' || replay.lastSession!=='2026-11-20' ||
     replay.chart?.symbol!=='TWSE_DLY:2330' || replay.chart?.timeframe!=='1D' ||
     replay.chart?.timezone!=='Asia/Taipei' || replay.chart?.dividendsAdjusted!==false ||
     replay.inputBars?.daily!==5 || replay.inputBars?.weekly!==2 || replay.inputBars?.hourly!==25 ||
     replay.intrabarCloseDifferences!==4 || replay.comparisons!==1355 || replay.differences!==0 ||
     replay.captures?.length!==2 || replay.rejectedV1?.length!==2)return false
  const file=new URL('../'+nativePaletteFile,parityDirectory)
  if(!existsSync(file))return false
  const text=readFileSync(file,'utf8').replaceAll('\r\n','\n')
  if(sha256(text)!==nativePaletteHash)return false
  const fixture=JSON.parse(text)
  const fields=['time','closeTime','open','high','low','close','volume']
  const counts=Object.fromEntries([
    ...['symbol','timeframe','intrabarCount','paletteSize',
      'week_gaps_on_lookahead_off','week_gaps_on_lookahead_on',
      'hour_gaps_off_lookahead_off','hour_gaps_off_lookahead_on','hour_gaps_on_lookahead_off','hour_gaps_on_lookahead_on',
      ...['chart','week_gaps_off_lookahead_off','week_gaps_off_lookahead_on'].flatMap(label=>fields.map(field=>label+'_'+field))
    ].map(field=>[field,5]),
    ...fields.map(field=>['intrabar_'+field,25]),
  ])
  const matches=(checks,limits)=>Object.keys(checks??{}).length===Object.keys(limits).length &&
    Object.entries(limits).every(([field,compared])=>checks[field]?.compared===compared && checks[field].differences===0)
  const readFrom=(reads,frames)=>Array.isArray(reads) && frames.every(frame=>reads.some(row=>row[2]===frame)) &&
    reads.every(row=>row[0]==='bars'&&row[1]===replay.chart.symbol&&frames.includes(row[2]))
  if(!fixture.captures.every((expected,i)=>{
    const c=replay.captures[i]
    return c?.version===expected.version && c.source_sha256===expected.source_sha256 &&
      c.reference_sha256===expected.reference_sha256 && c.status==='model' && c.loggedRows===10 &&
      c.shapeExact===true && readFrom(c.reads,['1W','60']) && matches(c.checks,counts) &&
      Object.keys(c.palette??{}).length===fixture.colors.length &&
      fixture.colors.every(name=>matches(c.palette[name],{r:5,g:5,b:5,t:5}))
  }))return false
  const guard=replay.guard
  if(guard?.fixture!=='testdata/pine-tv-request-arguments-20261123.json' ||
     guard.fixture_sha256!=='3b41d3f4298d98bca429ca3229b5fa2423e1f5154990e90aac68c73226c6f2ed' ||
     guard.source_sha256!=='5cf5636592944c322b8018bf7a5ec2bf486a8dd207808264f3c2d72f239ba938' ||
     guard.reference_sha256!=='2de15b3f25ed3f377e5b1a1a683e173f18eb477644b45bff46e958e39f2861d9' ||
     guard.status!=='model'||guard.weeklyBars!==2||guard.loggedRows!==5||guard.shapeExact!==true ||
     !readFrom(guard.reads,['1W']) || !matches(guard.checks,{time:5,guardedClose:5,weeklyClose:5}))return false
  return fixture.rejectedV1.every((expected,i)=>{
    const replayed=replay.rejectedV1[i], local=replayed?.local
    return replayed?.explicitVersion===expected.explicitVersion &&
      replayed.source_sha256===sha256(expected.sourceLines.join('\n')) &&
      replayed.referenceDiagnostic===expected.diagnostic && replayed.line===expected.line&&replayed.column===expected.column &&
      local?.status==='diagnostic' && local.prepared===false && local.rendered===false &&
      /^for requires Pine Script v2 or later\b/.test(local.message??'')
  })
}

function nativeCashFlowEvidence(replay) {
  const fixtureName='testdata/pine-tv-tsmc-cashflow-20261123.json'
  const chartName='testdata/pine-tv-tsmc-cashflow-20261123.csv'
  const fixtureHash='19ec8fb5501fdb0aa6a3b56d74387d80e51afa10234977f4f04ed44615b7f110'
  const chartHash='165ac28bbfdf81d3001afe88a992208b2aebc93a707ce847b86ce39e82b4b8d4'
  if(replay?.fixture!==fixtureName || replay.chartFile!==chartName ||
     replay.fixture_sha256!==fixtureHash || replay.chart_sha256!==chartHash ||
     replay.bars!==1261 || replay.comparisons!==59928 || replay.missing!==37548 || replay.skipped!==600 ||
     replay.differences!==0 || replay.timeDifferences!==0 || replay.logDifferences!==0 ||
     !Array.isArray(replay.captures) || replay.captures.length!==2)return false
  const fixtureFile=new URL('../'+fixtureName,parityDirectory),chartFile=new URL('../'+chartName,parityDirectory)
  if(!existsSync(fixtureFile)||!existsSync(chartFile))return false
  const fixtureText=readFileSync(fixtureFile,'utf8').replaceAll('\r\n','\n')
  if(sha256(fixtureText)!==fixtureHash||sha256(readFileSync(chartFile))!==chartHash)return false
  const fixture=JSON.parse(fixtureText)
  if(replay.source!==fixture.source || replay.firstSession!==fixture.firstSession || replay.lastSession!==fixture.lastSession ||
     !Object.entries(fixture.chart).every(([key,value])=>replay.chart?.[key]===value))return false
  const periods={FQ:[21,1632963600000,12],FH:[0,null,0],FY:[5,1640826000000,76],TTM:[21,1632963600000,12]}
  const complete=(c,missing,skipped)=>c?.compared===replay.bars-skipped && c.missing===missing &&
    c.skipped===skipped && c.differences===0 && c.timeDifferences===0
  return fixture.captures.every((expected,i)=>{
    const c=replay.captures[i]
    return c?.version===expected.version && c.source_sha256===expected.source_sha256 &&
      c.chart_sha256===expected.chart_sha256 && c.logs_sha256===expected.logs_sha256 &&
      c.status==='model' && c.loggedRows===31 && c.logDifferences===0 &&
      Array.isArray(c.reads) && c.reads.length===12 && c.reads.every(read=>
        read.length===3 && read[0]==='events' && read[1]==='financial' && read[2]===fixture.chart.symbol) &&
      Object.keys(c.checks??{}).length===fixture.fields.length && fixture.fields.every(({name,financialId,period})=>{
        const field=c.checks[name], [updates,first,skip]=periods[period]
        return field?.financialId===financialId && field.period===period && field.updates===updates && field.firstUpdate===first &&
          complete(field.on,replay.bars-updates,0) && complete(field.off,updates?0:replay.bars,skip)
      })
  })
}

function nativeFiscalStatementEvidence(replay) {
  const fixtureName='testdata/pine-tv-tsmc-fiscal-statements-20261124.json'
  const fixtureHash='af91eedde026bd6a79a2dd5347b578b57e13a05566852125180cb7b86637ca74'
  const issuerFile='internal/httpapi/pine_tsmc_filings.json'
  const filingsHash='0600029dedb8f7a1bb0e0970c9d9d1811d17f9bfd67a128444f99b33af27b820'
  const issuer=replay?.issuer
  if(replay?.fixture!==fixtureName || replay.fixture_sha256!==fixtureHash || replay.observedInputCapture!=='hour-v6' ||
     replay.bars!==9978 || replay.comparisons!==301586 || replay.missing!==165288 || replay.skipped!==3550 ||
     replay.differences!==0 || replay.barDifferences!==0 || replay.plotDifferences!==0 ||
     replay.captures?.length!==9 || issuer?.file!==issuerFile || issuer.filings_sha256!==filingsHash || issuer.unit!=='TWD' ||
     issuer.matched!==20 || issuer.differences!==50 || issuer.missingInTradingView!==6 || issuer.rows?.length!==76)return false
  const file=new URL('../'+fixtureName,parityDirectory), filingsFile=new URL('../'+issuerFile,parityDirectory)
  if(!existsSync(file)||!existsSync(filingsFile))return false
  const text=readFileSync(file,'utf8').replaceAll('\r\n','\n')
  if(sha256(text)!==fixtureHash)return false
  const fixture=JSON.parse(text)
  const filings=JSON.parse(readFileSync(filingsFile,'utf8')).filter(report=>report.symbol==='2330'&&report.balance_thousands_twd&&
    report.period>='2025-03-31'&&report.period<='2026-09-30')
  if(replay.source!==fixture.source || sha256(JSON.stringify(filings))!==filingsHash)return false
  const fields=new Set(fixture.pairs.map(([,field,period])=>field+'/'+period))
  const quarterTimes=[
    '2023-12-29T05:00Z','2024-03-29T04:00Z','2024-06-28T04:00Z','2024-09-30T04:00Z','2024-12-31T05:00Z',
    '2025-03-31T04:00Z','2025-06-30T04:00Z','2025-09-30T04:00Z','2025-12-31T05:00Z',
    '2026-03-31T04:00Z','2026-06-30T04:00Z','2026-09-30T04:00Z',
  ]
  if(replay.updates?.length!==fixture.pairs.length || !fixture.pairs.every(([,field,period],i)=>{
    const u=replay.updates[i]
    const expected=period==='FH'?[]:period==='FY'?quarterTimes.filter(date=>date.slice(5,7)==='12'):quarterTimes
    return u?.field===field && u.period===period && u.timestamps?.join(',')===expected.map(Date.parse).join(',')
  }))return false
  const knownSources=new Set(filings.flatMap(f=>[f.statement,f.board_statement].filter(Boolean)))
  const issuerStatus=new Map()
  for(const row of issuer.rows){
    const field=row.field+'/'+row.period, id=field+'/'+row.fiscalEnd
    if(issuerStatus.has(id) || !fields.has(field) || !Number.isSafeInteger(row.filedAmount) ||
       !filings.some(f=>f.period===row.fiscalEnd) || !row.sources?.length || !row.sources.every(url=>knownSources.has(url)))return false
    const isMissing=row.tradingViewAmount===null && row.tradingViewTime===null && row.period==='FH'
    if(!isMissing && (!Number.isFinite(row.tradingViewAmount) || !Number.isSafeInteger(row.tradingViewTime) ||
       new Date(row.tradingViewTime).toISOString().slice(0,10)!==row.fiscalEnd))return false
    const same=Number.isSafeInteger(row.tradingViewAmount) ? row.filedAmount===row.tradingViewAmount :
      Math.abs(row.filedAmount-row.tradingViewAmount)<=1e-8+64*Number.EPSILON*Math.abs(row.tradingViewAmount)
    const status=isMissing?'missing-in-tradingview':same?'same':'different-amount'
    if(status!==row.status || (row.field==='PPE_TOTAL_NET'&&row.period!=='FH'&&status!=='same'))return false
    issuerStatus.set(id,status)
  }
  const counts=Object.groupBy(issuerStatus.values(),status=>status)
  if(counts.same?.length!==issuer.matched || counts['different-amount']?.length!==issuer.differences ||
     counts['missing-in-tradingview']?.length!==issuer.missingInTradingView)return false
  return fixture.captures.every((expected,i)=>{
    const c=replay.captures[i], csv=new URL('../testdata/'+expected.file,parityDirectory)
    const loggedRows=expected.format==='chart'?0:expected.rows-1
    const bars=loggedRows||expected.rows
    if(!existsSync(csv) || sha256(readFileSync(csv))!==expected.sha256 || c?.id!==expected.id || c.version!==expected.version ||
       c.symbol!==expected.symbol || c.timeframe!==expected.timeframe || c.file!==expected.file || c.export_sha256!==expected.sha256 ||
       c.source_sha256!==expected.source_sha256 || c.status!=='model' || c.rows!==bars || c.logRows!==loggedRows ||
       c.logMetaMatches!==true || c.differences!==0 || c.barDifferences!==0 || c.plotDifferences!==0 ||
       !Number.isSafeInteger(c.firstBar) || !Number.isSafeInteger(c.lastBar) || c.firstBar>=c.lastBar ||
       c.reads?.length!==expected.columns.length/2 || !c.reads.every(read=>read.join('|')==='events|financial|'+fixture.stock) ||
       Object.keys(c.checks??{}).length!==expected.columns.length)return false
    const seed=c.id==='crosshour-v6'
    const complete=expected.columns.every(({column,field,period,gap})=>{
      const v=c.checks[column]
      return v?.field===field && v.period===period && v.gap===gap && v.differences===0 &&
        v.compared+v.skipped===bars && v.compared>=v.missing && v.compared>0 &&
        (!seed || (c.firstHistoryBar===1735689600000 && c.firstBar===c.firstHistoryBar && v.firstValid===c.firstBar))
    })
    const sum=key=>Object.values(c.checks).reduce((total,check)=>total+check[key],0)
    return complete && c.comparisons===sum('compared') && c.missing===sum('missing') && c.skipped===sum('skipped')
  }) && ['comparisons','missing','skipped'].every(key=>replay[key]===replay.captures.reduce((n,c)=>n+c[key],0))
}

function nativeSyntheticChartEvidence(replay) {
  const fixtureName='testdata/pine-tv-synthetic-charts-20261124.json'
  const fixtureHash='f89f32a15629f440a8081b79bce8b151ed1502b6d52f88d343cd12567c1a50c6'
  if(replay?.fixture!==fixtureName || replay.fixture_sha256!==fixtureHash || replay.bars!==17459 ||
     replay.comparisons!==1552360 || replay.missing!==388136 || replay.differences!==341229 || replay.barDifferences!==0 ||
     replay.captures?.length!==11 || replay.diagnostics?.length!==3)return false
  const file=new URL('../'+fixtureName,parityDirectory)
  if(!existsSync(file))return false
  const text=readFileSync(file,'utf8').replaceAll('\r\n','\n')
  if(sha256(text)!==fixtureHash)return false
  const fixture=JSON.parse(text)
  if(replay.source!==fixture.source)return false
  const btcOpen=1795392000000, previousBtc=1795305600000
  const mixed={
    'btc-renko':'25901fabc5dd1c4c634e83f6b2e32ffc6c12116d1ef32b2a9e4c0170dfd4ae6d',
    'btc-percent':'b56981168e59f2ba5976d4f66fcaca5f46497db25da1cd9de0bded501fe9085f',
  }
  function observedDifference(id,column) {
    if(id==='btc-core'&&/^ph[DS][hcv]$/.test(column))return [1,btcOpen,btcOpen]
    if(id==='btc-open'){
      if(/^phD[hcv]$/.test(column))return [2,previousBtc,btcOpen]
      if(/^phS[hcv]$/.test(column))return [1,previousBtc,previousBtc]
      if(/^ha[DS]v$/.test(column))return [1,btcOpen,btcOpen]
    }
    return [0]
  }
  const complete=fixture.captures.every((expected,i)=>{
    const c=replay.captures[i], csv=new URL('../testdata/'+expected.file,parityDirectory)
    if(!existsSync(csv)||sha256(readFileSync(csv))!==expected.sha256 || c?.id!==expected.id ||
       c.version!==expected.version || c.symbol!==expected.symbol || c.timeframe!==expected.timeframe ||
       c.sha256!==expected.sha256 || c.source_sha256!==expected.source_sha256 || c.file!==expected.file ||
       c.bars!==expected.rows)return false
    if(expected.id.startsWith('btc-')){
      if(c.openAtExport?.time!==btcOpen || c.openAtExport.closeTime!==1795478400000 ||
         c.openAtExport.closeTime<=Date.parse(expected.exportedAt))return false
    }else if(c.openAtExport!==null)return false
    const chart=expected.format==='chart'
    if(c.status!=='model'||c.unavailable?.length!==0||c.barDifferences!==0||
       c.inputBars!==(chart?365:c.bars) || (!chart&&(c.metaMatches!==true||c.loggedRows!==c.bars)) ||
       c.comparisons!==expected.columns.length*c.bars||Object.keys(c.checks??{}).length!==expected.columns.length)return false
    const mixedRenko=mixed[c.id]
    if(mixedRenko){
      const summary=expected.columns.map(({column})=>{
        const check=c.checks[column]
        return [column,check?.missing,check?.differences,check?.first?.time??null,check?.lastTime??null]
      })
      if(sha256(JSON.stringify(summary))!==mixedRenko)return false
    }
    return expected.columns.every(({column})=>{
      const check=c.checks[column], [count,first,last]=observedDifference(c.id,column)
      return check?.compared===c.bars && Number.isInteger(check.missing) && check.missing>=0 && check.missing<=c.bars &&
        (mixedRenko || check.differences===count && (count===0||check.first?.time===first&&check.lastTime===last))
    }) && ['compared','missing','differences'].every(field=>c[field==='compared'?'comparisons':field]===
      Object.values(c.checks).reduce((sum,check)=>sum+check[field],0))
  })
  return complete && fixture.diagnostics.every(({sourceLines,...reference},i)=>{
    const c=replay.diagnostics[i]
    if(!Object.entries(reference).every(([key,value])=>c?.[key]===value))return false
    if(reference.id==='v4-sixty-securities')return c.status==='diagnostic'&&c.prepared===false&&c.rendered===false&&
      c.message===`第 ${reference.line} 行，第 ${reference.column} 欄：${reference.text}`
    const message=reference.id==='v4-renko-five-args'?/Too much arguments/:/kagi\(\) requires 3 arguments/
    return c.status==='diagnostic'&&c.prepared===false&&c.rendered===false&&message.test(c.message??'')
  }) && ['bars','comparisons','missing','differences'].every(field=>replay[field]===
    replay.captures.reduce((sum,c)=>sum+(c[field]??0),0))
}

function nativePriceSizeEvidence(replay) {
  const fixture=readPinnedReportFixture(replay,'testdata/pine-tv-price-sizes-20261124.json',
    '3f0cb4803e0cfffa170e970e89dd2aa29e271c55c11836c729e01a5fbea051cd')
  if(!fixture || replay.source!==fixture.source ||
     ['widths','pairs','legacy','diagnostics'].some(key=>replay[key]?.length!==fixture[key].length))return false
  const widthHash={
    btc:'4fb99f95b2a872245e7d7f34538206b524e31add50a32768bc665322432ce774',
    taiwan:'54b1bbf24dd724e1a5695a349c68c76bb78e972dd081f11c2d7051bebbda3a3e',
    cme:'54e8eabd74b7609393443cd010a5c8eb70bd628069f5ed9c77af40a2b5516478',
  }
  function sameCapture(c,{sourceLines,...reference}){
    const raw=new URL('../testdata/'+reference.file,parityDirectory)
    return existsSync(raw) && sha256(readFileSync(raw))===reference.sha256 &&
      sha256(sourceLines.join('\n'))===reference.source_sha256 &&
      Object.entries(reference).every(([key,value])=>JSON.stringify(c?.[key])===JSON.stringify(value))
  }
  if(!fixture.widths.every((sample,i)=>{
    const c=replay.widths[i]
    return sameCapture(c,sample) && c.frames?.length===sample.rows &&
      sha256(JSON.stringify(c.frames))===widthHash[sample.id]
  }))return false
  function counted(result,compared,differences){
    return result?.compared===compared && result.differences===differences &&
      Number.isInteger(result.missing) && result.missing>=0 && result.missing<=compared &&
      (differences===0 || Number.isSafeInteger(result.first?.time) && Number.isSafeInteger(result.lastTime))
  }
  function measured(results,keys,compared,differences){
    return Object.keys(results??{}).length===keys.length &&
      keys.every(key=>counted(results[key],compared,differences[key]??0))
  }
  function paired(capture,sample,historyDiff,formingDiff={},pairDiff={}){
    if(!sameCapture(capture,sample) || capture.loggedRows!==sample.rows ||
       !counted(capture.main,sample.rows*8,0))return false
    const keys=sample.cases.map(([id])=>id)
    const pairKeys=['pd','ps','po','ad','as','pp','pk'].filter(key=>keys.includes(key))
    const forming=Number(sample.formingBar!==null)
    return measured(capture.history,keys,(sample.rows-forming)*8,historyDiff) &&
      measured(capture.forming,keys,forming*8,formingDiff) &&
      measured(capture.comparison,pairKeys,sample.rows*8,pairDiff)
  }
  const mixedHistory={pd:19478,fd:19478,ps:20380,fs:20380,ad:25967,td:23271,pp:24128,fp:24128,pk:19850,fk:19850}
  const mixedForming={po:1,fo:7,ad:6,pp:4,fp:4,pk:3,fk:3}
  if(!fixture.pairs.every((sample,i)=>{
    const c=replay.pairs[i]
    return c?.status==='model' && c.rendered===true && (sample.id==='btc-v6'
      ?paired(c,sample,mixedHistory,mixedForming,{po:7}):paired(c,sample,{ad:2489}))
  }))return false
  if(!paired(replay.closePairs,fixture.closePairs,{ad:23456,as:2428},{ad:6,as:6}))return false
  const pnfDifferences={'Point Figure percent':1,'Point Figure fixed':1}
  if(!fixture.legacy.every((sample,i)=>{
    const c=replay.legacy[i]
    const different=c?.replayInputDifferences
    return sameCapture(c,sample) && c.status==='model' && c.prehistoryBars===3086 && c.inputBars===3386 &&
      different?.map(row=>[row.time,row.field].join('/')).join(',')==='1795132800000/volume,1795392000000/close,1795392000000/volume' &&
      counted(c.nativePairs,600,0) && measured(c.history,sample.plots,299,sample.version<=2?pnfDifferences:{}) &&
      measured(c.forming,sample.plots,1,pnfDifferences)
  }))return false
  return fixture.diagnostics.every(({sourceLines,...reference},i)=>{
    const c=replay.diagnostics[i]
    return sha256(sourceLines.join('\n'))===reference.source_sha256 &&
      Object.entries(reference).every(([key,value])=>c?.[key]===value) && c.status==='diagnostic' &&
      c.rendered===false && c.message?.endsWith(reference.native)
  })
}

function nativeRenkoParameterEvidence(replay) {
  const fixture=readPinnedReportFixture(replay,'testdata/pine-tv-renko-parameters-20261124.json',
    'e0776cc753d9e04af3121c94fcfcd59161026c384002389107776c7ab9ada8f7')
  if(!fixture || replay.source!==fixture.source || replay.captures?.length!==fixture.captures.length ||
     replay.diagnostics?.length!==fixture.diagnostics.length || replay.widths?.length!==fixture.atrLengths.length ||
     JSON.stringify(replay.warmup)!==JSON.stringify(fixture.warmup))return false
  const fileMatches=ref=>{
    const file=new URL('../testdata/'+ref.file,parityDirectory)
    return existsSync(file)&&sha256(readFileSync(file))===ref.sha256
  }
  if(!fileMatches(fixture.warmup))return false
  const {initial,settled,controls}=fixture.repeat
  const {plots}=fixture.captures.find(c=>c.id===settled)
  const stable=new Set([settled,...controls])
  const counted=(check,bars)=>check?.compared===bars&&Number.isInteger(check.missing)&&check.missing>=0&&check.missing<=bars&&
    Number.isInteger(check.differences)&&check.differences>=0&&check.differences<=bars&&
    (check.differences===0||Number.isSafeInteger(check.first?.time))
  const complete=(history,titles,bars)=>Object.keys(history??{}).length===titles.length&&titles.every(title=>counted(history[title],bars))
  const differences=history=>Object.values(history).reduce((sum,check)=>sum+check.differences,0)
  const repeats=[initial,...controls]
  if(replay.nativeRepeats?.length!==repeats.length || !repeats.every((id,index)=>{
    const c=replay.nativeRepeats[index], changed=id===initial
    return c?.id===id&&c.against===settled&&c.sameSource===changed&&c.inputs?.length===0&&c.compared===5980&&
      c.differences===(changed?1869:0)&&complete(c.checks,plots,299)&&differences(c.checks)===c.differences
  }))return false
  const matchesPairs=(results,pairs,bars)=>results?.length===pairs.length&&pairs.every(([fraction,integer],index)=>{
    const observed=results[index]
    return observed?.fraction===fraction&&observed.integer===integer&&counted(observed,bars)&&
      observed.finite===bars&&observed.leftMissing===0&&observed.differences===0
  })
  if(!fixture.captures.every((ref,index)=>{
    const c=replay.captures[index], bars=ref.rows-1
    if(!fileMatches(ref) || sha256(ref.sourceLines.join('\n'))!==ref.source_sha256 ||
       ['id','version','file','sha256','source_sha256','csv_sha256','exportedAt','formingBar'].some(key=>c?.[key]!==ref[key]) ||
       c.status!=='model'||c.prepared!==true||c.rendered!==true||c.constructionFailures?.length!==0||
       c.confirmedBars!==bars||c.inputBars!==fixture.warmup.prehistory+ref.rows||
       c.inputDifferences?.map(d=>[d.time,d.field].join(':')).join(',')!==ref.formingBar+':close,'+ref.formingBar+':volume'||
       !matchesPairs(c.nativePairs,ref.pairs,bars)||!matchesPairs(c.localPairs,ref.pairs,bars)||
       !complete(c.history,ref.plots,bars))return false
    return !stable.has(ref.id)||differences(c.history)===0
  }))return false
  const mixed=replay.captures.find(c=>c.id==='mixed-v6').history
  if(['rooffoffe','roonoffe','rwoffoffe','rwonoffe'].some(name=>mixed['Grid mixed-v6 '+name].differences!==0))return false
  const atr=replay.captures.find(c=>c.id==='atr-confirmed-btc').history
  if(!fixture.atrLengths.every((length,index)=>{
    const c=replay.widths[index], raw=atr['Grid atr-confirmed-btc atr '+length], width=atr['Grid atr-confirmed-btc width '+length]
    return c?.length===length&&c.native?.length===1&&c.native[0]>0&&raw.missing===0&&raw.differences===0&&width.missing===0&&
      (width.differences===0||width.first.expected===c.native[0])
  }))return false
  return fixture.diagnostics.every(({sourceLines,...ref},index)=>{
    const c=replay.diagnostics[index]
    return sha256(sourceLines.join('\n'))===ref.source_sha256&&
      Object.entries(ref).every(([key,value])=>c?.[key]===value)&&c.status==='diagnostic'&&
      c.prepared===true&&c.rendered===false&&c.reads?.length===0&&c.localMessage?.endsWith(ref.nativeDiagnostic)
  })
}

function nativeRenkoModeEvidence(replay) {
  const fixture=readPinnedReportFixture(replay,'testdata/pine-tv-renko-modes-20261124.json',
    'a9c37102a21521c8289bfed92f035e260ad985618212e82208a47f1b835f60c9')
  if(!fixture || replay.source!==fixture.source || replay.captures?.length!==fixture.captures.length)return false
  const bricks=['openTime','closeTime','open','high','low','close','volume']
  const merge=['lookaheadIndex','sparseTime','sparseClose','denseTime','denseClose']
  const expectedBricks={'btc-v5':2885,'btc-v6':2880,'taiwan-v6':246}
  const expectedWidths={btc:'c2472404e353a8503d4a5069dcec38c5924c29fa77c328e863087b838dc0524b',
    taiwan:'70da0f5da3eaf287de1eda57b5fdaf68a9064f58ee14ffbdc1e5b53a64d17b40'}
  function measured(result,fields,rows,volumeDifferences=0){
    return result?.comparisons===fields.length*rows && result.differences===volumeDifferences &&
      Object.keys(result.checks??{}).length===fields.length && fields.every(key=>
        result.checks[key]?.compared===rows && result.checks[key].differences===(key==='volume'?volumeDifferences:0))
  }
  return fixture.captures.every(({sourceLines,...reference},index)=>{
    const c=replay.captures[index]
    if(!Object.entries(reference).every(([key,value])=>JSON.stringify(c?.[key])===JSON.stringify(value)) ||
       sha256(sourceLines.join('\n'))!==reference.source_sha256)return false
    const file=new URL('../testdata/'+reference.file,parityDirectory)
    if(!existsSync(file)||sha256(readFileSync(file))!==reference.sha256)return false
    const [market]=c.id.split('-'), btc=market==='btc'
    const prehistory=btc?45:0, open=btc?5:0
    const missing=c.id==='btc-v6'?'2230,2231,2232,2233,2234':''
    const width=c.widths
    return c.absentBrickIndices?.join(',')===missing && c.brickRows===expectedBricks[c.id] &&
      c.replayedBricks===(btc?2885:246) && c.prehistoryBars===prehistory &&
      c.inputBars===c.rows+prehistory && c.openBrickRows===open &&
      c.projectionCloses?.length===(btc?6:0) && c.projectionCloses.every((row,i)=>
        Number.isSafeInteger(row.openTime) && row.actual===row.expected &&
        (i===5?row.expected===null:Number.isFinite(row.expected)&&row.expected>=row.openTime)) &&
      measured(c.closedBricks,bricks,c.brickRows-open) && measured(c.openBricks,bricks,open,open) &&
      measured(c.closedMerge,merge,c.rows-Number(btc)) && measured(c.openMerge,merge,Number(btc)) &&
      width?.percentInputs?.join(',')===fixture.percentInputs.join(',') &&
      width.atrLengths?.join(',')===fixture.atrLengths.join(',') &&
      sha256(JSON.stringify([width.percent,width.atr]))===expectedWidths[market] &&
      width.confirmedATR?.length===fixture.atrLengths.length && width.confirmedATR.every((row,i)=>
        row.length===fixture.atrLengths[i] && row.rawMatched===true && row.boxMatched===false &&
        Number.isFinite(row.localBox) && Number.isFinite(row.expectedBox) && row.localBox!==row.expectedBox)
  })
}

function nativeLegacyEvidence(replay) {
  const fixtureName='testdata/pine-tv-legacy-semantics-20261123.json'
  const fixtureHash='5ff9c685d539d0181e96d8fdb6d1a289428beff3562587f3e47b3cba61f16782'
  const inputHash='67406f49cfa278253af49e2c666cea3965708ce6e115fbc1067281bb1b68f60b'
  if(replay?.fixture!==fixtureName || replay.fixture_sha256!==fixtureHash || replay.inputs_sha256!==inputHash ||
     replay.bars!==1261 || replay.comparisons!==244634 || replay.missing!==48890 || replay.differences!==0 ||
     replay.absoluteTolerance!==1e-8 || replay.relativeTolerance!==64*Number.EPSILON ||
     !Array.isArray(replay.captures) || replay.captures.length!==5 ||
     !Object.entries({sma_ternary:1162,ema_ternary:790,sma_iff:0,ema_iff:0}).every(([key,value])=>replay.changedTernaries?.[key]===value))
    return false
  const file=new URL('../'+fixtureName,parityDirectory)
  if(!existsSync(file))return false
  const text=readFileSync(file,'utf8').replaceAll('\r\n','\n')
  if(sha256(text)!==fixtureHash)return false
  const fixture=JSON.parse(text)
  if(replay.source!==fixture.source || replay.firstSession!==fixture.firstSession || replay.lastSession!==fixture.lastSession ||
     !Object.entries(fixture.chart).every(([key,value])=>replay.chart?.[key]===value))return false
  return nativeSeriesCapturesMatch(replay,fixture)
}

function nativeSeriesCapturesMatch(replay, fixture, validateRows = () => true) {
  const tables=new Map()
  if(replay.captures.length!==fixture.captures.length)return false
  return fixture.captures.every((expected,i)=>{
    const c=replay.captures[i],{chartFile,plots}=expected
    if(!c || c.id!==expected.id || c.version!==expected.version || c.explicitVersion!==expected.explicitVersion ||
       c.source_sha256!==expected.source_sha256 || c.chartFile!=='testdata/'+chartFile ||
       sha256(expected.sourceLines.join('\n'))!==expected.source_sha256 ||
       c.chart_sha256!==expected.chart_sha256 || c.bars!==fixture.bars || c.status!=='model' || c.plotsExact!==true ||
       Object.keys(c.checks??{}).length!==plots.length)return false
    if(!tables.has(chartFile)){
      const chart=new URL('../testdata/'+chartFile,parityDirectory)
      if(!existsSync(chart))return false
      const raw=readFileSync(chart)
      if(sha256(raw)!==expected.chart_sha256)return false
      const [header,...rows]=raw.toString('utf8').trimEnd().split(/\r?\n/).map(line=>line.split(','))
      if(header.join(',')!==['time','open','high','low','close','Volume',...plots].join(',') ||
         rows.length!==fixture.bars || rows.some(row=>row.length!==header.length) ||
         sha256(JSON.stringify(rows.map(row=>row.slice(0,6))))!==replay.inputs_sha256 ||
         !validateRows(rows))return false
      const stats=plots.map((name,j)=>{
        let missing=0,firstValid=null,lastValid=null,maximum=0
        for(const row of rows){
          const value=row[j+6]
          if(value===''){missing++;continue}
          const time=Number(row[0])*1000
          firstValid??=time
          lastValid=time
          maximum=Math.max(maximum,Math.abs(Number(value)))
        }
        return {name,missing,firstValid,lastValid,maximum}
      })
      tables.set(chartFile,stats)
    }
    return tables.get(chartFile).every(({name,missing,firstValid,lastValid,maximum})=>{
      const check=c.checks[name]
      return check?.compared===fixture.bars && check.differences===0 && check.missing===missing &&
        check.firstValid===firstValid && check.lastValid===lastValid &&
        Number.isFinite(check.maxError) && check.maxError>=0 &&
        check.maxError<=replay.absoluteTolerance+replay.relativeTolerance*maximum
    })
  })
}

function nativeMonthlyEvidence(replay) {
  const fixtureName='testdata/pine-tv-monthly-start-20261123.json'
  const fixtureHash='1d0dd2fe0e1d3ccda066efdba29e396d477adbc37a11c3df5146426eb30f8166'
  if(replay?.fixture!==fixtureName || replay.fixture_sha256!==fixtureHash || replay.bars!==387 ||
     replay.comparisons!==87462 || replay.missing!==12380 || replay.differences!==0 ||
     replay.absoluteTolerance!==1e-9 || replay.relativeTolerance!==64*Number.EPSILON ||
     !Array.isArray(replay.captures) || !Array.isArray(replay.diagnostics))return false
  const file=new URL('../'+fixtureName,parityDirectory)
  if(!existsSync(file))return false
  const text=readFileSync(file,'utf8').replaceAll('\r\n','\n')
  if(sha256(text)!==fixtureHash)return false
  const fixture=JSON.parse(text)
  if(replay.source!==fixture.source || replay.inputs_sha256!==fixture.inputs_sha256 ||
     replay.firstBar!==fixture.firstBar || replay.lastBar!==fixture.lastBar ||
     !Object.entries(fixture.chart).every(([key,value])=>replay.chart?.[key]===value))return false
  if(!nativeSeriesCapturesMatch(replay,fixture,rows=>
    Number(rows[0][0])*1000===fixture.firstBar && Number(rows.at(-1)[0])*1000===fixture.lastBar &&
    rows.every((row,i)=>Number(row[6])===i+1 && Number(row[7])===Number(row[0])*1000)))return false
  if(replay.diagnostics.length!==fixture.diagnostics.length)return false
  return fixture.diagnostics.every((expected,i)=>{
    const actual=replay.diagnostics[i], isRuntime=expected.stage==='runtime'
    const rule=isRuntime ? /offset\(\) requires a positive integer at bar 0 \(received 0\)/
      : expected.id.startsWith('series-highest-') ? /highest\(\) requires a simple int length/
      : /offset\(\) requires a simple int offset/
    return actual?.id===expected.id && actual.version===expected.version && actual.stage===expected.stage &&
      actual.source_sha256===expected.source_sha256 && sha256(expected.sourceLines.join('\n'))===expected.source_sha256 &&
      actual.nativeMessage===expected.message && actual.status==='diagnostic' && actual.matched===true &&
      actual.prepared===isRuntime && actual.rendered===false && rule.test(actual.message??'')
  })
}

function nativeNumericEvidence(replay) {
  if(replay?.comparisons!==114984||replay.missing!==13085||replay.differences!==0)return false
  const references=[
    [replay.monthly,'testdata/pine-tv-tsmc-numeric-20261124.json','9373054170a1c4c9caf3cdb8f42c22ddb94c9ff486d64b1c5ada8ec6a1e93b91',113004,12449],
    [replay.limits,'testdata/pine-tv-binance-numeric-limits-20261124.json','2147d1ef5191ff83829a39451f731cc0141a9a0771952806d90a625f064cec68',1980,636],
  ]
  return references.every(([run,file,digest,count,missing])=>{
    const fixture=readPinnedReportFixture(run,file,digest)
    if(!fixture||run.source!==fixture.source||run.inputs_sha256!==fixture.inputs_sha256||run.bars!==fixture.bars||
       run.firstBar!==fixture.firstBar||run.lastBar!==fixture.lastBar||run.relativeTolerance!==64*Number.EPSILON||
       run.comparisons!==count||run.missing!==missing||run.differences!==0||
       !Object.entries(fixture.chart).every(([key,value])=>run.chart?.[key]===value)||
       run.captures?.length!==fixture.captures.length||run.diagnostics?.length!==fixture.diagnostics.length)return false
    const captures=run.captures.map(c=>({...c,chartFile:'testdata/'+c.file,chart_sha256:c.csv_sha256}))
    const refs=fixture.captures.map(c=>({...c,chartFile:c.file,chart_sha256:c.csv_sha256,plots:c.columns}))
    if(!nativeSeriesCapturesMatch({...run,captures,absoluteTolerance:0},{...fixture,captures:refs},rows=>
      Number(rows[0][0])*1000===fixture.firstBar&&Number(rows.at(-1)[0])*1000===fixture.lastBar))return false
    if(!refs.every((expected,i)=>{
      const actual=captures[i]
      if(actual.category!==expected.category||actual.original_export_sha256!==expected.original_export_sha256)return false
      return actual.category!=='numeric'||actual.version<4||
        ['e','phi','pi','rphi'].every(name=>actual.checks['pn'+actual.version+'_'+name]?.maxError===0)
    }))return false
    return fixture.diagnostics.every((ref,i)=>{
      const result=run.diagnostics[i]
      if(result?.version!==ref.version||result.kind!==ref.kind||result.stage!==ref.stage||result.matched!==true||
         result.source_sha256!==ref.source_sha256||sha256(ref.sourceLines.join('\n'))!==ref.source_sha256||
         JSON.stringify(result.problems)!==JSON.stringify(ref.problems)||result.executions?.length!==ref.problems.length)return false
      const reasons=ref.kind==='extrema-arity'?ref.problems.map(message=>message.replace(/^Error: /,'')):
        [ref.kind==='round-precision'?/precision.*between 0 and 100/i:/Division by zero/i]
      return result.executions.every((d,j)=>d.status==='diagnostic'&&d.matched===true&&d.rendered===false&&
        (d.prepared===false||d.prepared===true&&d.message?.startsWith('Failed to transpile Pine Script version '+ref.version+':'))&&
        (typeof reasons[j]==='string'?d.message?.endsWith(reasons[j]):reasons[j].test(d.message??'')))
    })
  })
}

function footprintContextEvidence(report) {
  const context=report.requestedContext,runs=context?.runs
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
  return report.reference_sha256==='11e1db85cb1fdf5c67e6b7efd54ff53ff538f4baefb936ed14321a17cd748ba4' &&
    context?.reference==='https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/#requesting-footprints-on-other-datasets' &&
    context.comparisons===44 && context.differences===0 && Array.isArray(runs) &&
    sha256(JSON.stringify(runs.map(r=>[r.symbol,r.timeframe,r.bars,r.source_sha256,r.both?.source_sha256])))===
      'c75feed31f3ecaf112e49022a89e34e5662f9fbd935436e3f29ea126ada23607' &&
    runs.every(({symbol,timeframe,bars,status,reads,checks,both})=>
      status==='model' && same(reads,[['bars',symbol,timeframe],['footprints',symbol,timeframe]]) &&
      same(Object.keys(checks??{}),['buy','sell']) &&
      Object.values(checks).every(check=>check.compared===bars&&check.differences===0) &&
      both?.status==='diagnostic' && both.prepared===true && both.rendered===false &&
      both.message?.includes('too many request.footprint()') &&
      same(both.reads,[['footprints',symbol,'1'],['bars',symbol,timeframe]]))
}
const rules = {
  'request.security': ['接線，部分逐棒測試', 'pine-cross-market.test.mjs · pine-security-parity.json'],
  'request.security_lower_tf': ['接線，部分逐棒測試', 'pine-cross-market.test.mjs · pine-security-parity.json'],
  'request.financial': ['已測季、半年、年報與連續四季損益的發布截止及缺季處理', 'TestPineFinancialPeriodsUseContiguousDisclosedStatements'],
  'request.dividends': ['部分股利欄位', 'TestPineDataRequestsUseEventEvidence'],
  'request.splits': ['部分資料欄位，需官方對照', 'TestPineDataRequestsUseEventEvidence'],
  'request.earnings': ['部分資料欄位，需官方對照', 'TestPineDataRequestsUseEventEvidence'],
  'request.currency_rate': ['已接本站匯率來源，部分逐棒測試', 'pine-worker.test.mjs'],
  'request.economic': ['已接本站經濟來源，部分逐棒測試', 'pine-worker.test.mjs'],
  'request.seed': ['已接本站 EOD 資料，逐棒測試獨立行情、延遲發布與缺值', 'pine-worker.test.mjs · pine-events.test.mjs'],
  'request.quandl': ['已接本站資料欄，逐棒測試欄號及 gaps', 'pine-worker.test.mjs'],
  'request.footprint': ['已核對 TradingView 的 22 根買賣量分布、POC、價值區及失衡，並重播次要週期讀取與單一請求配額，台股原始成交分類待整段對照', 'pine-footprint-parity.json · pine-footprints.test.mjs'],
}
const v5GoldenNames = new Set([
  ...'sma ema rma wma vwma swma rsi atr tr stdev variance dev cci mom roc change highest lowest highestbars lowestbars linreg correlation stoch cog alma percentrank macd bb tsi wpr mfi cum sar vwap barssince valuewhen rising falling cross crossover crossunder'.split(' ').map(name=>'ta.'+name),
  'math.sum','nz','fixnan',
])
function evidenceFor(version, name) {
  if(version>=5&&/^(earnings|dividends)\.future_/.test(name)){
    return ['已測初算快照、切換商品、預告修訂與缺值。台積電股利案例另有公司公告核對', 'pine-worker.test.mjs · pine_forecasts_test.go']
  }
  if(/^(ticker\.)?(renko|kagi|linebreak|pointfigure)$/.test(name)){
    return ['已測固定反轉、磚距或線數的原始腳本，歷史取樣與完整圖種行為待核對','pine-worker.test.mjs · pine-tickers.ts']
  }
  if(version<=4 && ['plot','hline','fill'].includes(name)){
    return ['已測匿名繪圖參照、同名填色與水平線樣式，圖層尚待官方逐棒對照','pine-worker.test.mjs']
  }
  if(version===4 && name==='array.get'){
    return ['已用官方距離高點範例重跑，分別測試暖機缺值與整數越界','pine-corpus.json · pine-worker.test.mjs']
  }
  if(version===4 && ['bgcolor','color.new'].includes(name)){
    return ['已測預設透明度、顏色自帶透明度與逐棒背景，待官方匯出比對','pine-worker.test.mjs']
  }
  if(version===4 && ['plotchar','plotshape'].includes(name)){
    return ['已測數值零、Unicode 字符、資料視窗、價格座標及方向，待官方繪圖比對','pine-worker.test.mjs']
  }
  if(version===4 && ['plotbar','plotcandle'].includes(name)){
    return ['已測 OHLC 最大與最小值、圖形種類及蠟燭邊框與影線顏色，待官方繪圖比對','pine-worker.test.mjs']
  }
  if (version <= 4 && name === 'security') {
    return ['已測舊版預設 lookahead、高低週期對齊、gaps 與即時收棒，逐版本官方數值待核對', 'pine-worker.test.mjs']
  }
  if (version === 4 && ['financial','dividends','earnings','splits','quandl','dividends.gross','dividends.net',
    'earnings.actual','earnings.estimate','splits.numerator','splits.denominator'].includes(name)) {
    return ['已接 v4 具名及位置參數、資料欄與次級資料環境，發布時序及數值待官方對照', 'pine-worker.test.mjs']
  }
  if ((version === 4 && name === 'hma') || (version >= 5 && name === 'ta.hma')) {
    return ['已比對 TradingView 的 HMA8、HMA21 逐棒數值', 'pine-worker.test.mjs · pine-tv-hma.json']
  }
  if (version===5 && v5GoldenNames.has(name)) return ['已比對 v5 固定參數與 TradingView 逐棒參考值，其他輸入待核對', 'pine-series-parity.json']
  if (name === (version >= 5 ? 'ta.sma' : 'sma')) return ['已逐棒測試 SMA(2) 及首筆有效值', 'pine-worker.test.mjs']
  if (version >= 5 && ['strategy.entry','strategy.exit','strategy.close','strategy.close_all','strategy.position_size','strategy.netprofit','strategy.position_avg_price'].includes(name))
    return ['已有 TradingView 策略成交與狀態逐棒對照，見各情境的實測差異', 'pine-strategy-parity.json · pine-worker.test.mjs']
  if (version >= 5 && rules[name]) return rules[name]
  return ['待逐項對照', '']
}

export const behaviors = ['歷史逐棒執行', '即時更新與 rollback', 'var 與歷史序列', 'na 與型別轉換', '函式與作用域',
  '運算子與優先序', '腳本輸入', '主圖、副圖與繪圖座標', '交易時段、調整價與時區', '跨週期 gaps 與 lookahead',
  '函式庫版本解析', '策略成交模型、滑價、費用與數量', '資料錯誤、缺值與資源限制']
// The Pine syntax rows checked from v5 on.
export const syntaxRows = ['括號內換行']

/** Optional deployed series are the function, symbol, field, period, unit and
 * source columns from pine_data_series. Registration is scoped to the exact
 * symbol and period. It supplies provenance, never a TradingView parity result. */
export function dataCoverageRows(registered = []) {
  const rows = []
  rows.push({version:4,kind:'財報欄位與期間',name:'financial()',source:official.versions?.[4]?.url || '',
    status:'待核對 v4 原始欄位與期間清單',evidence:''})
  for(const [v,manual] of Object.entries(dataReference.versions)) {
    const version=Number(v)
    const add=(kind,name,anchor,status,evidence='')=>rows.push({version,kind,name,source:manual.source+'#'+anchor,status,evidence})
    const help=version===6?dataReference.financialHelp:undefined
    for(const [id,periods] of Object.entries(manual.financial)) {
      for(const period of periods) {
        const source=dataReference.builtinFQ[id]
        const cashFlow=source?.[0]==='TaiwanStockCashFlowsStatement'
        const additive=cashFlow || source?.[0]==='TaiwanStockFinancialStatements' && source[1]!=='EPS'
        const local=period==='TTM'&&!additive?undefined:source
        let status='需登錄商品與會計期間的來源，待逐項對照'
        if(local)status=period==='TTM'?'由連續四季已公布金額計算，待官方數值對照':
          ['FH','FY'].includes(period)?'已接有結算月份證據的財報，期間與數值待官方對照':'已有本站欄位映射，定義、期間與發布日待官方對照'
        if(cashFlow)status='已核對台積電 2021 Q3 至 2026 Q3 的現金流申報、本站資料與會計期間'
        if(version===6 && id==='CASH_N_SHORT_TERM_INVEST' && ['FQ','FY'].includes(period))
          status='本站依台積電、鴻海與環球晶的申報明細計算，逐棒涵蓋範圍待核對'
        if(version===6 && ['BOOK_VALUE_PER_SHARE','COMMON_EQUITY_TOTAL'].includes(id) && ['FQ','FY','FH'].includes(period))
          status='本站已接入台積電、鴻海與環球晶的資產負債表及股本附註'
        const filedBalance=local && ['INCOME_TAX_PAYABLE','MINORITY_INTEREST','TOTAL_LIABILITIES_SHRHLDRS_EQUITY'].includes(id)
        if(filedBalance && ['FQ','FH'].includes(period))status+='。台積電 2025 年前三季期末餘額已核對本站資料與 SEC 申報'
        const filedCostsAndBalance=local && ['ADDITIONAL_PAID_IN_CAPITAL','COST_OF_GOODS','PPE_TOTAL_NET','RETAINED_EARNINGS','TOTAL_OPER_EXPENSE'].includes(id)
        if(filedCostsAndBalance)status+='。已核對台積電 2025 Q1 至 2026 Q3 季報及本站截止日'
        if(help&&!help.financial[id]?.includes(period))status+='。官方語言手冊與支援中心表格的期間清單有差異'
        const evidence=local?local.slice(1).map(key=>local[0]+'.'+key).join(' + '):''
        add('財報欄位與期間',id+'/'+period,'financial-ids',status,evidence+
          (cashFlow?' · TestPineCashFlowTSMCFiledPeriods':'')+
          (filedBalance && ['FQ','FH'].includes(period)?' · TestPineFinancialTSMCFiledQuarters':'')+
          (filedCostsAndBalance?' · TestPineFinancialFiledOperatingCostsAndBalance':''))
      }
    }
    if(help) {
      for(const [field,periods] of Object.entries(help.financial)) for(const period of periods) {
        if(!manual.financial[field]?.includes(period))rows.push({version,kind:'支援中心財報欄位',name:field+'/'+period,
          source:help.source,status:'支援中心另列此欄位與期間，需確認執行結果',evidence:''})
      }
      for(const [field,period] of help.examples) if(!manual.financial[field]?.includes(period))rows.push({
        version,kind:'官方範例財報欄位',name:field+'/'+period,source:help.source,status:'官方範例使用此組合，需確認執行結果',evidence:''})
    }
    for(const field of manual.economic.fields)
      add('經濟欄位',field,'field-codes','需按地區登錄來源；適用地區與數值待逐項對照')
    for(const region of manual.economic.regions)
      add('經濟地區',region,'countryregion-codes','該地區可用的經濟欄位待逐項對照')
    for(const entry of registered) {
      const fn=entry.function_name??entry.function
      if(fn!=='financial'&&fn!=='economic')continue
      if(![entry.symbol,entry.field,entry.unit,entry.source].every(value=>typeof value==='string'&&value.trim()))
        throw Error('登錄來源清冊缺少商品、欄位、單位或來源')
      const financial=fn==='financial'
      const documented=financial ? manual.financial[entry.field]?.includes(entry.period)||help?.financial[entry.field]?.includes(entry.period)
        : manual.economic.fields.includes(entry.field)&&manual.economic.regions.includes(entry.symbol)
      const name=[entry.symbol,entry.field,...(financial?[entry.period]:[])].join('/')
      add(financial?'已登錄財報來源':'已登錄經濟來源',name,financial?'financial-ids':'field-codes',
        documented?'已登錄；該商品或地區的單位、時序與數值待官方對照':'已登錄；官方欄位、期間或地區尚待確認',entry.source+' ('+entry.unit+')')
    }
  }
  return rows
}

function registeredSeries() {
  const path=process.env.PINE_DATA_REGISTRY_FILE
  if(!path)return []
  const entries=JSON.parse(readFileSync(path,'utf8'))
  if(!Array.isArray(entries))throw Error('登錄來源清冊須為 JSON 陣列')
  return entries
}

const taiwanTicker = symbol => /^(?:TWSE|TPEX)(?:_DLY)?:/i.test(symbol)
const financialKinds=new Set(['財報欄位與期間','支援中心財報欄位','官方範例財報欄位'])

function taiwanFinancialSources(registered, v6 = false) {
  const fields=new Set(['financial()'])
  const add=(ids,periods)=>{
    for(const id of ids)for(const period of periods)fields.add(id+'/'+period)
  }
  // The API can aggregate the published quarters of income and cash flows.
  for(const [id,[dataset,column]] of Object.entries(dataReference.builtinFQ)){
    add([id],['FQ','FH','FY'])
    if(dataset!=='TaiwanStockBalanceSheet'&&column!=='EPS')add([id],['TTM'])
  }
  // Issuer filings and expense notes provide additional fields and periods.
  add(['EARNINGS_PER_SHARE_BASIC','EARNINGS_PER_SHARE_DILUTED','EARNINGS_PER_SHARE',
    'BASIC_SHARES_OUTSTANDING','DILUTED_SHARES_OUTSTANDING','DILUTED_NET_INCOME'],['FQ','FY','TTM'])
  add(['EARNINGS_PER_SHARE_DILUTED','BASIC_SHARES_OUTSTANDING','DILUTED_SHARES_OUTSTANDING'],['FH'])
  add(['TOTAL_SHARES_OUTSTANDING'],v6 ? ['FQ','FH','FY'] : ['FQ'])
  if(v6){
    add(['BOOK_VALUE_PER_SHARE','COMMON_EQUITY_TOTAL'],['FQ','FH','FY'])
    // Native FH requests return these fields for Hon Hai. Keep them in the
    // release scope while their site mappings are pending.
    add(['SHRHLDRS_EQUITY','COMMON_STOCK_PAR','PAID_IN_CAPITAL','OTHER_COMMON_EQUITY','TREASURY_STOCK_COMMON',
      'PREFERRED_STOCK_CARRYING_VALUE','LONG_TERM_DEBT','OTHER_LIABILITIES_TOTAL','DEFERRED_TAX_LIABILITIES',
      'LONG_TERM_DEBT_EXCL_CAPITAL_LEASE'],['FH'])
    add(['CASH_N_SHORT_TERM_INVEST'],['FQ','FY'])
    add(['CURRENT_RATIO','QUICK_RATIO','EQUITY_TO_ASSET'],['FQ','FH','FY'])
    add(['GROSS_MARGIN','NET_MARGIN'],['FQ','FH','FY','TTM'])
    add(['OPERATING_MARGIN'],['FQ','FH','FY'])
    add(['REVENUE_ONE_YEAR_GROWTH','EARNINGS_PER_SHARE_BASIC_ONE_YEAR_GROWTH'],['FQ','FH','FY','TTM'])
    add(['EARNINGS_PER_SHARE_DILUTED_ONE_YEAR_GROWTH'],['FQ','FH','FY'])
  }
  add(['COST_OF_GOODS_EXCL_DEP_AMORT','DEPRECIATION_DEPLETION','AMORTIZATION',
    'DEP_AMORT_EXP_INCOME_S','CASH_FLOW_DEPRECATION_N_AMORTIZATION','GROSS_MARGIN'],['FQ','FY','TTM'])
  add(['OPERATING_EXPENSES','SELL_GEN_ADMIN_EXP_TOTAL','RESEARCH_AND_DEV','OTHER_OPER_EXPENSE_TOTAL',
    'SELL_GEN_ADMIN_EXP_OTHER','RESEARCH_AND_DEVELOP_TO_REVENUE','COGS_TO_REVENUE'],['FQ'])
  for(const entry of registered){
    if((entry.function_name??entry.function)==='financial'&&taiwanTicker(entry.symbol))add([entry.field],[entry.period])
  }
  return fields
}

// Five synthetic bars exercise the function signatures and the two merge
// modes. Native fiscal values still require the independent stock replays.
export function assertTaiwanV6DatasetSyntax(report,hash) {
  const supported=taiwanFinancialSources(registeredSeries(),true)
  const key=(kind,name)=>JSON.stringify([kind,name])
  const expected=new Set(dataCoverageRows().filter(row=>row.version===6&&financialKinds.has(row.kind)&&supported.has(row.name))
    .map(row=>key(row.kind,row.name)))
  if(!/^[a-f0-9]{64}$/.test(hash)||report?.runtime_sha256!==hash||report.reference_sha256!==sha256(referenceText)||
     report.inputs!=='synthetic'||report.bars!==5||report.requestLimit!==40||!Array.isArray(report.results)||
     report.merges?.join(',')!=='gaps_off,gaps_on'||!expected.size)
    throw Error('台股 v6 資料集語法的執行資料不完整')
  const matched=new Set()
  for(const result of report.results){
    const id=key(result.category,result.name)
    if(result.version!==6||!expected.has(id))continue
    if(result.matched!==10||result.diagnostic||matched.has(id))throw Error('台股 v6 資料集語法有差異或重複 · '+result.name)
    matched.add(id)
  }
  if(matched.size!==expected.size)throw Error('台股 v6 資料集語法缺少已收錄的財報欄位或期間')
  return matched
}

const referenceLogs = {
  5:['v5/golden/harness_v5_gaps','e3dd9f29a0b99a4c1f0e4f3b14999488f3cdd7635c6b04a1b44b3d442166c53e','fdda67110a4a5dbe66fb1a6f2a10adfbe94d4bc39cd4ae8ef105998ca1395164'],
  6:['v6/golden/harness_v6_language','4c1742b9f9ee045b6ef862a6b5b8782769b954def167017b73c3260337f21f5a','2616cde89f50e9a13373d896bd0dfcda3704e6ae289014b1b9f805e618b8e6f1'],
}
const paletteFingerprints={
  5:'3641dd8a91c3b3c65fd4fe8a1df070bcc1409d51b6016cfca039aa608d31fa3f',
  6:'10aed0fedd33612768b456c39f2a572802d4a06518015a4aff8bfdb1b1d1cdc7',
}

function languageCapture(report,version,hash) {
  if (!referenceLogs[version] ||
      !/^[a-f0-9]{64}$/.test(report?.runtime_sha256??'') || (hash && hash!==report.runtime_sha256)) return
  const [base,source,reference]=referenceLogs[version]
  const capture=report.captures?.find(c=>c.script===base+'.pine' && c.reference===base+'.BTCUSDT.1.log')
  if(capture?.status!=='model'||!capture.headerExact||capture.bars<1||capture.loggedBars!==capture.bars||
     capture.reference_sha256!==reference||capture.source_sha256!==source)return
  return capture
}

function matrixDefaultsEvidence(report,hash) {
  const sample=report?.matrixDefaults, expected={f9:2,f9c:4,g1:4,g2:4,g3:7,g4:99,g5:2}
  return /^[a-f0-9]{64}$/.test(report?.runtime_sha256??'') && (!hash || report.runtime_sha256===hash) &&
    sample?.version===5 && sample.status==='model' && sample.bars===4 && sample.comparisons===28 &&
    sample.inputs==='constant matrices in the source' &&
    sample.reference==='https://github.com/LuxAlgo/PineTS/blob/7b6a48e1abbb3a15768fdb7978cec09fb3f6e299/tests/namespaces/matrix/matrix-submatrix-defaults-concat-return.test.ts' &&
    sample.reference_sha256==='e1443c7fd7bdbda8c2d92091857f09cc15eac949b7fd54e583097696f3baf343' &&
    sample.source_sha256==='4d27b41a8a36e7173e4f6185a9d4bda7b91a5d038becbded1b80848fcb88028c' &&
    Object.keys(sample.checks??{}).length===7 && Object.entries(expected).every(([field,value])=>{
      const check=sample.checks[field]
      return check?.expected===value && check.compared===sample.bars && check.differences===0
    })
}

function unusedArrayReadEvidence(report,hash) {
  const probe=report?.unusedArrayRead
  if(!/^[a-f0-9]{64}$/.test(report?.runtime_sha256??'') || (hash && report.runtime_sha256!==hash) ||
    probe?.version!==5 || probe.symbol!=='BINANCE:BTCUSDT' || probe.timeframe!=='5' || probe.bars!==16 ||
    probe.inputs!=='aggregated OHLCV from the v5 language capture; array and index are fixed in the source' ||
    probe.executions?.length!==2)return false
  const folder='v5/parity/parse_errors/'
  const capture='https://github.com/be-thomas/OpenPineScript/blob/a796015632c9b1120fe55f285616adbb924f754e/conformance/'
  const names=[
    ['pe6_array_get_out_of_bounds',16,'ddeed495df9337fb149d239fe87fc1078386036d56ad004c180da58bb8ca58d9','c0e55c01c21364f000ce5b43ddb51f7d8999007bdaaec1887a7613fd0dd4cdfd'],
    ['pe6b_array_get_out_of_bounds_used',10,'0a750175abb2a10f06abc3da4160e0b6f86119fbc3da3811d3a72d1a9c64b75c','a7f4e139fb54dac53408e3d7f295ba2c2ca372e8da74874a1c496df41193fc44'],
  ]
  const {errorReference,triggered}=probe.executions[1]??{}
  return names.every(([name,bars,source,reference],index)=>{
    const row=probe.executions[index]
    return row?.script===folder+name+'.pine' && row.reference===capture+folder+name+'.png' &&
      row.source_sha256===source && row.reference_sha256===reference && row.compared===bars &&
      row.status==='model' && row.differences===0
  }) && !probe.executions[0].triggered && errorReference?.code==='RE10045' && errorReference.bar===10 &&
    errorReference.index===5 && errorReference.size===3 && triggered?.status==='diagnostic' &&
    triggered.bars===11 && triggered.prepared===true && triggered.rendered===false &&
    /Index 5 is out of bounds, array size is 3/.test(triggered.message??'')
}

export function colorEvidence(report,version,kind,name,hash) {
  if(kind!=='Constants' || !name.startsWith('color.'))return
  const capture=languageCapture(report,version,hash)
  if(!capture)return
  const key=name.slice(6)
  const result=capture.colors?.[key]
  const passes=(c,max)=>Number.isInteger(c?.value)&&c.value>=0&&c.value<=max&&c.compared===capture.bars&&c.differences===0
  const official=colorReference.versions[version]
  const hex=official?.[key]??colorReference.shared[key]
  if(!passes(result?.rgb,0xffffff) || result.rgb.value!==parseInt(hex,16))return
  const evidence='pine-language-parity.json · '+capture.reference+' · '+name
  if(passes(result.transparency,0))return ['已通過官方對照',evidence]
  if(!result.transparency && paletteMatches(capture,version,key,hex)){
    const {table,literal,blueReference}=colorReference.versions[version]
    return ['已比對色碼及本機透明度，透明度待 TradingView 同版紀錄',
      evidence+' · '+(key==='blue'?blueReference:table)+' · '+literal]
  }
  return ['已比對色碼，透明度待逐項對照',evidence]
}

function paletteMatches(capture,version,key,hex){
  const official=colorReference.versions[version],palette=capture.palette
  const check=palette?.checks?.[key]
  return palette?.status==='model' &&
    palette.table===official.table && palette.literal===official.literal && palette.blueReference===official.blueReference &&
    palette.source_sha256===paletteFingerprints[version] && check?.hex===hex &&
    check.compared===capture.bars && check.differences===0
}

export function booleanEvidence(report,version,kind,name,hash) {
  if(version!==6 || kind!=='Constants' || !['true','false'].includes(name))return
  const capture=languageCapture(report,version,hash)
  if(capture?.bars!==2500 || capture.checks?.b_sw?.compared!==2500 || capture.checks.b_sw.differences!==0)return
  const residue=name==='true'?1:2
  const branch=capture.booleans?.[name]
  if(branch?.value!==(name==='true') || branch.compared!==1+Math.floor((capture.bars-1-residue)/7) || branch.differences!==0)return
  return ['已通過官方對照','pine-language-parity.json · '+capture.reference+' · b_sw · '+name]
}

const sortOrderCaptures={
  5:[2499,'c57db6a247d0ebde2fc38a742b7f1833a1c1d889796c56f89532cee3201dbe33','sort_asc','sort_desc'],
  6:[2500,'51e60aca45d9219655aa4a301455b2fe797283403430cc6f5e8d5ad053586755','sf_by_stamp','sf_by_index_desc'],
}

export function sortOrderEvidence(report,version,kind,name,hash){
  if(kind!=='Constants' || !['order.ascending','order.descending'].includes(name) || !sortOrderCaptures[version])return
  const c=languageCapture(report,version,hash)
  const [length,source,asc,desc]=sortOrderCaptures[version], order=c?.sortOrder
  if(c?.bars!==length || order?.status!=='model' || order.script_sha256!==source ||
    order.loggedBars!==length || order.distinct!==length)return
  const direction=name.slice('order.'.length),column=direction==='ascending'?asc:desc
  const native=c.checks?.[column], explicit=order.checks?.[direction]
  if(native?.compared!==length || native.differences!==0 || explicit?.field!==column ||
    explicit.compared!==length || explicit.differences!==0)return
  return ['已通過官方對照','pine-language-parity.json · '+c.reference+' · '+column+
    ' · https://www.tradingview.com/pine-script-reference/v'+version+'/#const_'+name]
}

const drawingCoordinateCaptures={
  5:{bar_index:{bars:2499,time:1792517880000,columns:['set_xloc_x1','set_xloc_x2'],value:[2495,2498]}},
  6:{bar_index:{bars:2499,time:1792517880000,columns:['bx_left','bx_right'],value:[2496,2498]},
    bar_time:{bars:2500,time:1792517940000,columns:['bx_left','bx_right'],value:[1792517820000,1792517940000]}},
}

export function drawingCoordinateEvidence(report,version,kind,name,hash){
  if(kind!=='Constants' || !['xloc.bar_index','xloc.bar_time'].includes(name))return
  const xloc=name.slice('xloc.'.length), reference=drawingCoordinateCaptures[version]?.[xloc]
  const capture=languageCapture(report,version,hash), geometry=capture?.drawingXLoc?.[xloc]
  const total=version===5?2499:2500
  if(!reference || capture?.bars!==total || geometry?.status!=='model' || geometry.matched!==true || geometry.xloc!==xloc ||
    geometry.bars!==reference.bars || geometry.time!==reference.time ||
    geometry.columns?.join(',')!==reference.columns.join(',') ||
    ![geometry.expected,geometry.actual].every(pair=>pair?.length===2 && reference.value.every((v,i)=>pair[i]===v)) ||
    !reference.columns.every(column=>capture.checks?.[column]?.compared===total && capture.checks[column].differences===0))return
  return ['已通過官方對照','pine-language-parity.json · '+capture.reference+' · '+reference.columns.join(', ')+' · '+name]
}

function declaredWindowVerified(report,version,hash){
  const window=languageCapture(report,version,hash)?.declarationWindow
  const [source,last]=version===5?
    ['d12905f362639c62dc9a8f52306ebae284afbb98823e5bc7b02edea8036dd629',1792517880000]:
    ['fc3bdee6bcace5098194951666a1ac336b0c0cd9139ef5bb2c67ce34fefd16e9',1792517940000]
  return window?.status==='model' && window.source_sha256===source && window.requested===40 &&
    window.compared===40 && window.rendered===40 && window.first===last-39*60_000 && window.last===last &&
    window.differences===0 && window.captureContainsScriptOutputs===false &&
    window.rule==='https://www.tradingview.com/pine-script-docs/language/declaration-statements/#calc_bars_count'
}

// The v4 capture uses literal bools. The v5/v6 captures use direction constants
// and include both consumers, position reversals, and identified trade fills.
export function orderConstantEvidence(report,version,kind,name,hash){
  if(!report || !/^[a-f0-9]{64}$/.test(report.runtime_sha256) || hash && hash!==report.runtime_sha256)return
  if(version===4 && kind==='Keywords' && ['true','false'].includes(name)){
    const c=report.captures.find(r=>r.version===4 && r.source_sha256==='fb7a6ad1f55914cced884eee9b0d1a2c651b8834c587eadd56b91b4bd3982d38')
    const fills=c?.boolOrders?.[name]
    if(c?.reference_sha256!=='ab9caeaeae11e2ff2939988c04df9bfca16e0ee8a746bca4e2900ea59f6bce4d' ||
       c.status!=='model' || c.expectedTrades!==9 || c.checks?.side?.differences!==0 || !Array.isArray(fills))return
    const days=name==='true'?'2017-08-19,2017-10-18,2017-11-07,2017-11-30':'2017-08-23,2017-09-08,2017-09-28,2017-11-10,2017-11-27'
    const ids=name==='true'?'Long,Long,Long,P':'Short,Short,S2,S2,O'
    if(fills.map(t=>t.id).join(',')!==ids || fills.map(t=>t.day).join(',')!==days ||
      fills.some(t=>t.matched!==true || t.side!==(name==='true'?'long':'short')))return
    return ['已通過官方對照','pine-strategy-parity.json · '+c.script+' · '+name+' · '+days]
  }
  const v5Bool=version===5 && ['true','false'].includes(name)
  if(![5,6].includes(version) || kind!=='Constants' || !(v5Bool || ['strategy.long','strategy.short'].includes(name)))return
  const [source,reference]=version===5?
    ['737e592d649bffaec499cd8f0c725c6e99c4120701c2f3968dc49f33f17ed96c','c86e50c5672f24d698e8ba822876da4fa169b5d477411ff063027ba79494db34']:
    ['0a4c4b1792352b5eee0cd1964b3605cf028238c97b75c1f36f0674f2c44bccbe','ab3725348eb6ca3167f6c1113882fd77873c5460f0d80acd83d652c610fc2cd2']
  const c=report.captures.find(r=>r.version===version && r.source_sha256===source && r.reference_sha256===reference)
  if(c?.bars!==300 || c.status!=='model' || c.plotRun!=='model' || c.checks.position_size?.compared!==300 || c.checks.position_size.differences!==0)return
  if(v5Bool){
    // Literal false in strategy(process_orders_on_close=false) delays the
    // market entries. Literal true in both immediately overrides fills at the
    // signal close. Their bar indices distinguish equal adjacent prices.
    const expected=[
      [142,146,147,16960.39,14940,false],[162,166,166,11184.7,10237.51,true],
      [182,186,187,9449.98,11147.11,false],[202,206,206,10716.48,9533.57,true],
    ]
    if(c.closeTiming?.length!==4 || !expected.every(([entry,signal,exit,ep,xp,imm],i)=>{
      const t=c.closeTiming[i]
      return t.matched===true && t.entry===entry && t.signal===signal && t.exit===exit && t.entryPrice===ep && t.exitPrice===xp && t.immediate===imm
    }))return
    return ['已通過官方對照','pine-strategy-parity.json · '+c.file+' · '+(name==='true'?'immediately=true':'process_orders_on_close=false')]
  }
  const long=name==='strategy.long', obs=c.directions?.[long?'long':'short']
  const types=['booleanAssignment','booleanOrder','booleanEntry','namedWhen','conditionalAlias','booleanWhen',...(version===5?['positionalWhen']:[])]
  if(types.some(k=>c.typeChecks?.[k]?.matched!==true || c.typeChecks[k].status!==(
    k==='conditionalAlias' || k==='booleanWhen'&&version===5?'model':'diagnostic')))return
  const same=(samples,pairs)=>samples?.length===pairs.length && pairs.every(([bar,value],i)=>{
    const s=samples[i]
    return s.bar===bar && s.expected===value && s.actual===value && s.match===true
  })
  const entry=long?[[22,1],[29,3]]:[[25,-3]]
  if(!same(obs?.entry,entry) || !same(obs?.order,long?[[42,1],[43,1],[44,1]]:[[47,-1]]) ||
    obs.entries?.length!==entry.length || !entry.every(([bar],i)=>obs.entries[i].bar===bar && obs.entries[i].matched===true &&
      obs.entries[i].id===(long?'L':'S')))return
  return ['已通過官方對照','pine-strategy-parity.json · '+c.file+' · '+name]
}

// The original script logs these specific operations. Multiple entries may
// contribute to the same output (e.g. set_xloc and the coordinate getters).
const languageColumns={
  'bool':['b_cast_na','b_cast_zero','b_cast_bar'],
  'switch':['b_sw'], 'and':['lz_and','lz_evals[and;or;tern;nest]'], 'or':['lz_or','lz_evals[and;or;tern;nest]'],
  'math.round':['r_half','r_neghalf','r_prec'],'int':['d_int_cast'],
  'array.get':['ni_get-1','ni_get-5'],'array.remove':['ni_removed'],'array.insert':['ni_after'],
  'for':['lp_grow','lp_shrink'],'once':['o_first','o_cond','o_fn_a','o_fn_b','o_loop','o_late'],
  'array.sort_indices':['sf_by_first_field','sf_by_stamp','sf_by_index_desc'],
  'array.sort':['sf_bs_3','sf_bsl_2','sf_bsr_2'],'array.binary_search':['sf_bs_3'],
  'array.binary_search_leftmost':['sf_bsl_2','sf_bsl_4'],'array.binary_search_rightmost':['sf_bsr_2'],
  'timeframe.period':['tf_period'],'timeframe.main_period':['tf_main_period'],
  'timeframe.from_seconds':['tf_from_seconds[1;60;3600;14400;86400;172800;604800;2628003]'],
  'timeframe.in_seconds':['tf_in_seconds[1D;D;1W;1M;12M;240]'],'timeframe.change':['tf_change_60'],
  'time':['t_D_back1','t_D_fwd1','t_240_back2','t_1M_back3','t_1W_back1','t_60_bars90_back1'],
  'time_close':['tc_D_fwd1','tc_60_back1'],'syminfo.main_tickerid':['sym_main_tickerid','sec_main_tickerid'],
  'syminfo.mincontract':['sym_mincontract'],'str.replace_all':['s_multiline'],
  'str.length':['s_multiline_len','s_big_len'],'str.substring':['s_big_tail'],
  'box.set_xloc':['bx_left','bx_right'],'box.get_left':['bx_left'],'box.get_right':['bx_right'],
  'request.security':['sec_loop_close[5;15;60]','sec_loop_tf[5;15;60]','sec_series_tf_sma','sec_main_tickerid'],
}

function legacyColumns(report){
  const byName=new Map()
  for(const c of report?.captures??[]){
    const add=(name,column)=>{
      const key=c.version+'/'+name
      if(!byName.has(key))byName.set(key,[])
      byName.get(key).push(c.script+' · '+column)
    }
    const suite=c.script.split('/').pop()
    for(const column of Object.keys(c.checks)){
      // The original v3 core script computes WPR and MFI by hand.
      if((suite==='harness_core.pine' || suite==='harness_state.pine') && !column.endsWith('_manual')){
        add(column.split('_')[0],column)
      }
      if(suite==='harness_bands.pine' && /^(macd|tsi)_/.test(column))add(column.split('_')[0],column)
      if(suite==='harness_builtins.pine' && !column.endsWith('_manual'))add(column.split('_')[0],column)
      if(['harness_strategy.pine','harness_exits.pine'].includes(suite) &&
        ['equity','opentrades','closedtrades','position_size','netprofit'].includes(column))add('strategy.'+column,column)
      if(suite==='harness_loops.pine'){
        const keyword={loop_mean_20:'for',loop_step_5:'for',nested_loops:'for',loop_dynamic_bound:'for',
          probe_empty_range:'for',probe_ema_inside_loop:'for',loop_break_first_down:'break',nested_break:'break',
          loop_continue_up_count:'continue'}[column]
        if(keyword)add(keyword,column)
      }
      if(suite==='harness_loopargs.pine' && column==='published_pattern')add('for',column)
      if(suite==='harness_control.pine'){
        const keyword={if_expr:'if',and_gate:'and',or_gate:'or',not_gate:'not'}[column]
        if(keyword)add(keyword,column)
      }
    }
  }
  return byName
}

function taiwanTickerContextEvidence(hash) {
  const reportFile=new URL('pine-taiwan-ticker-context.json',parityDirectory)
  const referenceFile=new URL('../testdata/pine-tv-taiwan-ticker-context-20261124.json',parityDirectory)
  const pricesFile=new URL('../testdata/pine-site-taiwan-ticker-context-20261124.json.gz',parityDirectory)
  const calendarFile=new URL('../testdata/pine-site-calendar-multiples-20261124.json',parityDirectory)
  const splitFile=new URL('../internal/httpapi/pine_split_notices.json',parityDirectory)
  if(![reportFile,referenceFile,pricesFile,calendarFile,splitFile].every(existsSync))return false
  const report=JSON.parse(readFileSync(reportFile,'utf8')), reference=readFileSync(referenceFile)
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256) || hash && report.runtime_sha256!==hash ||
     report.reference_sha256!=='9e86fa024cec86662a66383c0fbe4ef3e44b1a6592912ba7e5ff2a1026e49b4c' ||
     report.reference_sha256!==sha256(reference) || report.site_prices_sha256!==sha256(readFileSync(pricesFile)) ||
     report.site_calendar_sha256!==sha256(readFileSync(calendarFile)) || report.split_notices_sha256!==sha256(readFileSync(splitFile)))
    return false
  const {names,captures}=JSON.parse(reference)
  if(report.captures?.length!==captures.length)return false
  let site=0, sameDividendInputs=0
  for(const [i,{id,rows,ids,columns}] of captures.entries()){
    const sample=report.captures[i], browser=sample?.browser
    const count=ids ? (ids.length+1)*7 : columns.length
    if(sample?.id!==id || sample.rows!==rows || browser?.status!=='model' || browser.totals?.compared!==rows*count ||
       browser.totals.differences!==0 || Object.values(browser.checks??{}).length!==count ||
       Object.values(browser.checks).some(check=>check.compared!==rows||check.differences!==0))return false
    if(ids && (browser.metadata?.actual!==browser.metadata?.expected ||
       names.some((name,n)=>browser.ids?.[name]?.actual!==ids[n])))return false
    for(const entry of Object.values(sample.site??{})){
      if(!entry.totals)continue
      if(entry.totals.differences!==0)return false
      site+=entry.totals.compared
    }
    const cash=sample.cashDividendFormula?.sameInputTotals
    if(cash){
      if(cash.differences!==0)return false
      sameDividendInputs+=cash.compared
    }
  }
  return site===139902 && sameDividendInputs===10412
}

function taiwanClockEvidence(hash) {
  const file=new URL('pine-taiwan-clock-boundaries.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  const fixture=readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/pine-tv-taiwan-clock-boundaries-20261126.json','89fde46da115acfeeb09bbce1f1c0bf1249f5012879ae28ea4f71d64acd41616')
  if(!fixture||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256||
     report.cutoff!==fixture.cutoff||report.cases?.length!==fixture.captures.length)return false
  const inputs={etf:'testdata/pine-site-taiwan-halts-20261124.json.gz',
    stock:'testdata/pine-site-taiwan-corporate-calendar-20261124.json.gz',
    calendar:'testdata/pine-site-calendar-multiples-20261124.json',splits:'internal/httpapi/pine_split_notices.json'}
  const matches=(name,expected)=>{
    const source=new URL('../'+name,parityDirectory)
    return existsSync(source)&&sha256(readFileSync(source))===expected
  }
  if(Object.entries(inputs).some(([key,name])=>report.site_sha256?.[key]!==fixture.site[key]||!matches(name,fixture.site[key]))||
     Object.values(fixture.programs).some(program=>!matches('testdata/'+program.file,program.sha256)))return false
  const siteMatches=[58,58,221,221,0,42,0,226,50,11]
  const replayRows=[1110,1110,222,222,43,43,30,227,51,12]
  return fixture.captures.every((spec,i)=>{
    const row=report.cases[i], program=fixture.programs[spec.program]
    if(row?.id!==spec.id||row.version!==program.version||row.timeframe!==spec.timeframe||
       row.nativeRows!==spec.rows||row.siteInput?.matched!==siteMatches[i]||row.replayFrom!==spec.replayFrom||
       (row.rowsBeforeReplay??0)!==spec.rows-replayRows[i]||
       !matches('testdata/'+spec.file,spec.packed_sha256))return false
    const columns=program.groups.flatMap(([frame,offsets])=>offsets.flatMap(offset=>['time','time_close']
      .map(field=>frame+'/'+offset+'/'+field)))
    return [['native',replayRows[i]],['site',siteMatches[i]]].every(([lane,count])=>{
      const run=row[lane]
      if(lane==='site'&&spec.mode==='bar-replay')
        return run?.status==='unavailable'&&row.siteInput.unavailable===spec.rows
      return run?.status==='model'&&Object.keys(run.checks??{}).length===(count?columns.length:0)&&
        (!count||columns.every(key=>run.checks[key]?.compared===count&&
          run.checks[key].missing===0&&run.checks[key].differences===0))
    })
  })
}

function taiwanCurrencyEvidence(hash,group) {
  const dollar=group==='dollar'
  const manifest='pine-tv-taiwan-'+group+'-20261126.json'
  const digest=dollar?taiwanDollarDigest:
    'de5d24e9f74169b6d913fe1b24d613630cb4c9bd0b9a753b7389f194e4166fab'
  const file=new URL('pine-taiwan-'+group+'.json',parityDirectory)
  if(!existsSync(file))return
  const report=JSON.parse(readFileSync(file,'utf8'))
  const fixture=readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/'+manifest,digest)
  if(!fixture||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash||
    fixture.cutoff!==report.cutoff||Object.entries(fixture.site).some(([k,v])=>report.site_sha256?.[k]!==v)||
    report.cases?.length!==fixture.programs.length||report.diagnostics?.length!==fixture.diagnostics.length)return
  const matches=(name,digest)=>{
    const path=new URL('../testdata/'+name,parityDirectory)
    return existsSync(path)&&sha256(readFileSync(path))===digest
  }
  const before=dollar?'fc28eadad73a6f4bfe5aa50008723e7d621a5de444f2dbd278b35602a6667453':
    '3df7c3eb626051d253370242f9aa1073724fb8f60d63b050c37c43ff57422d67'
  if(!matches('pine-site-taiwan-'+group+'-20261126-before.json',before)||
    !matches(fixture.clock.source.file,fixture.clock.source.sha256)||!matches(fixture.clock.output.file,fixture.clock.output.packed_sha256))return
  const repeatCount=dollar?3:66
  if(report.repeated?.length!==repeatCount||new Set(report.repeated.map(r=>r.file+'/'+r.program)).size!==repeatCount||
    report.repeated.some(r=>r.overlap!==300||r.changedInputs!==0||r.differences!==0||
      r.compared!==300*fixture.programs.find(p=>p.id===r.program)?.columns.length)||
    report.repeated.reduce((total,r)=>total+r.compared,0)!==(dollar?2700:318900))return
  for(const spec of fixture.programs){
    const c=report.cases.find(entry=>entry.id===spec.id)
    if(!c||c.status!=='model'||c.version!==spec.version||c.kind!==spec.kind||c.bars!==297||
      c.source_sha256!==spec.source.sha256||!matches(spec.source.file,spec.source.sha256)||
      c.csv_sha256!==spec.output.csv_sha256||!matches(spec.output.file,spec.output.packed_sha256)||
      Object.keys(c.checks??{}).length!==spec.columns.length||spec.columns.some(name=>{
        const k=c.checks[name]
        return k?.compared!==297||k.missing!==0||k.differences!==0||k.firstValid!==1756688400000
      }))return
  }
  for(const diagnostic of fixture.diagnostics){
    const d=report.diagnostics.find(entry=>entry.id===diagnostic.id)
    if(d?.phase!=='compile'||d.status!=='diagnostic'||d.actual!==diagnostic.message||
      d.source_sha256!==diagnostic.source.sha256||!matches(diagnostic.source.file,diagnostic.source.sha256))return
  }
  if(dollar){
    const old=fixture.priorDiagnostic,comparison=report.priorDiagnostic
    if(!matches(old.fixture,old.sha256)||comparison?.source_sha256!==old.source_sha256||comparison.originalMessage!==old.message||
      comparison.currentMessage!==fixture.diagnostics.find(d=>d.source.sha256===old.source_sha256)?.message||
      comparison.matchingText!==false||comparison.originalChart!==old.chart||comparison.currentChart!==fixture.symbol)return
  }
  return fixture
}

function taiwanPeerPriceEvidence(hash) {
  const reportFile=new URL('pine-taiwan-peer-prices.json',parityDirectory)
  if(!existsSync(reportFile))return false
  const report=JSON.parse(readFileSync(reportFile,'utf8'))
  const fixture=readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/pine-tv-taiwan-peer-prices-20261126.json','dc353e59acce9463bb437d1bca010f480434694dfc7208121c6af0117dc4f3e4')
  if(!fixture||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash||
    report.cutoff!==fixture.cutoff||report.cases?.length!==24)return false
  const matches=(spec,digest)=>{
    const file=new URL('../testdata/'+spec.file,parityDirectory)
    return existsSync(file)&&sha256(readFileSync(file))===digest
  }
  const sources=[fixture.chartInputs,fixture.peerInputs,...Object.values(fixture.programs)]
  if(sources.some(p=>!matches(p,p.sha256))||
    [...fixture.captures,...Object.values(fixture.peerClocks)].some(c=>!matches(c,c.packed_sha256))||
    Object.keys(fixture.site).some(key=>report.site_sha256?.[key]!==fixture.site[key]))return false
  if(![['D',298],['W',299]].every(([tf,n])=>report.peerInputs?.[tf]?.confirmed===n&&
    report.peerInputs[tf].compared===n&&report.peerInputs[tf].changed===0))return false
  const expected={
    '1D':{native:[298,298,296,296],site:[297,297,296,296]},
    '60':{native:[290,290,280,280],site:[58,58,57,57]},
    '1W':{native:[63,63,299,298],site:[63,63,114,113]},
    '1M':{native:[14,14,69,69],site:[14,14,26,27],legacy:[14,14,25,25]}
  }
  return fixture.captures.every(({timeframe})=>Object.entries(fixture.programs).every(([v,{columns}])=>{
    const sample=report.cases.find(c=>c.timeframe===timeframe&&c.version===Number(v))
    return ['native','site'].every(lane=>{
      const result=sample?.[lane],counts=expected[timeframe]
      const required=lane==='site'&&Number(v)<=2&&counts.legacy?counts.legacy:counts[lane]
      return result?.status==='model'&&Object.keys(result.checks??{}).length===columns.length&&columns.every(column=>{
        const i=(column.split('_')[1]==='W'?2:0)+Number(column.endsWith('_prev')),c=result.checks[column]
        return c?.compared===required[i]&&c.missing===0&&c.differences===0
      })
    })
  }))
}

function projectFileMatches(name,digest) {
  const url = new URL('../'+name,parityDirectory)
  return existsSync(url) && sha256(readFileSync(url)) === digest
}

function taiwanStockAndETFInputsMatch(report,fixture) {
  const files = {stock:'testdata/pine-site-taiwan-corporate-calendar-20261124.json.gz',
    etf:'testdata/pine-site-taiwan-halts-20261124.json.gz',calendar:'testdata/pine-site-calendar-multiples-20261124.json',
    splits:'internal/httpapi/pine_split_notices.json'}
  return Object.entries(files).every(([k,file]) => report.site_sha256?.[k]===fixture.site[k] && projectFileMatches(file,fixture.site[k]))
}

function taiwanVolumeHistoryEvidence(hash) {
  const file = new URL('pine-taiwan-volume-history.json',parityDirectory)
  if (!existsSync(file)) return false
  const report = JSON.parse(readFileSync(file,'utf8'))
  const fixture = readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/pine-tv-taiwan-volume-history-20261126.json','8e57d4079fd949cc7f0fa1e56e27853e084f57f4971ca436442bc7cbadc9f177')
  if (!fixture || !/^[0-9a-f]{64}$/.test(report.runtime_sha256) || hash && hash !== report.runtime_sha256 ||
      report.cutoff !== fixture.cutoff || report.cases?.length !== 54 || report.revision?.cases?.length !== 6) return false
  const archives = [...fixture.captures,...fixture.repeats,...Object.values(fixture.peerClocks),fixture.siteRevision]
  if (!taiwanStockAndETFInputsMatch(report,fixture) ||
      [fixture.chartInputs,fixture.peerInputs,fixture.peerRevision,...Object.values(fixture.programs)].some(p => !projectFileMatches('testdata/'+p.file,p.sha256)) ||
      archives.some(a => !projectFileMatches('testdata/'+a.file,a.packed_sha256))) return false
  const required = {native:[1254240,35636],site:[753209,21776]}
  if (!Object.entries(required).every(([lane,[compared,missing]]) => {
    const total = report.summary?.[lane]
    return total?.models === 54 && total.compared === compared && total.missing === missing && total.differences === 0
  })) return false
  // Pin the per-column evidence and exclusions. A new runtime must reproduce the same observations.
  const {runtime_sha256, ...observations} = report
  return sha256(JSON.stringify(observations)) === 'a4cc9b9aca77665d88a05db51ca61cb3db7b719e0028161f7824816af5d023e4'
}

const weekdays = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday']
const flatTimeframeFlags = ['isdwm','isminutes','isseconds']
function taiwanNamedPaletteEvidence(hash,reportName='pine-taiwan-named-palette.json') {
  const file = new URL(reportName,parityDirectory)
  if (!existsSync(file)) return
  const report = JSON.parse(readFileSync(file,'utf8'))
  const fixture = readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/pine-tv-taiwan-named-palette-20261126.json','32c2f20bd1cc95852c0c216b6fa3746b1a996775d1f472bb702e0a0d42bc7648')
  if (!fixture || !/^[a-f0-9]{64}$/.test(report.runtime_sha256) || hash && hash!==report.runtime_sha256 ||
    !taiwanStockAndETFInputsMatch(report,fixture) || report.cases?.length!==24 ||
    Object.values(fixture.programs).some(s=>!projectFileMatches('testdata/'+s.file,s.sha256)) ||
    fixture.captures.some(s=>!projectFileMatches('testdata/'+s.file,s.packed_sha256))) return
  const {runtime_sha256,...observations}=report
  // Pins each version's exact plot values, line colors, matched bars and exclusions.
  if (sha256(JSON.stringify(observations))==='e4e687527989b77cd3cd0253d750fa33f6ffa4d538c9612d985eef9b2afb9547')
    return new Set(fixture.colors)
}
function taiwanTrueRangeEvidence(hash) {
  const file=new URL('pine-taiwan-true-range.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  const fixture=readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/pine-tv-taiwan-true-range-20261126.json','eeed26afb13ccda47abf34f9ba7a70d01cc7213f3df2503d9b926cacaf508b05')
  if(!fixture || !/^[a-f0-9]{64}$/.test(report.runtime_sha256) || hash && hash!==report.runtime_sha256)return false
  const sources=[...Object.values(fixture.programs),...Object.values(fixture.conditionalPrograms),
    ...Object.values(fixture.diagnostics),...Object.values(fixture.site)]
  const captures=[...fixture.captures,...fixture.conditionalCaptures,...fixture.repeats]
  if(sources.some(p=>!projectFileMatches('testdata/'+p.file,p.sha256)) ||
    captures.some(c=>!projectFileMatches('testdata/'+c.file,c.packed_sha256)))return false
  if(report.cases?.length!==100 || report.diagnostics?.length!==2 || Object.values(report.summary??{}).length!==2 ||
    ['native','site'].some(k=>report.summary[k]?.models!==100 || report.summary[k].differences!==0 ||
      report.cases.some(c=>!c[k]?.totals?.compared || c[k].totals.differences)) ||
    report.diagnostics.some(d=>d.status!=='diagnostic' || !d.message?.endsWith(fixture.diagnostics[d.tag]?.message)))return false
  const {runtime_sha256,...observations}=report
  return sha256(JSON.stringify(observations))==='778fad600dcf2d7eca046dddc1d4147ac48371069a300af60ee238e03c484d85' &&
    projectFileMatches('testdata/pine-site-taiwan-true-range-20261126-before.json.gz','e080f4752f39406348539e656628672f9fe7a21d9584db1c1742edbf9104c97b')
}

function taiwanTimeframeFlagEvidence(hash) {
  const file = new URL('pine-taiwan-timeframe-flags.json',parityDirectory)
  if(!existsSync(file)) return false
  const report = JSON.parse(readFileSync(file,'utf8'))
  const fixture = readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/pine-tv-taiwan-timeframe-flags-20261126.json','4c8f70f0809b538f6cc2c4e05456c2dfb4b595cec63e2c4b73f6ae16dc4d81d2')
  if(!fixture || !/^[0-9a-f]{64}$/.test(report.runtime_sha256) || hash && report.runtime_sha256!==hash ||
    report.cases?.length!==78 || report.diagnostic?.status!=='diagnostic' ||
    !report.diagnostic.message?.endsWith(fixture.diagnostic.message))return false
  const sources = [...Object.values(fixture.programs),...Object.values(fixture.earlyPrograms),fixture.diagnostic,
    fixture.peerInputs,fixture.recent.peerBaseline]
  const archives = [...fixture.captures,...fixture.earlyCaptures,...fixture.repeats,...Object.values(fixture.peerClocks),
    fixture.recent,fixture.recent.baseline]
  if(!taiwanStockAndETFInputsMatch(report,fixture) || sources.some(s=>!projectFileMatches('testdata/'+s.file,s.sha256)) ||
    archives.some(s=>!projectFileMatches('testdata/'+s.file,s.packed_sha256)))return false
  const {runtime_sha256,...observations}=report
  // Includes each version's matched cells, first valid timestamp, exclusions and repeat exports.
  return sha256(JSON.stringify(observations))==='2fef862c4fe06b79ba1d226a3def2ddde6dc9dfc0fb6beb9696e64f497cf6652' &&
    projectFileMatches('testdata/pine-site-taiwan-timeframe-flags-20261126-before.json.gz','7d03f057c8eb86390a348ed0c0761d25ea535e05f2aacb4377f1b80ea47c09c6')
}
const calendarParts = ['year','month','weekofyear','dayofmonth','dayofweek','hour','minute','second']

function taiwanWeekdayEvidence(hash, peer=false) {
  const group = peer ? 'peer-calendar' : 'weekdays'
  const file = new URL('pine-taiwan-'+group+'.json',parityDirectory)
  if (!existsSync(file)) return false
  const report = JSON.parse(readFileSync(file,'utf8'))
  const fixture = readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/pine-tv-taiwan-'+group+'-20261126.json',peer
      ? '11fc2aaf3ee868e9833d6a956082c0a00ad8d6d4fede0f44b21f48b0a125e856'
      : 'e2fc8e84183b71fbdf4db332ef86bdebbf117103ff3bfac8aeb51ca5637cb211')
  if (!fixture || !/^[a-f0-9]{64}$/.test(report.runtime_sha256) || hash && hash !== report.runtime_sha256 ||
    report.cutoff !== fixture.cutoff || report.cases?.length !== (peer?60:81)) return false
  const read = name => {
    const url = new URL('../'+name,parityDirectory)
    return existsSync(url) ? readFileSync(url) : undefined
  }
  const matches = (name,digest) => {
    const raw = read(name)
    return raw && sha256(raw) === digest
  }
  const site = {stock:'testdata/pine-site-taiwan-corporate-calendar-20261124.json.gz',
    etf:'testdata/pine-site-taiwan-halts-20261124.json.gz',calendar:'testdata/pine-site-calendar-multiples-20261124.json',
    splits:'internal/httpapi/pine_split_notices.json'}
  if (Object.entries(site).some(([key,name]) => report.site_sha256?.[key] !== fixture.site[key] || !matches(name,fixture.site[key])) ||
    Object.values(fixture.programs).some(p => !matches('testdata/'+p.file,p.sha256)) ||
    [...fixture.captures,...(fixture.repeats??[]),...Object.values(fixture.peerClocks??{})].some(c => !matches('testdata/'+c.file,c.packed_sha256))) return false
  if (peer && [fixture.chartInputs,fixture.peerInputs].some(ref => !matches('testdata/'+ref.file,ref.sha256))) return false
  const prior = read('testdata/pine-site-taiwan-'+group+'-20261126-before.json.gz')
  const priorHash = peer ? 'd3ca9a5116ec99ffa975a8ed9a026e57e467db34a13436edf7f86c8c912c9286' : 'b8f7c9045c9263f244792b36dcab2ea77d81c397fee9495f081b0cc34637021b'
  if (!prior || sha256(prior) !== priorHash) return false
  const before = JSON.parse(gunzipSync(prior))
  if (JSON.stringify(report.inputs) !== JSON.stringify(before.inputs) ||
      JSON.stringify(report.peerInputs) !== JSON.stringify(before.peerInputs) ||
      JSON.stringify(report.repeats) !== JSON.stringify(before.repeats)) return false
  return before.cases.every(sample => {
    const result = report.cases.find(r => r.id === sample.id && r.timeframe === sample.timeframe &&
      r.capture === sample.capture && r.version === sample.version)
    return ['native','site'].every(lane => {
      const run = result?.[lane]
      const columns = Object.keys(sample[lane].checks)
      if (run?.status !== 'model' || Object.keys(run.checks??{}).length !== columns.length) return false
      if (JSON.stringify(run.excluded) !== JSON.stringify(sample[lane].excluded)) return false
      return columns.every(name => {
        const check = run.checks[name], reference = sample[lane].checks[name]
        return check?.differences === 0 && check.compared === reference.compared &&
          check.missing === reference.missing && check.firstValid === reference.firstValid
      })
    })
  })
}

function taiwanPriceSourceEvidence(hash,versionFilter) {
  const reportFile=new URL('pine-taiwan-price-sources.json',parityDirectory)
  if(!existsSync(reportFile))return false
  const report=JSON.parse(readFileSync(reportFile,'utf8'))
  const fixture=readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/pine-tv-taiwan-price-sources-20261126.json','3cc00adf045040ac92f8abbc67cbf12ccd11e4cbfd57313edf58694d35876910')
  const versions=versionFilter?[versionFilter]:[1,2,3,4,5,6]
  if(!fixture||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash||
    report.cutoff!==fixture.cutoff||report.cases?.filter(c=>versions.includes(c.version)).length!==9*versions.length||
    !versionFilter&&report.repeats?.length!==fixture.preliminary.length)return false
  const matches=(name,digest)=>{
    const file=new URL('../'+name,parityDirectory)
    return existsSync(file)&&sha256(readFileSync(file))===digest
  }
  const site={stock:'testdata/pine-site-taiwan-corporate-calendar-20261124.json.gz',etf:'testdata/pine-site-taiwan-halts-20261124.json.gz',
    calendar:'testdata/pine-site-calendar-multiples-20261124.json',splits:'internal/httpapi/pine_split_notices.json'}
  if(Object.entries(site).some(([name,file])=>report.site_sha256?.[name]!==fixture.site[name]||!matches(file,fixture.site[name]))||
    versions.some(version=>!matches('testdata/'+fixture.programs[version].file,fixture.programs[version].sha256)))return false
  const archives=[...fixture.captures.flatMap(c=>[c.output,c.clock]),...fixture.preliminary]
  if(archives.some(a=>!matches('testdata/'+a.file,a.packed_sha256)))return false
  if(!versionFilter&&(report.repeats.reduce((sum,r)=>sum+r.outputValues,0)!==113088||fixture.preliminary.some(spec=>{
    const r=report.repeats.find(r=>r.file===spec.file)
    return !r||r.differentQuotes!==0||r.differences!==0||r.quotes<=0||r.outputValues!==r.quotes*spec.columns.length
  })))return false
  const siteRows={'1D':[297,296],'1W':[259,258],'1M':[59,58],60:[58,48],30:[112,98],15:[207,189],10:[192,179],5:[112,99],1:[795,739]}
  return fixture.captures.every(({timeframe,output,clock})=>versions.every(version=>{
    const row=report.cases.find(c=>c.version===version&&c.timeframe===timeframe)
    const columns=fixture.programs[version].columns
    return ['native','site'].every(lane=>{
      const run=row?.[lane]
      if(run?.status!=='model'||Object.keys(run.checks??{}).length!==columns.length)return false
      return columns.every(column=>{
        const previous=column.endsWith('_prev'),check=run.checks[column]
        const expected=lane==='site'?siteRows[timeframe][Number(previous)]:output.rows-Number(previous&&clock.first===output.first)
        return check?.compared===expected&&check.differences===0&&check.missing===0
      })
    })
  }))
}

function taiwanClockCompositionEvidence(hash) {
  const file=new URL('pine-taiwan-clock-composition.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  const fixture=readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/pine-tv-taiwan-clock-boundaries-20261126-composition.json','4903dfc075ef9f189b734225130a12c6e79f31943dcdd55f74a53cabf4bca90e')
  if(!fixture||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash||
     report.cutoff!==fixture.cutoff||report.cases?.length!==7||report.diagnostics?.length!==3)return false
  const bytes=name=>{const file=new URL('../'+name,parityDirectory);return existsSync(file)?readFileSync(file):undefined}
  const matches=(name,hash)=>{const raw=bytes(name);return !!raw&&sha256(raw)===hash}
  const inputs={etf:'testdata/pine-site-taiwan-halts-20261124.json.gz',
    stock:'testdata/pine-site-taiwan-corporate-calendar-20261124.json.gz',
    calendar:'testdata/pine-site-calendar-multiples-20261124.json',splits:'internal/httpapi/pine_split_notices.json'}
  if(Object.entries(inputs).some(([key,name])=>report.site_sha256?.[key]!==fixture.site[key]||!matches(name,fixture.site[key]))||
     Object.values(fixture.programs).some(p=>!matches('testdata/'+p.file,p.sha256)))return false
  const before=report.baseline,baselineHash='9f4e9929b46fc7bc2636b33557f98c073d3b639638f55a10659d90355efc1ca8'
  if(before?.file!=='pine-site-taiwan-clock-composition-20261126-before.json'||before.sha256!==baselineHash||
     !matches('testdata/'+before.file,baselineHash)||before.diagnosticsMatched!==0||
     before.summary?.native?.differences!==554||before.summary?.site?.differences!==554)return false
  const siteCounts=[203,44,10,203,44,10,198]
  if(!fixture.captures.every((spec,i)=>{
    const sample=report.cases[i],program=fixture.programs[spec.program],packed=bytes('testdata/'+spec.file)
    if(!packed||sha256(packed)!==spec.packed_sha256||sha256(gunzipSync(packed))!==spec.csv_sha256||
       sample?.id!==spec.id||sample.version!==program.version||sample.timeframe!==spec.timeframe||
       sample.nativeRows!==spec.rows||sample.chartRows!==spec.quotes||sample.siteInput?.matched!==siteCounts[i]||
       sample.siteInput.different!==spec.rows-siteCounts[i]||sample.siteInput.unavailable!==0)return false
    const columns=(program.frames??fixture.frames).flatMap(tf=>(program.chartOffsets??fixture.chartOffsets)
      .flatMap(cb=>program.timeframeOffsets.flatMap(tb=>['time','time_close'].map(field=>[tf,cb,tb,field].join('/')))))
    return [['native',spec.rows],['site',siteCounts[i]]].every(([lane,count])=>{
      const run=sample[lane]
      return run?.status==='model'&&Object.keys(run.checks??{}).length===columns.length&&
        columns.every(column=>run.checks[column]?.compared===count&&run.checks[column].missing===0&&run.checks[column].differences===0)&&
        run.totals?.compared===columns.length*count&&run.totals.differences===0&&run.totals.missing===0
    })
  }))return false
  return [['native',193380],['site',191400]].every(([lane,count])=>report.summary?.[lane]?.models===7&&
    report.summary[lane].compared===count&&report.summary[lane].differences===0&&report.summary[lane].missing===0)&&
    fixture.diagnostics.every((expected,i)=>{
      const got=report.diagnostics[i]
      return got?.program===expected.program&&got.expected===expected.message&&got.status==='diagnostic'&&got.matched&&
        got.message===`第 ${expected.line} 行，第 ${expected.column} 欄：${expected.message}`
    })
}

function taiwanTickerEvidence(hash,kind) {
  const file=new URL('pine-taiwan-ticker-'+kind+'.json',parityDirectory)
  const source=name=>new URL('../testdata/'+name,parityDirectory)
  const reference=source('pine-tv-taiwan-ticker-'+kind+'-20261126.json')
  const before=source('pine-site-taiwan-ticker-'+kind+'-20261126-before.json')
  if(![file,reference,before].every(existsSync))return false
  const report=JSON.parse(readFileSync(file,'utf8')), raw=readFileSync(reference), previous=readFileSync(before)
  const stockOptions=kind==='stock-options'
  const pinned=stockOptions?'bca09b38e26a43c741f8483bbdaf975fae507d93e555404f62b0012e390d1ff9':
    'e66d9e46276f9354523ea8a3429d680f0d88f53c62c0ea2a52ada8c60fd02ce1'
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash ||
     report.fixture_sha256!==pinned||sha256(raw)!==pinned||report.baseline?.sha256!==sha256(previous))return false
  const baseline=report.baseline.summary
  if(stockOptions?baseline?.models!==5||baseline?.diagnosticsEqual!==4||baseline?.quotesCompared!==2145:
     baseline?.quoteDifferences!==390||baseline?.idDifferences!==48)return false
  const fixture=JSON.parse(raw)
  if(fixture.control){
    const control=source(fixture.control.file)
    if(!existsSync(control)||sha256(readFileSync(control))!==fixture.control.sha256)return false
  }
  const inputs={etf:source('pine-site-taiwan-halts-20261124.json.gz'),
    stock:source('pine-site-taiwan-corporate-calendar-20261124.json.gz'),
    calendar:source('pine-site-calendar-multiples-20261124.json'),
    splits:new URL('../internal/httpapi/pine_split_notices.json',parityDirectory)}
  if(Object.entries(inputs).some(([key,input])=>!existsSync(input)||
     report.site_sha256?.[key]!==fixture.site[key]||sha256(readFileSync(input))!==fixture.site[key]))return false
  const exactProgram=spec=>existsSync(source(spec.program.file))&&sha256(readFileSync(source(spec.program.file)))===spec.program.sha256
  if(report.captures?.length!==fixture.captures.length||report.diagnostics?.length!==fixture.diagnostics.length||report.input?.chart?.matched!==11 ||
     report.input?.haDay?.verifiedInputRows!==10||report.input?.haWeek?.verifiedInputRows!==8)return false
  const counts={named:509,ids:77,pass:653,guards:77}
  for(const [i,spec] of fixture.captures.entries()){
    const archived=source(spec.file), sample=report.captures[i]
    if(!exactProgram(spec)||!existsSync(archived))return false
    const packed=readFileSync(archived)
    const compared=stockOptions?(spec.id.startsWith('options-')?781:429):counts[spec.id.split('-')[0]]
    if(sha256(packed)!==spec.packed_sha256||sha256(gunzipSync(packed))!==spec.csv_sha256 ||
       sample.id!==spec.id||sample.version!==spec.program.version||sample.status!=='model'||
       sample.totals?.compared!==compared||sample.totals.differences!==0 ||
       sample.idsCompared!==spec.program.ids.length||sample.idsEqual!==sample.idsCompared||
       spec.program.ids.some(key=>!sample.ids?.[key]?.matched||sample.ids[key].actual!==sample.ids[key].expected))return false
    if(spec.id.startsWith('guards')&&sample.ids.guard.actual!=='na,na')return false
  }
  return fixture.diagnostics.every((spec,i)=>{
    const actual=report.diagnostics[i]
    if(!exactProgram(spec)||actual.id!==spec.id||actual.status!=='diagnostic'||actual.expected!==spec.message||
       actual.attempts!==spec.attempts||actual.phase!==spec.phase)return false
    if(spec.repeatMessages){
      const observed=[spec.message,...spec.repeatMessages]
      return !actual.matched&&actual.pending===spec.pending&&actual.matchedObservations===1&&
        JSON.stringify(actual.observed)===JSON.stringify(observed)&&observed.includes(actual.message)
    }
    return actual.matched?actual.message===spec.message:!!spec.pending&&actual.pending===spec.pending
  })
}

function taiwanCorporateCalendarEvidence(hash) {
  const reportFile=new URL('pine-taiwan-corporate-calendar.json',parityDirectory)
  const files={
    fixture_sha256:'testdata/pine-tv-taiwan-corporate-calendar-20261124.json',
    site_sha256:'testdata/pine-site-taiwan-corporate-calendar-20261124.json.gz',
    calendar_sha256:'testdata/pine-site-calendar-multiples-20261124.json',
    split_sha256:'internal/httpapi/pine_split_notices.json',
    registry_sha256:'internal/httpapi/pine_twse_etf_splits.json',
    dividend_notices_sha256:'internal/httpapi/pine_twse_dividend_notices.json',
    dividend_revisions_sha256:'internal/httpapi/pine_dividend_revisions.json',
    dividend_precision_sha256:'testdata/pine-tv-taiwan-dividend-precision-20261126.json',
    dividend_api_sha256:'testdata/pine-site-taiwan-dividend-precision-api-20261126.json',
    dividend_history_sha256:'testdata/pine-tv-taiwan-dividend-history-20261126.json',
    dividend_volume_api_sha256:'testdata/pine-site-taiwan-dividend-history-volume-api-20261126.json',
    twse_block_history_sha256:'internal/httpapi/pine_twse_block_history.json',
    official_block_sha256:'testdata/pine-official-twse-block-history-202108-202111.json.gz',
  }
  if(!existsSync(reportFile))return false
  const report=JSON.parse(readFileSync(reportFile,'utf8'))
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256) || hash && report.runtime_sha256!==hash ||
    report.fixture_sha256!=='b45254ba86bddbb7725e36a13fd799616039dc81f9f8146c4e6e87eb19fdd951' ||
    report.dividend_precision_sha256!=='f97a72c4e72c0528f210d4d960624951ed8a28c9068939cc58847fb71917ef57' ||
    report.dividend_history_sha256!=='ccd8ebae36291ba0740e187dfb44060f5e25f81ca0a8aa1d13f57d8db221fd38' ||
    report.restoredVolumeDays!==65 ||
    Object.entries(files).some(([key,path])=>{
      const file=new URL('../'+path,parityDirectory)
      return !existsSync(file) || sha256(readFileSync(file))!==report[key]
    }))return false
  const fixture=JSON.parse(readFileSync(new URL('../'+files.fixture_sha256,parityDirectory),'utf8'))
  const history=JSON.parse(readFileSync(new URL('../'+files.dividend_history_sha256,parityDirectory),'utf8'))
  const latest={
    volume_api_sha256:'pine-site-taiwan-dividend-history-20261123-to-26-api.json',
    prices_db_sha256:'pine-site-taiwan-dividend-history-20261123-to-26-db.json',
    events_db_sha256:'pine-site-taiwan-dividend-history-events-through-20261126.json.gz',
    official_block_sha256:'pine-official-twse-block-history-20261126.json.gz',
  }
  if(report.latestInputs?.cutoff!=='2026-11-26'||Object.entries(latest).some(([key,name])=>{
    const file=new URL('../testdata/'+name,parityDirectory)
    return !existsSync(file)||sha256(readFileSync(file))!==report.latestInputs[key]
  }))return false
  const beforeFile=new URL('../testdata/pine-site-taiwan-dividend-history-20261126-before.json.gz',parityDirectory)
  if(!existsSync(beforeFile)||sha256(gunzipSync(readFileSync(beforeFile)))!=='93c97a1ea12571c1e7e22285ce6c2b4dfc27a1b9c4d3c620ddceadd8817e77de')return false
  const latestBefore=new URL('../testdata/pine-site-taiwan-dividend-history-through-20261126-before.json.gz',parityDirectory)
  if(!existsSync(latestBefore)||sha256(gunzipSync(readFileSync(latestBefore)))!=='d71a02feed1334e1b144d533463b54e59e5b67832c8df760e0d096b8ab9d6539')return false
  for(const spec of [...Object.values(history.captures),history.earlierDaily,history.firstMonth,history.monthLimits,history.datedDaily,history.firstWeekly]){
    const file=new URL('../testdata/'+spec.file,parityDirectory)
    if(!existsSync(file)||sha256(gunzipSync(readFileSync(file)))!==spec.csv_sha256)return false
    for(const program of Object.values(spec.sources??history.sources)){
      const source=new URL('../testdata/'+program.file,parityDirectory)
      if(!existsSync(source)||sha256(readFileSync(source))!==program.sha256)return false
    }
  }
  const expectedCases=new Map([
    ...[4,5,6].flatMap(v=>[['v'+v+'-1D',[13390,7758]],['v'+v+'-1W',[3540,1644]],['v'+v+'-1M',[850,384]]]),
    ['v6-earlier',[14570,7758]],['v6-dated',[20544,8931]],['v6-first-week',[3540,1644]],['v6-repeat-1M',[850,384]],
    ['v5-limited',[448,384]],['v6-limited',[448,384]],['v6-limit-63',[441,378]],['v6-limit-70',[490,0]],
  ])
  if(report.dividendHistory?.length!==expectedCases.size)return false
  for(const result of report.dividendHistory){
    const counts=expectedCases.get(result.id)
    if(!counts || result.version!==Number(result.id[1]))return false
    expectedCases.delete(result.id)
    for(const [i,lane] of ['native','site'].entries()){
      const checks=Object.entries(result[lane])
      if(checks.some(([name,c])=>c.differences!==0 || c.compared<=0 || c.missing>c.compared || (lane==='site'&&name.startsWith('net'))) ||
         checks.reduce((sum,[,c])=>sum+c.compared,0)!==counts[i] || result[lane+'Totals'].compared!==counts[i])return false
    }
    if((counts[1]===0)!==Boolean(result.siteUnavailable)||result.unpaired?.different!==0)return false
    const paired={'v6-earlier':1339,'v6-first-week':354,'v6-repeat-1M':354}[result.id]
    if(paired && (result.sameSource?.paired!==paired || result.sameSource.changedInputs.length!==0 ||
       Object.values(result.sameSource.checks).length!==10 ||
       Object.values(result.sameSource.checks).some(c=>c.differences!==0||c.compared!==paired)))return false
  }
  const precision=JSON.parse(readFileSync(new URL('../'+files.dividend_precision_sha256,parityDirectory),'utf8'))
  const csv=new URL('../testdata/'+precision.file,parityDirectory)
  if(!existsSync(csv) || sha256(gunzipSync(readFileSync(csv)))!==precision.csv_sha256 || report.dividendPrecision?.length!==3)return false
  for(const [i,version] of [4,5,6].entries()){
    const source=precision.sources[version], file=new URL('../testdata/'+source.file,parityDirectory)
    const result=report.dividendPrecision[i]
    if(!existsSync(file) || sha256(readFileSync(file))!==source.sha256 || result.version!==version || result.rows!==445 ||
       result.unpaired?.length!==0)return false
    for(const field of ['event','carry','fraction','volume','close_time']){
      const check=result.checks?.['DP'+version+'_'+field]
      if(check?.compared!==445 || check.differences!==0 || check.missing!==(['event','fraction'].includes(field)?438:0))return false
    }
  }
  const columns=fixture.fields.flatMap(([name])=>fixture.axes.map(([axis])=>name+axis))
  const independent=columns.filter(name=>!/^[ET]N/.test(name))
  if(report.captures?.length!==16 || report.officialChecks?.length!==3 ||
    report.officialChecks.some(row=>!Number.isFinite(row.api) || row.api!==row.native || row.api===row.previous ||
      row.revision?.ex_date!==row.date || row.revision.published>=row.date) ||
    report.siteInputs?.filter(row=>row.independent===false).map(row=>row.name).join(',')!=='EN,TN' ||
    report.siteInputs.some(row=>row.independent && row.inputDifferences?.length!==0))return false
  let replayCount=0, siteCount=0, splitCount=0
  for(const [i,spec] of fixture.captures.entries()){
    const {id,rows,unpairedOHLCV,captured,site}=report.captures[i]
    if(id!==spec.id || rows!==spec.rows || captured.status!=='model' || site.status!=='model' ||
       captured.checkedBars!==rows-(unpairedOHLCV??0) || site.checkedBars<=0 || site.checkedBars>captured.checkedBars ||
       Object.keys(captured.checks).length!==columns.length || Object.keys(site.checks).length!==independent.length ||
       captured.pending.length!==0)return false
    for(const name of columns){
      const check=captured.checks[name]
      if(check?.compared!==captured.checkedBars || check.differences!==0)return false
      replayCount+=check.compared
    }
    for(const name of independent){
      const check=site.checks[name]
      if(check?.compared!==site.checkedBars || check.differences!==0)return false
      siteCount+=check.compared
      if(/^[EFM]S[ND]/.test(name))splitCount+=check.compared
    }
  }
  return replayCount===1319600 && siteCount===290656 && splitCount===217992
}

function taiwanHaltEvidence(hash) {
  const reportFile=new URL('pine-taiwan-halts.json',parityDirectory)
  const fixtureFile=new URL('../testdata/pine-tv-taiwan-halts-20261124.json',parityDirectory)
  if(!existsSync(reportFile)||!existsSync(fixtureFile))return false
  const report=JSON.parse(readFileSync(reportFile,'utf8')), raw=readFileSync(fixtureFile)
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256||
    report.fixture_sha256!=='44a3a3df804137e07fcbdf0a89a787ebe1ff7f8210a54aea1d3888ab9b64f81d'||
    report.fixture_sha256!==sha256(raw)||report.captures?.length!==22)return false
  const inputs={etf:'testdata/pine-site-taiwan-halts-20261124.json.gz',
    stock:'testdata/pine-site-taiwan-corporate-calendar-20261124.json.gz',
    calendar:'testdata/pine-site-calendar-multiples-20261124.json',splits:'internal/httpapi/pine_split_notices.json'}
  for(const [key,path] of Object.entries(inputs)){
    const file=new URL('../'+path,parityDirectory)
    if(!existsSync(file)||report.site_sha256?.[key]!==sha256(readFileSync(file)))return false
  }
  const fixture=JSON.parse(raw)
  const totals={replayed:{scalar:0,lower:0},site:{scalar:0,lower:0}}
  for(const [i,spec] of fixture.captures.entries()){
    const row=report.captures[i]
    if(row?.id!==spec.id||row.rows!==spec.rows)return false
    for(const [name,lane] of Object.entries(totals)){
      const replay=row[name]
      if(name==='site'&&['00662-60-v6','00662-5-v6'].includes(row.id)){
        if(replay?.status!=='unavailable')return false
        continue
      }
      if(replay?.status!=='model'||replay.checkedBars<1)return false
      for(const group of ['scalar','lower']){
        const check=replay.totals?.[group]
        if(check?.differences!==0||!Number.isInteger(check.compared))return false
        lane[group]+=check.compared
      }
      if(name==='replayed'&&replay.totals.scalar.compared!==replay.checkedBars*fixture.sources[spec.version].columns.length)return false
    }
  }
  if(report.suspensionWeeks?.length!==2||report.suspensionWeeks.some(({native,site,time,closeTime})=>
    native?.time!==time||site?.time!==time||native?.closeTime!==closeTime||site?.closeTime!==closeTime))return false
  return totals.replayed.scalar===462816&&totals.replayed.lower===7662&&totals.site.scalar===191160&&totals.site.lower===1057
}

function taiwanPriceGridEvidence(hash) {
  const file=new URL('pine-taiwan-price-grid.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256||report.cutoff!=='2026-11-24')return false
  const inputs=[
    ['pine-tv-taiwan-price-grid-20261124.json',report.manifest_sha256,'f7e81bde935493b043786ca47240cad03e3fd764860033d39dbeeff3a9c254b4'],
    ['pine-site-taiwan-price-grid-20261124.json.gz',report.site_sha256,'a83923ab5d85d96b18d7011d92d60b37c4a20f52074f2e843a970885cc413d4d'],
    ['pine-site-calendar-multiples-20261124.json',report.calendar_sha256,'2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
  ]
  for(const [name,observed,pinned] of inputs){
    const source=new URL('../testdata/'+name,parityDirectory)
    if(observed!==pinned||!existsSync(source)||sha256(readFileSync(source))!==pinned)return false
  }
  const fixture=JSON.parse(readFileSync(new URL('../testdata/'+inputs[0][0],parityDirectory),'utf8'))
  if(report.cases?.length!==fixture.captures.length||report.metadata?.totals?.compared!==135||
    report.metadata.totals.differences!==0||Object.keys(report.metadata.crossings??{}).length!==10)return false
  let native=0,site=0
  for(const [i,spec] of fixture.captures.entries()){
    const row=report.cases[i], a=row?.native, b=row?.independent
    if(row?.id!==spec.id||row?.version!==spec.version||row?.timeframe!==spec.timeframe||
      a?.status!=='model'||a.totals?.differences!==0||!(a.totals.compared>0))return false
    native+=a.totals.compared
    if(spec.kind==='slippage'&&a.trades!==6)return false
    if(spec.timeframe==='60'&&!b)continue
    if(b?.status!=='model'||!(b.totals?.compared>0)||
      b.totals.differences!==(spec.id==='slippage-0050-1D-v6'?21:0))return false
    site+=b.totals.compared
  }
  return native===125813&&site===98023
}

function taiwanAssignmentEvidence(hash,typed=false) {
  const file=new URL(typed?'pine-taiwan-typed-assignments.json':'pine-taiwan-assignments.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!report.passed||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256)return false
  const date='20261127'+(typed?'-typed':'')
  const fixture=readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/pine-tv-taiwan-assignments-'+date+'.json',typed?'975ca5fb496891ad371b11ee4e8b6f8bd434b53455f50ff4f570681e6efdbd52':'f228ed31b69b628c8e60bee95209995b4b7305865d7605c1a9720b1e54150dc9')
  if(!fixture||report.cases?.length!==fixture.captures.length)return false
  const verified=verifiedTaiwanReplayInput, same=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
  const diagnostics=[...fixture.diagnostics]
  if(fixture.legacy_diagnostics){
    const ref=fixture.legacy_diagnostics,bytes=verified(ref.file,ref.sha256)
    if(!bytes)return false
    diagnostics.push(...JSON.parse(bytes).diagnostics)
  }
  if(report.diagnostics?.length!==diagnostics.length)return false
  const site=verified(fixture.site.file,fixture.site.sha256)
  if(!same(report.site,fixture.site)||!site||!Object.values(JSON.parse(site).site).every(ref=>verified(ref.file,ref.sha256)))return false
  const prior=verified('pine-site-taiwan-assignments-'+date+'-before.json.gz',typed?'82610efcddd7f0c5d1c1a8951b5ba255a6f2272265aabe5ece5d4eee93a5f6eb':'8a7d40a15c0603efb685d36191a148d8509f90190d3d1520564a8ecdcdd1c9b0')
  if(!prior)return false
  const baseline=JSON.parse(gunzipSync(prior))
  if(baseline.fixture_sha256!==report.fixture_sha256)return false
  for(const [i,ref] of fixture.captures.entries()){
    const row=report.cases[i],raw=verified(ref.file,ref.packed_sha256)
    if(row?.program!==ref.program||row.timeframe!==ref.timeframe||row.version!==ref.version||!verified(ref.program,ref.source_sha256)||
      !raw||sha256(gunzipSync(raw))!==ref.csv_sha256)return false
    if(ref.first_export){
      const first=ref.first_export,original=verified(first.file,first.packed_sha256)
      if(!original||sha256(gunzipSync(original))!==first.csv_sha256||
        !same(row.firstExport,{file:first.file,bars:ref.rows,values:ref.rows*ref.columns.length}))return false
    }
    for(const lane of ['native','independent']){
      const run=row[lane],old=baseline.cases[i][lane]
      if(run?.status!=='model'||!same(Object.keys(run.checks??{}),ref.columns)||!same(run.excluded,old.excluded)||
        !same(run.directions,old.directions)||!same(run.totals,{...old.totals,differences:0}))return false
      if(ref.kind==='quantity'&&(!(run.fractionalQuantities>0)||run.fractionalQuantities!==old.fractionalQuantities))return false
      for(const key of ref.columns){
        const value=run.checks[key],before=old.checks[key]
        if(value?.differences!==0||value.compared!==before.compared||value.missing!==before.missing||value.firstValid!==before.firstValid)return false
      }
    }
  }
  for(const [i,ref] of diagnostics.entries()){
    const row=report.diagnostics[i]
    if(ref.chart_export){
      const original=verified(ref.chart_export.file,ref.chart_export.packed_sha256)
      if(!original||sha256(gunzipSync(original))!==ref.chart_export.csv_sha256)return false
    }
    if(!verified(ref.program,ref.source_sha256)||row?.program!==ref.program||row.timeframe!==ref.timeframe||
       row.status!=='diagnostic'||row.prepared!==false||row.matched!==true)return false
    if(ref.location_observed===false){
      if(row.message?.replace(/^第 \d+ 行，第 \d+ 欄：/,'')!==ref.message)return false
    }else if(row.message!=='第 '+ref.line+' 行，第 '+ref.column+' 欄：'+ref.message)return false
  }
  return ['native','independent'].every(lane=>same(report.totals?.[lane],{...baseline.totals[lane],differences:0}))
}

const taiwanStrategyCaptures={
  account:['1754e67381effcb20ed3e65ea040f237c7b816a2c386beebf5504ef2bc6bf63a','d5743e21fd7a59d959223a7c1d3c48537b9880bbd50f81d5fbbc839d24bda3f1'],
  fees:['ca3f03eeac31688c0aae9d4d314329b17a53802fffbf6127bf50ebbbd9ed00b1','ad60270759cce649ff47e3b94621ae2bd3926dc6eac9a4d4eef592288cf9c641'],
  positions:['94c2daecc46104079f0a777793c864e5c4b86dd9af3b4a678ce03fd602d80cc5','e1e4f68e8b676208db409b712a80a3764f8e3974a00b09691fa29f9fb0ba4ae6'],
  sizing:['a9eb07d5306d86e98f6e1dbfa89a560365184e18f6ce85d1b7f1d3cc0142b8ae','a0ca4bfcfea43ec42e80666552ea4cb67bb270934c404b3dfe4180b13d2054f7'],
}
const strategyPositionFields=['strategy.max_contracts_held_long','strategy.max_contracts_held_short','strategy.max_contracts_held_all','strategy.position_entry_name']
const quantityConstants=['strategy.fixed','strategy.cash','strategy.percent_of_equity']
const commissionConstants=['strategy.commission.cash_per_contract','strategy.commission.cash_per_order','strategy.commission.percent']
function taiwanStrategyAccountEvidence(hash,group='account') {
  const [fixtureHash,baselineHash]=taiwanStrategyCaptures[group]
  const file=new URL('pine-taiwan-strategy-'+group+'.json',parityDirectory)
  if(!existsSync(file))return
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!report.passed||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256)return
  const fixture=readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/pine-tv-taiwan-strategy-'+group+'-20261127.json',fixtureHash)
  if(!fixture||report.cases?.length!==fixture.captures.length)return
  const verified=verifiedTaiwanReplayInput,same=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
  const csvMatches=ref=>{
    const packed=verified(ref.file,ref.packed_sha256)
    return !!packed&&sha256(gunzipSync(packed))===ref.csv_sha256
  }
  const site=verified(fixture.site.file,fixture.site.sha256)
  if(!same(report.site,fixture.site)||!site||!Object.values(JSON.parse(site).site).every(ref=>verified(ref.file,ref.sha256)))return
  const before=verified('pine-site-taiwan-strategy-'+group+'-20261127-before.json.gz',baselineHash)
  if(!before)return
  const prior=JSON.parse(gunzipSync(before))
  if(prior.fixture_sha256!==report.fixture_sha256)return
  const totalsMatch=(now,old)=>now?.differences===0&&same(now,{...old,differences:0})
  // All position probes have the same native ledger. Older engines rejected several
  // programs, so their chart comparison counts must come from the pinned exports.
  const positions=group==='positions'
  const expectedTotals=(compared)=>({compared,missing:0,differences:0})
  if(positions&&fixture.captures.some(ref=>ref.trades.csv_sha256!==fixture.captures[0].trades.csv_sha256))return
  for(const lane of ['native','independent']){
    const expected=positions?{
      totals:expectedTotals(fixture.captures.reduce((sum,ref)=>sum+ref.rows*ref.columns.length,0)),
      ledger:expectedTotals(prior.cases[0][lane].ledger.compared*fixture.captures.length),
    }:prior.totals[lane]
    for(const type of ['totals','ledger'])
      if(!totalsMatch(report.totals?.[lane]?.[type],expected[type]))return
  }
  const fields={account:new Set(),returns:new Set()}
  for(const [i,ref] of fixture.captures.entries()){
    const row=report.cases[i]
    if(ref.rows!==report.bars||ref.first!==report.first||ref.last!==report.last||row?.program!==ref.program||
       row.kind!==ref.kind||row.version!==ref.version||!verified(ref.program,ref.source_sha256)||!csvMatches(ref)||!csvMatches(ref.trades)||
       ref.repeat&&(!csvMatches(ref.repeat)||ref.repeat.csv_sha256!==ref.csv_sha256)||
       ref.trades.repeat&&(!csvMatches(ref.trades.repeat)||ref.trades.repeat.csv_sha256!==ref.trades.csv_sha256))return
    for(const lane of ['native','independent']){
      const run=row[lane]
      if(group==='sizing'&&!same(run?.seriesTitles,ref.columns))return
      const columns=ref.columns.map((title,i)=>{
        const occurrence=ref.columns.slice(0,i).filter(previous=>title===previous).length+1
        return occurrence===1?title:title+'#'+occurrence
      })
      const old=positions?{
        totals:expectedTotals(ref.rows*columns.length),
        checks:Object.fromEntries(columns.map(key=>[key,{...expectedTotals(ref.rows),firstValid:ref.first}])),
        ledger:prior.cases[0][lane].ledger,
        tradeChecks:prior.cases[0][lane].tradeChecks,
      }:prior.cases[i][lane]
      if(run?.status!=='model'||!same(Object.keys(run.checks??{}),columns)||
         !same(Object.keys(run.tradeChecks??{}),Object.keys(old.tradeChecks))||
         !totalsMatch(run.totals,old.totals)||!totalsMatch(run.ledger,old.ledger))return
      for(const section of ['checks','tradeChecks'])for(const [key,check] of Object.entries(run[section])){
        const {examples,...baseline}=old[section][key]
        if(!totalsMatch(check,baseline)||section==='checks'&&check.compared!==ref.rows)return
      }
    }
    if(group==='account')for(const key of ref.columns.slice(2))fields[ref.kind].add(key.replace(/^S_/,'strategy.'))
  }
  const diagnostics=[fixture.diagnostic,...fixture.field_diagnostics??[]].filter(Boolean)
  if(report.diagnostics?.length!==diagnostics.length)return
  for(const [i,ref] of diagnostics.entries()){
    const row=report.diagnostics[i]
    if(!verified(ref.program,ref.source_sha256)||row?.program!==ref.program||row.timeframe!==(ref.timeframe??fixture.timeframe)||
       row.status!=='diagnostic'||row.prepared!==false||row.matched!==true||
       (ref.firstOnly?row.message?.split('\n')[0]:row.message)!==ref.errors.map(e=>'第 '+e.line+' 行，第 '+e.column+' 欄：'+e.message).join('\n'))return
  }
  if(group==='sizing'){
    if(report.literalProbes?.length!==fixture.literal_probes.length)return
    for(const [i,ref] of fixture.literal_probes.entries()){
      const probe=report.literalProbes[i]
      if(probe?.program!==ref.program||probe.version!==ref.version||probe.time!==ref.time||!verified(ref.program,ref.source_sha256))return
      for(const lane of ['native','independent'])
        if(probe[lane]?.status!=='model'||probe[lane].matched!==true||!same(probe[lane].seriesTitles,ref.columns)||
           !same(probe[lane].values,ref.values))return
    }
  }
  return group==='account'?fields:true
}

const markerShapes=['arrowup','arrowdown','triangleup','triangledown','circle','diamond','flag','square','cross','xcross','labelup','labeldown']
const markerLocations=['absolute','abovebar','belowbar','bottom','top']
const markerConstants=new Set([...markerShapes.map(s=>'shape.'+s),...markerLocations.map(s=>'location.'+s)])
const selectorFixtures = {
  'field-selectors': ['0de8664535753c8db6fe4c8c7b77789270fac9e4ef39820ee7afebb8b4cf91a1'],
  'strategy-constants': ['efdcd70503c4c2137d815d078dd3b45a93d4acd8e7dfe9020fe79222e0bc449f','665b8b42379315b8a71b05cd7307bcd71d1bbe7dbeb73cf7392ac4199d2e9841'],
  'mixed-oca': ['f8630900e503784d15198be3f8483b555ef6a33c29d9c49930acc819f938e475','34d733f36225ac93944d76f78986f3a6e7da8f0edd590436e8e71f245034170d'],
  'volume-format': ['99db86ea560dde27c21b54b9475e4a881c42327b8c4dca415901f7da69e56ede'],
  'format-constants': ['7c49151a536fa3d4e2b9a8aaec351990f3244d279f4a1b96344004accd2f38ca','b389804a00285b8d50525a95ae40cb0b40103977cda63d6831684c30986892cd'],
  'quote-strings': ['2a247ec253d4572e20ae493a90bc60b2682d882fb57ef88c977c351b3dc64a1f'],
}
function taiwanFieldSelectorEvidence(hash, family='field-selectors', rendererHash, reportName='pine-taiwan-'+family+'.json', version) {
  const [fixtureHash,baselineHash] = selectorFixtures[family]
  const file = new URL(reportName, parityDirectory)
  if (!existsSync(file)) return
  const report = JSON.parse(readFileSync(file, 'utf8'))
  if (!report.passed || !/^[a-f0-9]{64}$/.test(report.runtime_sha256) || hash && hash !== report.runtime_sha256) return
  const fixture = readPinnedReportFixture({...report, fixture:'testdata/' + report.fixture},
    'testdata/pine-tv-taiwan-'+family+'-20261127.json', fixtureHash)
  if (!fixture || report.version!==version) return
  const captures=fixture.captures.map((ref,index)=>({ref,index})).filter(({ref})=>version===undefined || ref.version===version)
  if (!captures.length || report.cases?.length !== captures.length) return
  const verify = verifiedTaiwanReplayInput
  const reference = verify(fixture.inputReference.file, fixture.inputReference.sha256)
  if (!reference) return
  const {site, clock} = JSON.parse(reference)
  if (version===6 && (report.verificationStart!=='2021-01-01' ||
      clock.capture.first<Date.parse('2021-01-01T00:00:00+08:00') ||
      clock.capture.last>Date.parse(fixture.cutoff+'T23:59:59.999+08:00'))) return
  const siteBytes = verify(site.file, site.sha256)
  const matchesExport = ref => {
    const packed = verify(ref.file, ref.packed_sha256)
    return packed && sha256(gunzipSync(packed)) === ref.csv_sha256
  }
  if (!siteBytes || !Object.values(JSON.parse(siteBytes).site).every(ref => verify(ref.file, ref.sha256)) ||
      report.site?.file !== site.file || report.site.sha256 !== site.sha256 || !matchesExport(clock.capture)) return
  const proven = new Set()
  if (version===6 && family==='field-selectors') {
    const packed=verify('pine-site-taiwan-cross-market-fills-20261203-workspace.json.gz','6e155e6beb0a0ad6dd76c46d0014748415152c7b0ef37ea638d9affd63e4c8fa')
    if (!packed || captures.length!==1) return
    const {build,fieldSelectors:view}=JSON.parse(gunzipSync(packed)), {ref}=captures[0]
    if (build?.runtime_sha256!==report.runtime_sha256 || rendererHash && build?.renderer_sha256!==rendererHash ||
        view?.fixture!==report.fixture || view.fixture_sha256!==fixtureHash || view.program!==ref.program ||
        view.source_sha256!==ref.source_sha256 || view.csv_sha256!==ref.csv_sha256 || view.symbol!==fixture.symbol ||
        view.timeframe!==fixture.timeframe || view.analysisDate!==fixture.cutoff || view.time!==ref.last) return
    const compressed=verify(ref.file,ref.packed_sha256)
    if (!compressed) return
    const lines=gunzipSync(compressed).toString('utf8').trimEnd().split(/\r?\n/)
    const columns=['time','open','high','low','close',...ref.columns],last=lines.at(-1).split(',')
    if (lines[0]!==columns.join(',') || Number(last[0])*1000!==view.time || last.length!==columns.length) return
    const shown=ref.columns.flatMap((title,i)=>title==='Plot'?[]:[[title,Number(last[i+5])]])
    if (JSON.stringify(view.fields)!==JSON.stringify(shown)) return
  }
  let legend
  if (family === 'volume-format') {
    const file = new URL('pine-taiwan-volume-format-legend.json',parityDirectory)
    const before = verify('pine-site-taiwan-volume-format-20261127-before.json.gz','0fd4168e7f36c6996cbb37eec1f2bb2153cf0feaaf535bf4e88f85ab2f0fc5c2')
    if (!existsSync(file) || !before) return
    legend = JSON.parse(readFileSync(file,'utf8'))
    if (legend.runtime_sha256 !== report.runtime_sha256 || !/^[a-f0-9]{64}$/.test(legend.renderer_sha256) ||
        rendererHash && rendererHash !== legend.renderer_sha256 || legend.fixture_sha256 !== fixtureHash ||
        legend.cutoff !== fixture.cutoff || legend.cases?.length !== fixture.captures.length) return
    const peer = report.peer, native = fixture.peer
    if (!peer || !matchesExport(native) || !verify(native.program,native.source_sha256) ||
        !verify(native.siteAPI.file,native.siteAPI.sha256) || peer.siteAPI?.sha256 !== native.siteAPI.sha256 ||
        peer.program !== native.program || peer.symbol !== native.symbol || peer.bars !== native.rows-1 ||
        peer.first !== native.first || peer.last !== clock.capture.last || peer.afterCutoff?.[0]?.bar.time !== native.last ||
        peer.excluded?.length !== 6 || new Set(peer.excluded.map(b=>b.time)).size !== 6 ||
        peer.excluded.some(({time,native,site}) => time !== native?.time || time !== site?.time || native.volume === site.volume)) return
    for (const [lane,count] of [[peer.native,peer.bars],[peer.site,peer.bars-peer.excluded.length]]) {
      if (lane?.status!=='model' || lane.totals?.compared!==count*(native.columns.length-2) ||
          lane.totals.missing!==0 || lane.totals.differences!==0 || native.columns.slice(2).some(name =>
            lane.checks?.[name]?.compared!==count || lane.checks[name].differences!==0 || lane.checks[name].missing!==0)) return
    }
  }
  let prior
  if (baselineHash) {
    const before = verify('pine-site-taiwan-'+family+'-20261127-before.json.gz',baselineHash)
    if (!before) return
    prior = JSON.parse(gunzipSync(before))
    if (prior.fixture_sha256 !== report.fixture_sha256 || prior.cases?.length !== fixture.captures.length) return
  }
  for (const [position, {ref,index:i}] of captures.entries()) {
    const result = report.cases[position], titles = ref.columns.filter(title => title !== 'Plot')
    const formatConstants = family === 'format-constants'
    const strings = family === 'quote-strings' ? ref.strings : undefined
    const partialWindow = formatConstants || family === 'quote-strings'
    const first = partialWindow ? ref.first : clock.capture.first
    const bars = partialWindow ? ref.rows - 1 : clock.capture.rows
    if (result?.version !== ref.version || result.program !== ref.program || result.bars !== bars ||
        result.first !== first || result.last !== clock.capture.last || !verify(ref.program, ref.source_sha256) || !matchesExport(ref)) return
    if (partialWindow && (first < clock.capture.first || ref.last <= clock.capture.last)) return
    if (formatConstants && prior.cases[i].site?.titlesMatch !== (ref.version !== 4)) return
    if (family === 'quote-strings' && strings?.length !== 9) return
    if (baselineHash) {
      if (result.mode !== ref.mode || JSON.stringify(result.afterCutoff) !== JSON.stringify(prior.cases[i].afterCutoff) ||
          ref.earlier && (!matchesExport(ref.earlier) || JSON.stringify(result.earlierAfterCutoff) !== JSON.stringify(prior.cases[i].earlierAfterCutoff))) return
    } else if (legend) {
      const view = legend.cases[i]
      if (result.mode !== ref.mode || ref.first !== result.first || ref.rows !== result.bars+1 ||
          result.afterCutoff?.length !== 1 || result.afterCutoff[0].bar.time !== ref.last ||
          view?.program !== ref.program || view.from !== ref.fixedLegendStart || view.actual?.length !== titles.length ||
          JSON.stringify(view.expected) !== JSON.stringify(ref.legend) ||
          JSON.stringify(view.actual.slice(view.from)) !== JSON.stringify(ref.legend.slice(view.from))) return
    } else if (!partialWindow && (ref.rows !== result.bars || ref.first !== result.first || ref.last !== result.last)) return
    for (const lane of [result.native, result.site]) {
      const missing = strings ? (bars - strings.length) * (titles.length - 1) : 0
      if (lane?.status !== 'model' || !lane.titlesMatch || JSON.stringify(lane.actualTitles) !== JSON.stringify(titles) ||
          lane.totals?.compared !== result.bars * titles.length || lane.totals.missing !== missing || lane.totals.differences !== 0) return
      if (strings && JSON.stringify(strings) !== JSON.stringify(lane.strings)) return
      for (const title of titles) {
        const check = lane.checks?.[title]
        const masked = strings && title !== 'Shares'
        if (check?.compared !== result.bars || check.firstValid !== (masked ? strings[0].time : result.first) ||
            check.lastValid !== (masked ? strings.at(-1).time : result.last) ||
            check.missing !== (masked ? bars-strings.length : 0) || check.differences !== 0 || check.maxError !== 0) return
      }
      if (ref.trades) {
        const t=lane.trades
        if (!matchesExport(ref.trades) || t?.count!==5 || t.totals?.compared!==61 || t.totals.differences!==0 || t.totals.missing!==0) return
        for (const field of ['count','side','open','qty','entryDate','entryId','entryPrice','exitDate','exitId','exitPrice','pnl','commission','duration']) {
          const check=t.checks?.['trades.'+field]
          if (check?.compared!==(field==='count'?1:5) || check.differences!==0 || check.missing!==0) return
        }
      }
    }
    if (strings) {
      for (const name of Object.keys(strings[0].fields)) proven.add(ref.version+'/format.'+name)
      proven.add(ref.version+'/'+(ref.version===4?'tostring':'str.tostring'))
    } else if (legend) {
      proven.add(ref.version+'/format.volume')
    } else if (ref.trades) {
      for (const name of ['strategy.order','strategy.close_all','strategy.oca.cancel','strategy.oca.reduce','strategy.oca.none']) proven.add(ref.version+'/'+name)
    } else if (ref.mode !== 'comparisons')
      for (const title of titles.slice(1)) proven.add(ref.version + '/' + title.split('/')[0])
  }
  return proven
}

function taiwanDrawingConstantEvidence(hash) {
  const file=new URL('pine-taiwan-drawing-constants.json',parityDirectory)
  if(!existsSync(file))return
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(report.passed!==true||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256)return
  const fixture=readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},'testdata/pine-tv-taiwan-drawing-constants-20261127.json',
    'f49dda3c87ea7f2174ac86dce52b86ca477ed66aaacc7304a2c02dfa3c6134e3')
  const verified=verifiedTaiwanReplayInput
  if(!fixture||report.cases?.length!==fixture.captures.length||report.mintick!==5||
     report.site?.file!==fixture.site.file||report.site?.sha256!==fixture.site.sha256)return
  const site=verified(fixture.site.file,fixture.site.sha256)
  if(!site||!Object.values(JSON.parse(site).site).every(ref=>verified(ref.file,ref.sha256))||
     !verified('pine-site-taiwan-drawing-constants-20261127-before.json.gz','07f41dc20829db885bc1fc53489a5f62f05ec6318f50e87f993038284873fddb'))return
  const proven=new Set()
  for(const [i,ref] of fixture.captures.entries()) {
    const item=report.cases[i],titles=ref.columns.slice(2)
    if(item?.group!==ref.group||item.version!==ref.version||item.program!==ref.program||
       item.bars!==ref.rows||item.first!==ref.first||item.last!==ref.last||!verified(ref.program,ref.source_sha256))return
    for(const capture of ref.repeat?[ref,ref.repeat]:[ref]) {
      const packed=verified(capture.file,capture.packed_sha256)
      if(!packed||sha256(gunzipSync(packed))!==capture.csv_sha256)return
    }
    const getters=ref.group==='setters'?4:2
    for(const lane of ['native','site']) {
      const run=item[lane],draw=run?.drawingProperties
      if(run?.status!=='model'||!run.titlesMatch||JSON.stringify(run.actualTitles)!==JSON.stringify(titles)||
         run.totals?.compared!==titles.length*ref.rows||run.totals.differences!==0||run.totals.missing!==getters*(ref.rows-1)||
         Object.keys(run.checks??{}).length!==titles.length||draw?.labels!==1||draw.lines!==(ref.group==='labels'?0:1)||draw.mismatches?.length!==0)return
      for(const [j,title] of titles.entries()) {
        const check=run.checks[title],getter=j>=titles.length-getters
        if(check?.compared!==ref.rows||check.differences!==0||check.maxError!==0||check.missing!==(getter?ref.rows-1:0)||
           check.firstValid!==(getter?ref.last:ref.first)||check.lastValid!==ref.last)return
      }
    }
    for(const title of titles)if(title.includes('='))proven.add(ref.version+'/'+title.split('=')[0])
  }
  return proven
}
function taiwanMarkerGlyphEvidence(hash,stockSizes=false,version){
  const suite=stockSizes?'stock-sizes':'marker-glyphs'
  const file=new URL('pine-taiwan-'+suite+'.json',parityDirectory)
  if(!existsSync(file))return
  const r=JSON.parse(readFileSync(file,'utf8'))
  if(!version&&!r.seriesAndMarkersMatched||!/^[a-f0-9]{64}$/.test(r.runtime_sha256)||hash&&r.runtime_sha256!==hash)return
  const f=readPinnedReportFixture({...r,fixture:'testdata/'+r.fixture},'testdata/pine-tv-taiwan-'+suite+'-20261127.json',
    stockSizes?'33a2325ab57df2e4b3209ad91f21d4dce3b4f9c0df81b28bc5203e6384565bb1':'9808474cb07b43e72963b9cf435b55a31a9d4654e2dda1394519a53888259afb')
  if(!f||r.first!==f.clock.capture.first||r.last!==f.clock.capture.last||r.bars!==f.clock.capture.rows)return
  const captures=f.captures.filter(c=>!version||c.version===version)
  const cases=r.cases?.filter(c=>!version||c.version===version)
  if(!captures.length||cases?.length!==captures.length)return
  for(const name of ['src/pine-marker-geometry.ts','pine-vela-build.ts']){
    const source=new URL('../'+name,import.meta.url)
    if(!existsSync(source)||r.renderer?.[name]!==sha256(readFileSync(source,'utf8').replaceAll('\r\n','\n')))return
  }
  const verified=verifiedTaiwanReplayInput
  const clock=f.clock.capture,packedClock=verified(clock.file,clock.packed_sha256),site=verified(f.site.file,f.site.sha256)
  if(!packedClock||sha256(gunzipSync(packedClock))!==clock.csv_sha256||!site||r.site?.sha256!==f.site.sha256||
     r.site.file!==f.site.file||!Object.values(JSON.parse(site).site).every(s=>verified(s.file,s.sha256)))return
  if(stockSizes&&!verified('pine-site-taiwan-stock-sizes-20261127-before.json.gz','397f2af493319d46b302f31299b3924d2f8fed4c689587d9ce75c4ebf601c094'))return
  let samples=0,matched=0,pixels=0,pixelDifferences=0
  for(const ref of captures){
    const c=cases.find(c=>c.program===ref.program)
    if(!c)return
    if(c.program!==ref.program||c.group!==ref.group||c.version!==ref.version||!verified(ref.program,ref.source_sha256))return
    for(const capture of ref.repeat?[ref,ref.repeat]:[ref]){
      const packed=verified(capture.file,capture.packed_sha256)
      if(!packed||sha256(gunzipSync(packed))!==capture.csv_sha256)return
    }
    const columns=ref.columns.slice(ref.firstPlot?ref.columns.indexOf(ref.firstPlot):2)
    const markers=ref.group==='sizeConstants'?[]:columns.slice(2)
    for(const lane of ['site','native']){
      const run=c[lane]
      if(run?.status!=='model'||run.totals?.compared!==ref.rows*columns.length||run.totals.differences!==0||
         run.labelCount!==run.expectedLabelCount||(markers.length?!run.labelCount:run.labelCount!==0)||
         Object.keys(run.checks??{}).length!==columns.length||Object.keys(run.markers??{}).length!==markers.length||
         !columns.every(name=>run.checks?.[name]?.compared===ref.rows&&run.checks[name].differences===0&&run.checks[name].maxError===0)||
         !markers.every(name=>run.markers?.[name]?.compared===ref.rows&&run.markers[name].differences===0&&run.markers[name].unexpected===0))return
      if(stockSizes&&(!columns.every(name=>run.checks[name].missing===0&&run.checks[name].firstValid===ref.first&&run.checks[name].lastValid===ref.last)||
         !markers.every(name=>run.markers[name].signals===ref.rows)||run.labelCount!==markers.length*ref.rows))return
    }
    for(const image of ref.images??[]){
      if(!verified(image.file,image.sha256))return
      if(!image.samples)continue
      const result=c.images?.find(item=>item.file===image.file)
      if(result?.slotPixels!==image.slotPixels||result.renderScale!==image.renderScale||result.checks?.length!==image.samples.length)return
      for(const [index,sample] of image.samples.entries()){
        const check=result.checks[index],width=sample.box[2],height=sample.box[3]
        if(check.title!==sample.title||check.height!==height||check.width!==width||check.matchingScanlines<0||check.matchingScanlines>height)return
        const exact=check.actualHeight===height&&check.actualWidth===width&&check.matchingScanlines===height
        if(check.outlineMatched!==exact)return
        if(!exact&&(check.native?.length!==height||check.actual?.length!==check.actualHeight))return
        if(stockSizes){
          const count=(2*(Math.ceil(width/2)+2)+1)*(height+2),diff=check.coverage?.differences
          if(check.coverage?.compared!==count||!Number.isInteger(diff)||diff<0||diff>count||!!diff!==!!check.coverage.first)return
          pixels+=count
          pixelDifferences+=diff
        }
        samples++
        if(exact)matched++
      }
    }
  }
  if(!samples||stockSizes&&!pixels)return
  if(!version&&stockSizes&&(pixels!==r.coverage?.compared||pixelDifferences!==r.coverage.differences))return
  if(!version&&(samples!==r.outlines?.samples||matched!==r.outlines.matched||r.passed!==(samples===matched&&!pixelDifferences)))return
  return {samples,matched,pixels,pixelDifferences}
}

function taiwanSignalMarkerEvidence(hash) {
  const file=new URL('pine-taiwan-signal-markers.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!report.passed||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256)return false
  const fixture=readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/pine-tv-taiwan-signal-markers-20261127.json','60269369e45e9088d3d76d6f8269a630e854e8ea034b9c0b40babc79c007f888')
  if(!fixture)return false
  const verified=verifiedTaiwanReplayInput
  const before=verified('pine-site-taiwan-signal-markers-20261127-before.json.gz','30f01400d3a23766b40d498d95a131bf2664dd9a7209d5413fd7cfb47a6d82ef')
  const site=verified(fixture.site.file,fixture.site.sha256),clock=fixture.clock.capture
  if(!before||!site||!Object.values(JSON.parse(site).site).every(s=>verified(s.file,s.sha256)))return false
  const baseline=JSON.parse(gunzipSync(before))
  const captures=[...fixture.captures,...fixture.visual]
  if(baseline.fixture_sha256!==report.fixture_sha256||report.cases?.length!==captures.length||
     report.first!==clock.first||report.last!==clock.last||report.bars!==clock.rows||
     report.site?.file!==fixture.site.file||report.site?.sha256!==fixture.site.sha256)return false
  for(const ref of [clock,...captures]){
    const packed=verified(ref.file,ref.packed_sha256)
    if(!packed||sha256(gunzipSync(packed))!==ref.csv_sha256)return false
  }
  return captures.every((ref,i)=>{
    const row=report.cases[i],group=ref.group??'absolute'
    if(row?.group!==group||row.program!==ref.program||row.version!==ref.version||!verified(ref.program,ref.source_sha256)||
       ref.image&&!verified(ref.image,ref.image_sha256))return false
    const columns=group==='absolute'?ref.columns.slice(2):ref.columns.slice(0,-2)
    return ['site','native'].every(lane=>{
      const run=row[lane],original=baseline.cases[i][lane]
      if(run?.status!=='model'||run.totals?.compared!==columns.length*ref.rows||run.totals.differences!==0||
         run.totals.missing!==original.totals.missing||run.labelCount!==original.expectedLabelCount||
         run.expectedLabelCount!==original.expectedLabelCount||Object.keys(run.checks??{}).length!==columns.length||
         Object.keys(run.markers??{}).length!==Object.keys(original.markers).length)return false
      return columns.every(name=>{
        const value=run.checks[name],expected=original.checks[name]
        return value?.compared===ref.rows&&value.maxError===0&&value.differences===0&&value.missing===expected.missing&&
          value.firstValid===expected.firstValid&&value.lastValid===expected.lastValid
      })&&Object.entries(original.markers).every(([name,expected])=>{
        const marker=run.markers[name]
        return marker?.compared===ref.rows&&marker.signals===expected.signals&&marker.differences===0&&marker.unexpected===0
      })
    })
  })
}

function taiwanWindowMomentumEvidence(hash,suite='window-momentum') {
  const stochastic=suite==='stochastic'
  const file=new URL('pine-taiwan-'+suite+'.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!report.passed||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256)return false
  const fixture=readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/pine-tv-taiwan-'+suite+'-20261127.json',
    stochastic?'dfded1087ac9f544335f2b50aa3e90f1c3e4bfe4ac32ef8d1aa3a6b2932f8449':'4dfe1044f6a1decca27abc3b9f103ab7047a72a6332edbb93373f445ea0c5fd9')
  if(!fixture||report.cases?.length!==fixture.captures.length||report.diagnostics?.length!==fixture.diagnostics.length)return false
  const verified=verifiedTaiwanReplayInput
  const before=verified('pine-site-taiwan-'+suite+'-20261127-before.json.gz',
    stochastic?'73d36e531be350ee1fda7060a076c32021bd73ec4d0688a59689850658a665af':'c150a7407838c2f6fc40806ba18378a20ee0f2c18546d7824dfd5a2bebb9618b')
  if(!before||!stochastic&&!verified('pine-site-taiwan-window-momentum-20261127-weighted-before.json.gz','815d82bc7c8b84db32bcf86c33646b84851669dfc355864857b235339b750203'))return false
  const baseline=JSON.parse(gunzipSync(before)),clock=fixture.clock.capture
  if(stochastic&&(report.warmup?.count!==fixture.warmup.count||report.warmup.first!==1755133200000||report.warmup.last!==1756429200000))return false
  if(baseline.fixture_sha256!==report.fixture_sha256||report.bars!==clock.rows||report.first!==clock.first||report.last!==clock.last||
     report.site?.file!==fixture.site.file||report.site?.sha256!==fixture.site.sha256)return false
  const site=verified(fixture.site.file,fixture.site.sha256)
  if(!site||!Object.values(JSON.parse(site).site).every(ref=>verified(ref.file,ref.sha256)))return false
  for(const ref of [clock,...(fixture.warmup?[fixture.warmup.capture]:[]),...fixture.captures.flatMap(ref=>ref.repeat?[ref,ref.repeat]:[ref])]){
    const packed=verified(ref.file,ref.packed_sha256)
    if(!packed||sha256(gunzipSync(packed))!==ref.csv_sha256)return false
  }
  for(const [i,ref] of fixture.captures.entries()){
    const row=report.cases[i]
    if(row?.version!==ref.version||row.program!==ref.program||!verified(ref.program,ref.source_sha256))return false
    for(const lane of ['native','site']){
      const run=row[lane],prior=baseline.cases[i][lane]
      if(run?.status!=='model'||JSON.stringify(Object.keys(run.checks??{}))!==JSON.stringify(ref.columns)||
         run.totals?.compared!==ref.rows*ref.columns.length||run.totals.differences!==0||run.totals.missing!==prior.totals.missing)return false
      for(const name of ref.columns){
        const check=run.checks[name],original=prior.checks[name]
        if(check?.compared!==ref.rows||check.differences!==0||check.maxError!==0||check.missing!==original.missing||
           check.firstValid!==original.firstValid||check.lastValid!==original.lastValid)return false
      }
    }
  }
  if(stochastic){
    const parameters=report.parameters
    const file='pine-tv-taiwan-stochastic-20261127-inputs.json',digest='a90733045acb31f006debcf63e15336609f163232e4b3dbef76e05851f75602a'
    const bytes=verified(file,digest)
    if(!bytes||parameters?.file!==file||parameters.sha256!==digest)return false
    const changes=JSON.parse(bytes)
    if(changes.fixture_sha256!==report.fixture_sha256||parameters.cases?.length!==changes.captures.length)return false
    const results=[...parameters.cases,parameters.readout]
    for(const [i,ref] of [...changes.captures,changes.readout].entries()){
      const row=results[i],packed=verified(ref.file,ref.packed_sha256)
      if(!packed||sha256(gunzipSync(packed))!==ref.csv_sha256||row?.version!==ref.version||row.program!==ref.program||
         (ref!==changes.readout&&row.inputs?.Period!==changes.inputs.Period)||!verified(ref.program,ref.source_sha256))return false
      for(const lane of ['native','site']){
        const run=row[lane]
        if(run?.status!=='model'||run.totals?.compared!==ref.columns.length*ref.rows||run.totals.differences!==0||
           JSON.stringify(Object.keys(run.checks??{}))!==JSON.stringify(ref.columns)||ref.columns.some(name=>{
             const check=run.checks[name]
             return check.compared!==ref.rows||check.differences!==0||check.maxError!==0||check.lastValid!==ref.last
           }))return false
      }
    }
  }
  return fixture.diagnostics.every((ref,i)=>{
    const row=report.diagnostics[i]
    if(row?.program!==ref.program||row.status!=='diagnostic'||row.prepared!==false||row.matched!==true||
       typeof row.message!=='string'||!verified(ref.program,ref.source_sha256))return false
    const actual=ref.firstOnly?row.message.split('\n')[0]:row.message
    return ref.line?actual==='第 '+ref.line+' 行，第 '+ref.column+' 欄：'+ref.message:actual.replace(/^第 \d+ 行，第 \d+ 欄：/,'')===ref.message
  })
}

function taiwanVolumePressureEvidence(hash) {
  const file=new URL('pine-taiwan-volume-pressure.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!report.passed||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256)return false
  const fixture=readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/pine-tv-taiwan-volume-pressure-20261127.json','577b8e3ad32616ab733b7091e373ccb15ccbb16b6b2c7e040067466d08a246f0')
  if(!fixture||report.cases?.length!==fixture.captures.length)return false
  const checked=verifiedTaiwanReplayInput
  const baseline=checked('pine-site-taiwan-volume-pressure-20261127-before.json.gz','a6acf87e72a30bedb8febf14aa12f2c798a134c8669809200770745eee1d54b8')
  if(!baseline)return false
  const before=JSON.parse(gunzipSync(baseline))
  if(before.fixture_sha256!==report.fixture_sha256||JSON.stringify(before.inputs)!==JSON.stringify(report.inputs))return false
  const site=checked(fixture.site.file,fixture.site.sha256)
  if(!site||!Object.values(JSON.parse(site).site).every(ref=>checked(ref.file,ref.sha256)))return false
  for(const ref of [...Object.values(fixture.clocks).map(c=>c.capture),...fixture.captures]){
    const packed=checked(ref.file,ref.packed_sha256)
    if(!packed||sha256(gunzipSync(packed))!==ref.csv_sha256)return false
  }
  for(const [i,ref] of fixture.captures.entries()){
    const row=report.cases[i]
    const audit=report.inputs[ref.timeframe]
    if(row?.version!==ref.version||row.program!==ref.program||row.timeframe!==ref.timeframe||!checked(ref.program,ref.source_sha256)||
       audit.first!==ref.first||audit.last!==ref.last||audit.nativeBars!==ref.rows)return false
    for(const lane of ['native','site']){
      if(row[lane]?.status!=='model')return false
      const count=lane==='native'?audit.nativeBars:audit.matched
      const flat=lane==='native'?audit.nativeFlat:audit.matchedFlat
      for(const name of fixture.columns){
        const check=row[lane].checks?.[name]
        if(check?.compared!==count||check.differences!==0||check.maxError!==0||check.missing!==(name==='Shares'?0:flat)||
           check.firstValid!==ref.first||check.lastValid!==ref.last)return false
      }
    }
  }
  const diagnostics=[...fixture.diagnostics,fixture.combinedDiagnostic]
  if(report.diagnostics?.length!==diagnostics.length)return false
  return diagnostics.every((ref,i)=>{
    const row=report.diagnostics[i],firstOnly=ref===fixture.combinedDiagnostic
    const expected='第 '+ref.line+' 行，第 '+ref.column+' 欄：'+ref.message
    return row?.matched===true&&row.status==='diagnostic'&&row.prepared===false&&row.program===ref.program&&
      row.firstOnly===firstOnly&&(firstOnly?row.message?.split('\n')[0]:row.message)===expected&&!!checked(ref.program,ref.source_sha256)
  })
}

function taiwanHourGridEvidence(hash) {
  const file=new URL('pine-taiwan-hour-grid.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!report.passed||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256)return false
  const fixture=readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/pine-tv-taiwan-hour-grid-20261127.json','d95545fe0ed7a5fc614d71fff0bdd4bc6a12046656bf0c805ea6020130b24090')
  if(!fixture)return false
  const verified=verifiedTaiwanReplayInput, same=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
  for(const [reported,ref] of [[report.original,fixture.programs],[report.clock,fixture.clock],[report.site,fixture.site],[report.siteCoverage,fixture.siteCoverage]]){
    if(!same(reported,ref)||!verified(ref.file,ref.sha256))return false
  }
  const clock=JSON.parse(verified(fixture.clock.file,fixture.clock.sha256)).captures.find(r=>r.version===6&&r.kind==='chart'&&r.timeframe==='60')
  if(!verified(clock.program,clock.source_sha256)||!verified(clock.file,clock.packed_sha256))return false
  const original=JSON.parse(verified(fixture.programs.file,fixture.programs.sha256))
  const prior=original.captures.find(r=>r.id==='grid-2330-60-v6'),path=new URL('../testdata/'+prior.file,parityDirectory)
  if(!existsSync(path)||sha256(gunzipSync(readFileSync(path)))!==prior.csv_sha256)return false
  for(const ref of [...fixture.captures,...fixture.residuals]){
    const packed=verified(ref.file,ref.sha256)
    if(!packed||sha256(gunzipSync(packed))!==ref.csv_sha256)return false
    if(ref.source_bytes==='no-terminal-LF'){
      const archived=fixture.captures.find(r=>r.program===ref.program&&r.source_bytes==='archive-bytes')
      const bytes=verified(archived.program,archived.source_sha256)
      if(!bytes||bytes.at(-1)!==10||sha256(bytes.subarray(0,-1))!==ref.source_sha256)return false
    }else if(!verified(ref.program,ref.source_sha256))return false
  }
  const packed=verified('pine-site-taiwan-hour-grid-20261127-before.json.gz','9f30dfa6d3d392b472a3e0e9f3e5e6a17080bba8fd89a7ac6b85ddf6005c664e')
  if(!packed)return false
  const before=JSON.parse(gunzipSync(packed))
  if(!same(report.repeats,before.repeats)||!report.repeats.every(r=>r.identicalExport)||
      !same(report.exportChanges,before.exportChanges)||report.cases?.length!==7||report.residuals?.length!==fixture.residuals.length)return false
  const runs=[...report.cases,...report.residuals],old=[...before.cases,...before.residuals]
  for(const [i,row] of runs.entries()){
    if(row.program!==old[i].program||row.version!==old[i].version||row.cutoff!==old[i].cutoff)return false
    for(const lane of ['native','independent']){
      const run=row[lane],base=old[i][lane]
      if(run?.status!=='model'||run.totals?.differences!==0||run.totals.compared!==base.totals.compared||
         run.totals.missing!==base.totals.missing||!same(Object.keys(run.checks??{}),Object.keys(base.checks)))return false
      if(!['paired','bySlot','chartBars','matched','nonzeroProduct','nonzeroQuotient','excluded'].every(k=>same(run[k],base[k])))return false
      if(!Object.entries(base.checks).every(([k,b])=>run.checks[k]?.differences===0&&run.checks[k].compared===b.compared&&
          run.checks[k].missing===b.missing&&run.checks[k].firstValid===b.firstValid))return false
    }
  }
  return report.totals?.native?.compared===96270&&report.totals.native.differences===0&&
    report.totals?.independent?.compared===16392&&report.totals.independent.differences===0
}

function taiwanSymbolEvidence(hash) {
  const file=new URL('pine-taiwan-symbols.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash||report.cutoff!=='2026-11-24')return false
  const inputs=[
    ['pine-tv-taiwan-symbols-20261124.json',report.manifest_sha256,'37d17fa14a00f53c8902f9e86fe069d49a44293043305b958d72d1a2157de9de'],
    ['pine-site-taiwan-price-grid-20261124.json.gz',report.site_sha256,'a83923ab5d85d96b18d7011d92d60b37c4a20f52074f2e843a970885cc413d4d'],
    ['pine-site-calendar-multiples-20261124.json',report.calendar_sha256,'2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
    ['pine-twse-isin-20261124.json',report.isin_sha256,'43663208e283a71eb6d99aaca33b5d5d1bf6925c1172b7c6d980172f2a3cb93a'],
    ['pine-site-taiwan-5904-stock-dividend-20261124.json',report.stockDistributions?.sha256,'c9a90cebb8af4f115b3a800a1349b4a0bc72bdc789d7ff09969e67eb37448dc5'],
  ]
  for(const [name,observed,pinned] of inputs){
    const source=new URL('../testdata/'+name,parityDirectory)
    if(observed!==pinned||!existsSync(source)||sha256(readFileSync(source))!==pinned)return false
  }
  const fixture=JSON.parse(readFileSync(new URL('../testdata/'+inputs[0][0],parityDirectory),'utf8'))
  if(report.cases?.length!==13||report.cases.length!==fixture.captures.length||
    report.diagnostics?.length!==fixture.diagnostics.length)return false
  for(const spec of Object.values(fixture.sources)){
    const source=new URL('../testdata/'+spec.file,parityDirectory)
    if(!existsSync(source)||sha256(readFileSync(source,'utf8').replaceAll('\r\n','\n').trimEnd())!==spec.sha256)return false
  }
  for(const [i,spec] of fixture.diagnostics.entries()){
    const check=report.diagnostics[i]
    const expected=spec.version===3?"'syminfo.ticker' is not available in Pine Script v3":spec.message
    if(check?.program!==spec.program||check.version!==spec.version||check.message!==spec.message||
      check.status!=='diagnostic'||!check.local?.includes(expected))return false
  }
  const {distributions,steps}=report.stockDistributions
  if(distributions?.length!==2||steps?.length!==4||
    !distributions.every(row=>row.stockDividend===0.1&&steps.some(step=>step.first===row.date)))return false
  let native=0, contexts=0, matches=0
  for(const [i,spec] of fixture.captures.entries()){
    const csv=new URL('../testdata/'+spec.file,parityDirectory)
    if(!existsSync(csv)||sha256(gunzipSync(readFileSync(csv)))!==spec.csv_sha256)return false
    const row=report.cases[i], a=row?.native, b=row?.independent
    if(row?.id!==spec.id||a?.status!=='model'||a.totals?.differences!==0||!(a.totals.compared>0))return false
    native+=a.totals.compared
    if(a.contextTotals){
      if(a.contextTotals.differences!==0||b?.contextTotals?.differences!==0)return false
      contexts+=a.contextTotals.compared
    }
    if(spec.id.startsWith('fills')){
      if(b?.status!=='model'||b.totals?.differences!==0||b.totals.compared!==a.totals.compared||
        [a,b].some(item=>item.trades!==6||item.matchedInputBars!==spec.rows||item.inputDifferences?.length!==0))return false
      matches+=b.matchedInputBars
    } else if(spec.id.startsWith('symbols')){
      if(b?.status!=='model'||b.totals?.compared!==a.totals.compared||
        b.totals.differences!==0||Object.values(b.checks??{}).some(check=>check.differences!==0))return false
    }
  }
  return native===277407&&contexts===3795&&matches===62
}

function taiwanIssuerProfileEvidence(hash) {
  const file=new URL('pine-taiwan-issuer-profiles.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  const fixture=new URL('../testdata/pine-tv-taiwan-issuer-profiles-20261127.json',parityDirectory)
  const pinned='acdb01439f05442562b4da1d594b3c42c09eeaa6753c1f9ed582ad388f44b380'
  if(hash&&hash!==report.runtime_sha256 || !/^[a-f0-9]{64}$/.test(report.runtime_sha256) ||
    report.fixture_sha256!==pinned || !existsSync(fixture) || sha256(readFileSync(fixture))!==pinned)return false
  const spec=JSON.parse(readFileSync(fixture,'utf8')), site=new URL(spec.site.file,fixture)
  const profiles=new URL('../src/pine-issuer-profiles.ts',import.meta.url)
  if(!existsSync(site)||sha256(readFileSync(site))!==spec.site.sha256||report.site?.sha256!==spec.site.sha256||
    sha256(readFileSync(profiles,'utf8').replaceAll('\r\n','\n'))!==report.profile_source_sha256||
    report.asOf!==spec.captured||report.first!==spec.firstClosedDay||report.last!==spec.lastClosedDay||
    JSON.stringify(report.symbols)!==JSON.stringify(spec.symbols))return false
  for(const [kind,ref] of Object.entries(spec.captures)){
    const archive=new URL(ref.file,fixture), program=new URL(ref.program,fixture)
    if(!existsSync(archive)||!existsSync(program)||sha256(readFileSync(program,'utf8').replaceAll('\r\n','\n').trimEnd())!==ref.source_sha256)return false
    const packed=readFileSync(archive)
    if(sha256(packed)!==ref.packed_sha256||sha256(gunzipSync(packed))!==ref.csv_sha256)return false
    if(kind==='chart')continue
    const run=report.cases?.[kind], fields=kind==='profile'?['tickerid','isin','description','sector','industry','currency']:
      ['time','closeTime','open','high','low','close','volume']
    const passed=value=>value?.compared===ref.rows&&value.differences===0&&value.missing===0&&value.firstValid===report.first
    if(run?.program!==ref.program||!passed(run.chartClose?.close)||run.totals?.compared!==fields.length*spec.symbols.length*ref.rows||
      run.totals.differences!==0||!spec.symbols.every(symbol=>fields.every(field=>passed(run.symbols?.[symbol]?.[field]))))return false
  }
  return true
}

function taiwanShareActionEvidence(hash) {
  const file=new URL('pine-taiwan-share-actions.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash||report.cutoff!=='2026-11-24')return false
  const inputs=[
    ['testdata/pine-tv-taiwan-share-actions-20261124.json',report.native_sha256,'f112b29dba9a9eaa4adf6b6ae97ecded8303e59d47d43662796d1ac8a2578eac'],
    ['testdata/pine-site-taiwan-share-actions-20261124.json.gz',report.site_sha256,'71e837fe013b7ab31cada2d95ecd357974f18b8d6d82c344bec101e2ffa6320a'],
    ['testdata/pine-site-calendar-multiples-20261124.json',report.calendar_sha256,'2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
    ['internal/httpapi/pine_share_dividends.json',report.terms_sha256,'63a3b67c462a35f041462eea298aaeb462180506b5d05c46a2979f345227e180'],
  ]
  for(const [name,observed,pinned] of inputs){
    const source=new URL('../'+name,parityDirectory)
    if(observed!==pinned||!existsSync(source)||sha256(readFileSync(source))!==pinned)return false
  }
  const fixture=JSON.parse(readFileSync(new URL('../'+inputs[0][0],parityDirectory),'utf8'))
  if(report.cases?.length!==11||fixture.captures.length!==report.cases.length)return false
  for(const spec of Object.values(fixture.sources)){
    const src=new URL('../testdata/'+spec.file,parityDirectory)
    if(!existsSync(src)||sha256(readFileSync(src,'utf8').replaceAll('\r\n','\n').trimEnd())!==spec.sha256)return false
  }
  for(const [i,spec] of fixture.captures.entries()){
    const captured=new URL('../testdata/'+spec.file,parityDirectory), row=report.cases[i]
    if(!existsSync(captured)||sha256(gunzipSync(readFileSync(captured)))!==spec.csv_sha256||
      row?.id!==spec.id||row.replay?.status!=='model'||!(row.eligibleBars>0)||row.replay.totals?.differences!==0||
      !(row.recomputed?.totals?.compared>0)||row.recomputed.totals.differences!==(spec.timeframe==='60'?33:0))return false
    if(spec.version<=4){
      if(row.legacyFromFactors?.status!=='model'||row.legacyFromFactors.totals?.compared!==row.replay.totals.compared||
        row.legacyFromFactors.totals?.differences!==0)return false
    }else if(row.siteEvents?.status!=='model'||row.siteEvents.totals?.differences!==0||
      !row.siteEvents.checks?.['fubon.numerator']?.firstValid||!row.siteEvents.checks?.['fubon.denominator']?.firstValid)return false
    if(spec.timeframe==='60'?row.sitePrice!==undefined:row.sitePrice?.totals?.differences!==0)return false
  }
  const {replay,recomputed,sitePrice,siteEvents,legacyFromFactors}=report.summary??{}
  return replay?.compared===883092&&replay.differences===0&&recomputed?.compared===401736&&sitePrice?.compared===171960&&
    sitePrice.differences===0&&siteEvents?.compared===35651&&siteEvents.differences===0&&legacyFromFactors?.compared===5080&&
    Object.values(report.api??{}).filter(row=>row.SplitCoverage&&row.DividendCoverage).length===3
}

function taiwanRightsTermEvidence(hash) {
  const file=new URL('pine-taiwan-rights-terms.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(report.cutoff!=='2026-11-24'||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash)return false
  const inputs={
    native:['testdata/pine-tv-taiwan-rights-terms-20261124.json','6243ca23174fe37ec9329239a83ea03af4f99ea79d5f84c1671b126b35c0a657'],
    site:['testdata/pine-site-taiwan-rights-terms-20261124.json.gz','ca57280ac4610f3d6fbd77dab1fc7796d3c9040b693f02179e15338a127843ad'],
    calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
    official:['testdata/pine-official-taiwan-actions-20261124.json.gz','92120aa28972b6369a064339e9e41a5f5a1dc2b37486087f3f77aef4d6d41f13'],
    register:['internal/httpapi/pine_equity_actions.json','22f2c705c5e5c71d2e69de8bf29a24cc481f48b80e6b95f86706ec331afedf31'],
    terms:['internal/httpapi/pine_share_dividends.json','63a3b67c462a35f041462eea298aaeb462180506b5d05c46a2979f345227e180'],
  }
  const fixture=equityCaptureEvidence(report,inputs)
  if(!fixture||report.cases?.length!==5||fixture.captures.length!==5||fixture.captures.reduce((n,row)=>n+row.rows,0)!==4370)return false
  for(const [i,spec] of fixture.captures.entries()){
    const row=report.cases[i]
    if(row.id!==spec.id||
      row.nativeReplay?.status!=='model'||row.nativeReplay.totals?.differences!==0||row.siteEvents?.status!=='model'||
      row.siteEvents.totals?.compared!==14*spec.rows+1||row.siteEvents.totals.differences!==0||
      !(row.recomputedPrices?.totals?.compared>0)||(spec.timeframe==='60'?row.sitePrices!==undefined:!(row.sitePrices?.totals?.compared>0)))return false
    for(const name of ['fubon','fubonReal','ttm','sun','kimi','poya']){
      if(!['numerator','denominator'].every(field=>row.siteEvents.checks?.[name+'.'+field]?.firstValid))return false
    }
  }
  const {nativeReplay,siteEvents,recomputedPrices,sitePrices}=report.summary??{}
  return nativeReplay?.compared===694617&&nativeReplay.differences===0&&siteEvents?.compared===61185&&siteEvents.differences===0&&
    recomputedPrices?.compared===203240&&sitePrices?.compared===59024
}

function equityCaptureEvidence(report,inputs,fixtureKey='native',{exactSource=false,sharedCapture=false}={}) {
  for(const [key,[name,pinned]] of Object.entries(inputs)){
    const source=new URL('../'+name,parityDirectory)
    if(report.inputs?.[key]!==pinned||!existsSync(source)||sha256(readFileSync(source))!==pinned)return
  }
  const fixture=JSON.parse(readFileSync(new URL('../'+inputs[fixtureKey][0],parityDirectory),'utf8'))
  const programs=[...Object.values(fixture.sources??fixture.programs??{}),fixture.history?.source,fixture.anchors?.source].filter(Boolean)
  if(exactSource)programs.push(...(fixture.diagnostics??[]).map(row=>row.program).filter(program=>typeof program==='object'))
  for(const spec of programs){
    const source=new URL('../testdata/'+spec.file,parityDirectory)
    if(!existsSync(source))return
    const bytes=readFileSync(source)
    if(sha256(exactSource?bytes:bytes.toString('utf8').replaceAll('\r\n','\n').trimEnd())!==(spec.sha256??spec.source_sha256))return
  }
  const captures=[...(sharedCapture?[fixture.raw]:fixture.captures),...(fixture.history?.captures??[]),
    ...(fixture.shortCaptures??[]),...(fixture.parameterCaptures??[])]
  if(fixture.anchors)captures.push(fixture.anchors)
  for(const spec of captures){
    if(!spec?.file)return
    const capture=new URL('../testdata/'+spec.file,parityDirectory)
    if(!existsSync(capture)||sha256(gunzipSync(readFileSync(capture)))!==(spec.csv_sha256??spec.raw_sha256))return
  }
  return fixture
}

function taiwanSelfActionEvidence(hash) {
  const file=new URL('pine-taiwan-self-actions.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(report.cutoff!=='2026-11-24'||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash)return false
  const fixture=equityCaptureEvidence(report,{
    native:['testdata/pine-tv-taiwan-self-actions-20261124.json','aa2e247b6d70e16cef0f3d77c913e6830bf5e3e7f3efff9b14c9940dc054fd36'],
    site:['testdata/pine-site-taiwan-self-actions-20261124.json.gz','57dc1f0f0d99172a434c470eeaae566258e07e94173ee77becf26055779f7b81'],
    calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
    exchange:['testdata/pine-official-taiwan-action-revisions-20261124.json.gz','744b6ed78a9a0623063b5cfc727cdadbbf5ff486c51e31cd8ba8763f58ba3442'],
    revisions:['internal/httpapi/pine_equity_revisions.json','769d03f82e7d39ba833aa9330d419d4fab84ca88f55b16b54e761a7e583585ac'],
    register:['internal/httpapi/pine_equity_actions.json','22f2c705c5e5c71d2e69de8bf29a24cc481f48b80e6b95f86706ec331afedf31'],
    terms:['internal/httpapi/pine_share_dividends.json','63a3b67c462a35f041462eea298aaeb462180506b5d05c46a2979f345227e180'],
  })
  if(!fixture||fixture.captures.length!==14||report.cases?.length!==13)return false
  const normal=fixture.captures.filter(spec=>!spec.replayStart)
  for(const [i,spec] of normal.entries()){
    const actual=report.cases[i]
    if(actual.id!==spec.id||actual.bars!==spec.rows||actual.nativeReplay?.status!=='model'||actual.nativeReplay.totals?.differences!==0)return false
    if(spec.symbol==='TWSE_DLY:2330')continue
    if(actual.siteEvents?.status!=='model'||actual.siteEvents.totals?.compared!==spec.rows*6+1||
      actual.siteEvents.totals.differences!==0)return false
  }
  const iris=report.cases.find(row=>row.id==='8084-1D-v6-history')?.sitePrices
  const {nativeReplay,siteEvents,sitePrices}=report.summary??{}
  return nativeReplay?.compared===895947&&nativeReplay.differences===0&&siteEvents?.compared===97260&&siteEvents.differences===0&&
    sitePrices?.compared===28416&&sitePrices.differences===0&&iris?.sameInputs===686&&iris.totals?.compared===10976&&
    report.horizon?.totals?.compared===8688&&report.horizon.totals.differences===0&&Math.abs(report.horizon.factor-0.848427)<1e-12
}

function taiwan3321CapitalEvidence(hash) {
  const file=new URL('pine-taiwan-3321-capital.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash)return false
  const fixture=equityCaptureEvidence(report,{
    manifest:['testdata/pine-tv-taiwan-3321-capital-20261124.json','7084d67d6feb0205e55cb02e0f7872e0dfb2d5633e3ec4ea1f533fe26759b643'],
    prior:['testdata/pine-tv-taiwan-self-actions-20261124.json','aa2e247b6d70e16cef0f3d77c913e6830bf5e3e7f3efff9b14c9940dc054fd36'],
    site:['testdata/pine-site-taiwan-self-actions-20261124.json.gz','57dc1f0f0d99172a434c470eeaae566258e07e94173ee77becf26055779f7b81'],
    records:['testdata/pine-site-taiwan-3321-capital-20261124.json','737537cb2e6be0f32a91c451928350b6d181f46a41efa0e4f42e1f4b46f404a0'],
    adjusted:['testdata/pine-site-taiwan-3321-adjusted-20261124.json','82bf28c1800dae2ac4b75b646b87d6d1172d2f12e73b27aff26e178784e6e08a'],
    calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
    exchange:['testdata/pine-official-taiwan-3321-capital-20261124.json.gz','bc1190388039fcf15c81373eec8706de287f366dfb9d6a6e4a386195b4ed1191'],
    revisions:['internal/httpapi/pine_equity_revisions.json','769d03f82e7d39ba833aa9330d419d4fab84ca88f55b16b54e761a7e583585ac'],
    terms:['internal/httpapi/pine_share_dividends.json','63a3b67c462a35f041462eea298aaeb462180506b5d05c46a2979f345227e180'],
  },'manifest')
  if(fixture?.captures.length!==12||fixture.history?.captures.length!==2||report.cases?.length!==12)return false
  for(const [i,spec] of fixture.captures.entries()){
    const found=report.cases[i]
    if(found.id!==spec.id||found.bars!==spec.rows||found.native?.status!=='model'||found.site?.status!=='model'||
      found.native.priceTotals?.differences!==0||found.native.eventTotals?.compared!==spec.rows*10+2||
      found.site.eventTotals?.compared!==spec.rows*10+2||found.native.eventTotals?.differences!==0||found.site.eventTotals?.differences!==0)return false
  }
  const {nativeEvents,nativePrices,siteEvents,sitePrices}=report.summary??{}
  return nativeEvents?.compared===49994&&nativeEvents.differences===0&&siteEvents?.compared===49994&&siteEvents.differences===0&&
    nativePrices?.compared===166319&&nativePrices.differences===0&&report.previous?.nativePrices?.differences===1122&&
    report.independent?.matches===1079&&sitePrices?.compared===17264&&sitePrices.differences===7920&&
    report.adjustmentRatios?.length===4&&report.adjustmentRatios.every(row=>Number.isFinite(row.storedPriceRatio))
}

function taiwanLowerTimeframeEvidence(hash) {
  const file=new URL('pine-taiwan-lower-timeframes.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash)return false
  const fixture=equityCaptureEvidence(report,{
    native:['testdata/pine-tv-taiwan-lower-timeframes-20261124.json','8f29a7ad78c7de11098075dbe0dc41fca7ad9423b0cfce1dfd7ed814b4d7ea39'],
    site:['testdata/pine-site-taiwan-lower-timeframes-20261124.json.gz','bbe6e98fd6486c1d993c61454be31eceb081baa5509de5ccf6df45cb1ab35cd5'],
    daily:['testdata/pine-site-taiwan-self-actions-20261124.json.gz','57dc1f0f0d99172a434c470eeaae566258e07e94173ee77becf26055779f7b81'],
    calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
  })
  if(fixture?.captures.length!==28||report.cases?.length!==16||report.source?.officialDays!==12||
    report.inputs.minute_api!=='32c745ff42f6036720f5aef3d341901a795ef01586b5ec4d24dad68cbf0a1e6f')return false
  const compared=fixture.captures.filter(row=>row.groups>0)
  for(const [i,spec] of compared.entries()){
    const row=report.cases[i]
    if(row.id!==spec.id||row.native?.status!=='model'||row.site?.status!=='model'||
      row.native.sameInput?.differences!==0||row.site.totals?.differences!==0||row.site.totalGroups!==spec.groups||
      row.site.totalParents!==spec.bars||Object.values(row.native.coverage??{}).reduce((n,entry)=>n+entry.elements,0)!==spec.elements)return false
  }
  const {sameInput,site}=report.summary??{}
  return sameInput?.compared===874490&&sameInput.differences===0&&site?.compared===367851&&site.differences===0&&
    report.baseline?.sameInput?.compared===sameInput.compared&&report.baseline.sameInput.differences===422810
}

function taiwanPeriodIntrabarEvidence(hash) {
  const file=new URL('pine-taiwan-period-intrabars.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash)return false
  const fixture=equityCaptureEvidence(report,{
    native:['testdata/pine-tv-taiwan-period-intrabars-20261125.json','3e57bb35af2a7261dae0284ed2e5a992f00e546ee52f6a9729ee7fbac61bce6d'],
    independentMinuteCharts:['testdata/pine-tv-taiwan-lower-timeframes-20261124.json','8f29a7ad78c7de11098075dbe0dc41fca7ad9423b0cfce1dfd7ed814b4d7ea39'],
    site:['testdata/pine-site-taiwan-lower-timeframes-20261124.json.gz','bbe6e98fd6486c1d993c61454be31eceb081baa5509de5ccf6df45cb1ab35cd5'],
    daily:['testdata/pine-site-taiwan-self-actions-20261124.json.gz','57dc1f0f0d99172a434c470eeaae566258e07e94173ee77becf26055779f7b81'],
    calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
    periodDaily:['testdata/pine-site-taiwan-period-volume-20261125.json','a2a8aa9b0d4c270da21719b0c51b621b6cee90f40000454c50137490533c7fd3'],
  })
  if(fixture?.captures.length!==4||report.cases?.length!==4||
    report.inputs.minute_feed!=='46eddaa3f48885d3d16c070611a2be97cc6537fc7814ce1af1f947a7733e913b'||
    report.dailyRefresh?.length!==2||sha256(JSON.stringify(report.dailyRefresh))!==report.inputs.period_daily_api||
    report.dailyRefresh[1].date!=='2026-11-24'||report.dailyRefresh[1].non_block_volume!==11501344)return false
  const clean=(row,compared)=>row?.compared===compared&&row.missing===0&&row.differences===0
  const lane=(row,parents,counts,elements)=>row?.status==='model'&&row.parents===parents&&row.counts===counts&&row.elements===elements&&
    clean(row.parent,parents*12)&&clean(row.children,counts+elements*7)
  for(const [index,spec] of fixture.captures.entries()){
    const row=report.cases[index],weekly=spec.timeframe==='1W'
    if(row.id!==spec.id||row.chartDifferences?.length!==0||
      !lane(row.native,spec.parents.length,spec.groups,spec.elements)||
      !lane(row.site,spec.parents.length,weekly?19:5,weekly?3898:3894)||
      row.independent?.compared!==32060||row.independent.differences!==106)return false
  }
  return clean(report.summary?.native,128392)&&clean(report.summary?.site,109232)
}

function taiwanConditionalLimitsEvidence(hash) {
  const file=new URL('pine-taiwan-conditional-limits.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash)return false
  const fixture=equityCaptureEvidence(report,{
    native:['testdata/pine-tv-taiwan-conditional-limits-20261125.json','caa2900d01a4a5f7e933dfecf0b22e12ca12c328263c34b8693c2433fe1d01d1'],
    minutes:['testdata/pine-tv-taiwan-lower-timeframes-20261124.json','8f29a7ad78c7de11098075dbe0dc41fca7ad9423b0cfce1dfd7ed814b4d7ea39'],
    calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
    site:['testdata/pine-site-taiwan-lower-timeframes-20261124.json.gz','bbe6e98fd6486c1d993c61454be31eceb081baa5509de5ccf6df45cb1ab35cd5'],
    daily:['testdata/pine-site-taiwan-self-actions-20261124.json.gz','57dc1f0f0d99172a434c470eeaae566258e07e94173ee77becf26055779f7b81'],
    periodDaily:['testdata/pine-site-taiwan-period-volume-20261125.json','a2a8aa9b0d4c270da21719b0c51b621b6cee90f40000454c50137490533c7fd3'],
  })
  if(fixture?.captures.length!==8||fixture.captures[0].rows!==7852||report.cases?.length!==7||
    report.matchedSiteBars!==16||report.inputDifferences?.length!==0||
    report.inputs.period_daily_api!=='814d88ca5ac0db8eafd5d82d90fe79090b2941be3770f8c145ee11ba30ab427e')return false
  const clean=(row,compared)=>row?.compared===compared&&row.missing===0&&row.differences===0
  for(const [index,spec] of fixture.captures.slice(1).entries()){
    const row=report.cases[index]
    const compared=({TWCOND:6,TWNUM:7,TWSTR:5})[spec.marker]*spec.rows
    if(row.id!==spec.id||!['native','site'].every(lane=>row[lane]?.status==='model'&&clean(row[lane].totals,compared)))return false
  }
  if(report.diagnostics?.length!==7||fixture.diagnostics.length!==7)return false
  for(const [index,spec] of fixture.diagnostics.entries()){
    const row=report.diagnostics[index]
    if(JSON.stringify(row.expected)!==JSON.stringify(spec)||row.actual?.status!=='diagnostic'||row.actual.phase!==spec.phase||
      !row.actual.message?.includes(spec.message)||row.messageMatched!==true||spec.phase==='compile'&&row.locationMatched!==true)return false
  }
  return clean(report.summary?.native,656)&&clean(report.summary?.site,656)&&report.summary.messages===7&&report.summary.locations===3&&
    report.lower?.childText?.rows===265&&clean(report.lower.childText.totals,2385)&&report.baseline?.childText?.totals?.differences===165&&
    report.lower.site?.status==='model'&&report.lower.site.sameInputs===230&&report.lower.site.inputDifferences?.length===35&&
    clean(report.lower.site.totals,2070)
}

function taiwanCloseOcaEvidence(hash) {
  const file=new URL('pine-taiwan-close-oca.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash)return false
  const fixture=equityCaptureEvidence(report,{
    native:['testdata/pine-tv-taiwan-close-oca-20261125.json','17fde16583f5dcc5e9b25a698b4e0abde41993115e7b79805067de7ef88b55ad'],
    minutes:['testdata/pine-tv-taiwan-lower-timeframes-20261124.json','8f29a7ad78c7de11098075dbe0dc41fca7ad9423b0cfce1dfd7ed814b4d7ea39'],
    calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
    site:['testdata/pine-site-taiwan-lower-timeframes-20261124.json.gz','bbe6e98fd6486c1d993c61454be31eceb081baa5509de5ccf6df45cb1ab35cd5'],
    daily:['testdata/pine-site-taiwan-self-actions-20261124.json.gz','57dc1f0f0d99172a434c470eeaae566258e07e94173ee77becf26055779f7b81'],
    periodDaily:['testdata/pine-site-taiwan-period-volume-20261125.json','a2a8aa9b0d4c270da21719b0c51b621b6cee90f40000454c50137490533c7fd3'],
  })
  if(fixture?.captures.length!==10||report.cases?.length!==10||report.symbol!==fixture.symbol||report.timeframe!==fixture.timeframe||
    report.inputs.period_daily_api!=='814d88ca5ac0db8eafd5d82d90fe79090b2941be3770f8c145ee11ba30ab427e'||
    report.first!==fixture.captures[0].first||report.last!==fixture.captures[0].last)return false
  const comparisons=[533,570,533,570,866,866,570,570,638,690], trades=[7,8,7,8,16,16,8,8,7,8]
  for(const [i,spec] of fixture.captures.entries()){
    const row=report.cases[i]
    if(row.id!==spec.id||row.version!==spec.version||row.verify!==spec.verify||row.onClose!==spec.onClose||row.status!=='model'||
      row.source_sha256!==fixture.sources[spec.id].sha256||row.csv_sha256!==spec.csv_sha256||row.chartBars!==spec.bars||
      row.nativeRows!==spec.rows||row.siteRows!==spec.rows||row.nativeTrades!==trades[i]||row.siteTrades!==trades[i]||
      row.totals?.compared!==comparisons[i]||row.totals.missing!==(spec.id.startsWith('short-')?9:12)||row.totals.differences!==0||
      !row.checks||Object.values(row.checks).some(check=>check.differences!==0)||
      Object.values(row.checks).reduce((sum,check)=>sum+check.compared,0)!==comparisons[i])return false
  }
  const {id,stage,message,output,window}=fixture.restriction
  return report.summary?.compared===6406&&report.summary.differences===0&&report.summary.missing===114&&
    report.summary.chartBars===16&&report.summary.passed===10&&report.summary.trades===93&&report.restriction?.id===id&&
    report.restriction.stage===stage&&report.restriction.message===message&&report.restriction.output===output&&
    JSON.stringify(report.restriction.window)===JSON.stringify(window)&&report.restriction.status==='pending'&&
    report.restriction.source_sha256===fixture.sources[id].sha256
}

function taiwanStopLimitEvidence(hash) {
  const file=new URL('pine-taiwan-stop-limit.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash)return false
  const fixture=equityCaptureEvidence(report,{
    native:['testdata/pine-tv-taiwan-stop-limit-20261125.json','39dc84207605b383c76d17fb6cec9aa51602b7a21da3adaf46feee73152a56d1'],
    minutes:['testdata/pine-tv-taiwan-lower-timeframes-20261124.json','8f29a7ad78c7de11098075dbe0dc41fca7ad9423b0cfce1dfd7ed814b4d7ea39'],
    calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
    site:['testdata/pine-site-taiwan-lower-timeframes-20261124.json.gz','bbe6e98fd6486c1d993c61454be31eceb081baa5509de5ccf6df45cb1ab35cd5'],
    daily:['testdata/pine-site-taiwan-self-actions-20261124.json.gz','57dc1f0f0d99172a434c470eeaae566258e07e94173ee77becf26055779f7b81'],
    periodDaily:['testdata/pine-site-taiwan-period-volume-20261125.json','a2a8aa9b0d4c270da21719b0c51b621b6cee90f40000454c50137490533c7fd3'],
  })
  if(fixture?.captures.length!==12||report.cases?.length!==12||report.symbol!==fixture.symbol||report.timeframe!==fixture.timeframe||
    report.inputs.period_daily_api!=='814d88ca5ac0db8eafd5d82d90fe79090b2941be3770f8c145ee11ba30ab427e'||
    report.inputs.minute_api!=='5bbe8f89a1a0ad0092f7b4fe5d99fff4255d7277f4dfccf71c270134a6c8e847'||
    report.first!==fixture.captures[0].first||report.last!==fixture.captures[0].last)return false
  const compared=[683,669,441,427,683,669,441,427,657,657,657,657]
  const closed=[15,15,4,4,15,15,4,4,6,6,6,6]
  for(const [i,spec] of fixture.captures.entries()){
    const row=report.cases[i], open=spec.timeframe?0:2-spec.verify, missing=spec.timeframe?25:spec.onClose?8:9
    if(row.id!==spec.id||row.version!==spec.version||row.verify!==spec.verify||row.onClose!==spec.onClose||
      row.timeframe!==spec.timeframe||row.status!=='model'||
      row.source_sha256!==fixture.sources[spec.id].sha256||row.csv_sha256!==spec.csv_sha256||row.chartBars!==spec.bars||
      row.nativeRows!==spec.rows||row.siteRows!==spec.rows||row.nativeTrades!==closed[i]||row.siteTrades!==closed[i]||
      (row.nativeOpen??0)!==open||(row.siteOpen??0)!==open||row.totals?.compared!==compared[i]||
      row.totals.missing!==missing||row.totals.differences!==0||!row.checks||
      Object.values(row.checks).some(check=>check.differences!==0)||
      Object.values(row.checks).reduce((total,check)=>total+check.compared,0)!==compared[i])return false
  }
  return report.summary?.compared===7068&&report.summary.differences===0&&report.summary.missing===168&&
    report.summary.chartBars===16&&report.summary.passed===12&&report.summary.trades===100
}

function taiwanLegacyStopLimitEvidence(hash) {
  const file=new URL('pine-taiwan-legacy-stop-limit.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash)return false
  const fixture=equityCaptureEvidence(report,{
    native:['testdata/pine-tv-taiwan-legacy-stop-limit-20261125.json','1875b02961cf76d409feb0f11ade7f964237e6b8e7da2c46e62139ccef694d08'],
    minutes:['testdata/pine-tv-taiwan-lower-timeframes-20261124.json','8f29a7ad78c7de11098075dbe0dc41fca7ad9423b0cfce1dfd7ed814b4d7ea39'],
    calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
    site:['testdata/pine-site-taiwan-lower-timeframes-20261124.json.gz','bbe6e98fd6486c1d993c61454be31eceb081baa5509de5ccf6df45cb1ab35cd5'],
    daily:['testdata/pine-site-taiwan-self-actions-20261124.json.gz','57dc1f0f0d99172a434c470eeaae566258e07e94173ee77becf26055779f7b81'],
    periodDaily:['testdata/pine-site-taiwan-period-volume-20261125.json','a2a8aa9b0d4c270da21719b0c51b621b6cee90f40000454c50137490533c7fd3'],
  })
  if(fixture?.captures.length!==15||report.cases?.length!==15||fixture?.strategyTradeTimeResolution!=='day'||
    report.symbol!==fixture.symbol||report.timeframe!==fixture.timeframe||
    report.inputs.period_daily_api!=='814d88ca5ac0db8eafd5d82d90fe79090b2941be3770f8c145ee11ba30ab427e'||
    report.first!==fixture.captures[0].first||report.last!==fixture.captures[0].last||
    fixture.diagnostics.length!==3||report.diagnostics?.length!==3)return false
  for(const [i,spec] of fixture.captures.entries()){
    const ledger=new URL('../testdata/'+spec.trades_file,parityDirectory)
    if(!existsSync(ledger)||sha256(gunzipSync(readFileSync(ledger)))!==spec.trades_sha256)return false
    const row=report.cases[i], compared=spec.bars*fixture.plots.length+1+spec.closed*12+spec.open*6
    if(row.id!==spec.id||row.version!==spec.version||row.omitted!==spec.omitted||row.verify!==spec.verify||
      row.close!==spec.close||row.recalculate!==spec.recalculate||row.status!=='model'||row.prepared!==true||
      row.source_sha256!==fixture.sources[spec.id].sha256||row.csv_sha256!==spec.csv_sha256||row.trades_sha256!==spec.trades_sha256||
      row.chartBars!==spec.bars||row.exportRows!==spec.exportRows||row.tradeRows!==spec.tradeRows||
      row.expectedClosed!==spec.closed||row.expectedOpen!==spec.open||row.observedTrades!==spec.closed+spec.open||
      row.compared!==compared||row.differences!==0||!row.checks||
      Object.values(row.checks).some(check=>check.differences!==0)||
      Object.values(row.checks).reduce((sum,check)=>sum+check.compared,0)!==compared)return false
  }
  for(const [i,spec] of fixture.diagnostics.entries()){
    const row=report.diagnostics[i]
    if(row.id!==spec.id||row.version!==spec.version||row.source_sha256!==fixture.sources[spec.id].sha256||
      JSON.stringify(row.expected)!==JSON.stringify(spec)||row.status!=='diagnostic'||row.stage!==spec.stage||
      row.accepted!==true||!/Unknown argument .*process_orders_on_close/.test(row.message))return false
  }
  const {summary}=report
  return summary?.compared===2559&&summary.differences===0&&summary.chartBars===16&&summary.executed===15&&
    summary.passed===15&&summary.closed===82&&summary.open===20&&summary.correctRejections===3
}

function taiwanSiteReplayFixture(report,fixtureName,digest,additionalInputs={},fixtureKey='native') {
  return equityCaptureEvidence(report,{
    native:['testdata/'+fixtureName,digest],
    minutes:['testdata/pine-tv-taiwan-lower-timeframes-20261124.json','8f29a7ad78c7de11098075dbe0dc41fca7ad9423b0cfce1dfd7ed814b4d7ea39'],
    calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
    site:['testdata/pine-site-taiwan-lower-timeframes-20261124.json.gz','bbe6e98fd6486c1d993c61454be31eceb081baa5509de5ccf6df45cb1ab35cd5'],
    daily:['testdata/pine-site-taiwan-self-actions-20261124.json.gz','57dc1f0f0d99172a434c470eeaae566258e07e94173ee77becf26055779f7b81'],
    periodDaily:['testdata/pine-site-taiwan-period-volume-20261125.json','a2a8aa9b0d4c270da21719b0c51b621b6cee90f40000454c50137490533c7fd3'],
    ...additionalInputs,
  },fixtureKey,{exactSource:true})
}

function taiwanIntrabarObjectEvidence(hash) {
  const file = new URL('pine-taiwan-intrabar-objects.json',parityDirectory)
  if (!existsSync(file)) return false
  const report = JSON.parse(readFileSync(file,'utf8'))
  if (!/^[a-f0-9]{64}$/.test(report.runtime_sha256) || hash && report.runtime_sha256 !== hash) return false
  const fixture = taiwanSiteReplayFixture(report,'pine-tv-taiwan-intrabar-objects-20261126.json',
    'ac1f46f74de36cffdfed175907416786a55327a09fcc0f5d583a20b1cc060c95')
  if (!fixture || report.symbol !== fixture.symbol || report.peer !== fixture.peer ||
      report.inputs.minute_api !== '5bbe8f89a1a0ad0092f7b4fe5d99fff4255d7277f4dfccf71c270134a6c8e847' ||
      report.inputs.period_daily_api !== '814d88ca5ac0db8eafd5d82d90fe79090b2941be3770f8c145ee11ba30ab427e' ||
      report.cases?.length !== 4 || report.nestedCases?.length !== 4 || report.nativePeerCases?.length !== 2 ||
      report.diagnostics?.length !== 4) return false
  for (const spec of [...fixture.captures, ...fixture.nested, ...Object.values(fixture.independent)]) {
    const url = new URL('../testdata/'+spec.file,parityDirectory)
    if (!existsSync(url)) return false
    const bytes = readFileSync(url)
    if (sha256(bytes) !== spec.packed_sha256 || sha256(gunzipSync(bytes)) !== spec.csv_sha256) return false
  }
  const compared = (check,count) => check?.compared === count && check.missing === 0 && check.differences === 0
  const checksMatch = (section,count) => {
    const values = Object.values(section?.checks ?? {})
    return compared(section,count) && values.every(check => compared(check,check.compared)) &&
      values.reduce((sum,check) => sum + check.compared,0) === count
  }
  const rowMatches = (row,spec) => row?.status === 'model' && row.version === spec.version && row.timeframe === spec.timeframe &&
    row.source_sha256 === fixture.sources[spec.source].sha256 && row.packed_sha256 === spec.packed_sha256 &&
    row.csv_sha256 === spec.csv_sha256 && row.groups?.bars === spec.bars && row.groups.exactChart === spec.bars
  for (const spec of fixture.captures) {
    const row = report.cases.find(row => row.id === spec.id)
    const daily = spec.timeframe === '1D'
    if (!rowMatches(row,spec) || row.groups.own !== spec.bars || row.groups.ownPrevious !== spec.bars - 1 ||
        row.groups.peer !== (daily ? spec.bars : 0) || row.groups.peerPrevious !== (daily ? spec.bars - 1 : 0) ||
        !checksMatch(row.sameInput,daily ? 798 : 1236) ||
        row.inputDifferences?.length !== (daily ? 0 : spec.bars) ||
        row.inputDifferences.some(group => group.lane !== 'peer') ||
        row.inputs.differences !== (daily ? 0 : 228) || row.outputs.checks?.['chart.rows']?.differences !== 0) return false
    if (!daily) {
      const native = report.nativePeerCases.find(row => row.id === spec.id)
      if (native?.status !== 'model' || native.version !== spec.version || native.timeframe !== spec.timeframe ||
          native.groups?.peer !== spec.bars || native.groups.peerPrevious !== spec.bars - 1 ||
          !checksMatch(native.sameInput,2268) || native.inputs.differences !== 0 || native.outputs.differences !== 0) return false
    }
  }
  for (const spec of fixture.nested) {
    const row = report.nestedCases.find(row => row.id === spec.id)
    if (!rowMatches(row,spec) || row.mode !== spec.mode || row.groups.exact !== spec.bars ||
        row.groups.previous !== spec.bars - 1 || row.groups.fiveChildren !== 2 || row.groups.sixChildren !== 16 ||
        !checksMatch(row.sameInput,1222) || row.inputs.differences !== 0 || row.independent.differences !== 0 ||
        row.outputs.differences !== 0) return false
  }
  for (const spec of fixture.diagnostics) {
    const row = report.diagnostics.find(row => row.id === spec.id)
    if (row?.matched !== true || row.version !== spec.version || row.timeframe !== spec.timeframe ||
        row.source_sha256 !== fixture.sources[spec.source].sha256 || row.status !== 'diagnostic' || row.rendered !== false ||
        row.native?.category !== spec.category || row.native?.code !== spec.code || row.native?.message !== spec.message ||
        !row.message?.startsWith('Failed to transpile Pine Script version '+spec.version+': request.security_lower_tf()') ||
        !row.message.includes('expression 不能直接回傳集合')) return false
  }
  const {summary} = report
  return summary?.cases === 4 && summary.nestedCases === 4 && summary.exactInputs === 2 && summary.exactNestedInputs === 4 &&
    summary.matchedDiagnostics === 4 && compared(summary.sameInput,8956) && compared(summary.nativePeer,4536)
}

function taiwanLiveIntrabarEvidence(hash) {
  const file = new URL('pine-taiwan-live-intrabars.json',parityDirectory)
  if (!existsSync(file)) return false
  const report = JSON.parse(readFileSync(file,'utf8'))
  if (!/^[a-f0-9]{64}$/.test(report.runtime_sha256) || hash && report.runtime_sha256 !== hash) return false
  const fixtureName = 'pine-tv-taiwan-live-intrabars-20261126.json'
  const fixture = equityCaptureEvidence(report,{
    fixture:['testdata/'+fixtureName,'7fbc2ca80bd525b901f1f56a30159235941e9458059b3ef60e9a732c6b38a4cd'],
  },'fixture',{exactSource:true})
  if (!fixture || report.fixture !== fixtureName || report.symbol !== fixture.symbol || report.peer !== fixture.peer ||
      report.cases?.length !== fixture.captures.length) return false
  const testdata = new URL('../testdata/',parityDirectory)
  const packedMatches = (spec,digest) => {
    const url = new URL(spec.file,testdata)
    if (!existsSync(url)) return false
    const bytes = readFileSync(url)
    return sha256(bytes) === spec.packed_sha256 && sha256(gunzipSync(bytes)) === digest
  }
  const {history,sampled,subscriptionBaseline,peerTransition} = fixture.site
  const before = new URL(subscriptionBaseline.file,testdata)
  const warmup = new URL(history.file,testdata)
  if (!existsSync(warmup) || sha256(readFileSync(warmup)) !== history.sha256 || report.inputs.siteHistory !== history.sha256 ||
      !packedMatches(sampled,sampled.sha256) || report.inputs.siteSampled !== sampled.sha256 ||
      !existsSync(before) || sha256(readFileSync(before)) !== subscriptionBaseline.sha256 ||
      JSON.stringify(report.priorSubscription) !== JSON.stringify(JSON.parse(readFileSync(before,'utf8')))) return false
  if (!fixture.direct.every(spec => packedMatches(spec,spec.csv_sha256))) return false

  const feed = readFileSync(new URL('../src/pine-feed.ts',import.meta.url),'utf8').replaceAll('\r\n','\n')
  const {siteSubscription,priorSubscription,summary,diagnostic} = report
  if (sha256(feed) !== report.feed_sha256 || siteSubscription?.matched !== true || priorSubscription.matched !== false ||
      siteSubscription.before !== peerTransition[0] || siteSubscription.after !== peerTransition[1] ||
      siteSubscription.chartUpdates !== 1 || priorSubscription.chartUpdates !== 1 ||
      siteSubscription.notifications !== 1 || priorSubscription.notifications !== 0 || siteSubscription.errors?.length !== 0 ||
      !['unchangedParent','expectedPeer'].every(key => JSON.stringify(siteSubscription[key]) === JSON.stringify(priorSubscription[key]))) return false
  const compared = (result,count) => result?.compared === count && result.missing === 0 && result.differences === 0
  for (const spec of fixture.captures) {
    const row = report.cases.find(row => row.id === spec.id)
    if (row?.status !== 'model' || row.version !== spec.version || row.phase !== spec.phase || row.rows !== spec.rows ||
        row.csv_sha256 !== spec.csv_sha256 || row.source_sha256 !== fixture.sources[spec.version].sha256 ||
        row.delivery?.realtime !== spec.live || row.delivery.opened !== spec.opened || row.delivery.confirmed !== spec.confirmed ||
        !(row.totals?.compared > 0 && compared(row.totals,row.totals.compared)) ||
        !['state.last','state.lastConfirmedHistory','own.length','peer.length','objects.length','previous.length']
          .every(key => compared(row.checks?.[key],spec.rows))) return false
    if (spec.chart && (!packedMatches(spec.chart,spec.chart.csv_sha256) || row.chart?.csv_sha256 !== spec.chart.csv_sha256 ||
        row.chart.rows !== spec.chart.rows || row.chart.tail?.length !== spec.chart.rows-spec.rows ||
        row.chart.tail.at(-1)?.time !== spec.chart.last)) return false
    if (spec.phase === 'live') {
      const [prior] = row.independentPriorInputs ?? []
      if (row.delivery.peerOnlyWithSameParent < 1 || row.sourceSkew?.length !== 0 || row.independentPriorInputs?.length !== 1 ||
          !(prior.sourceClock < prior.clock && prior.bar.closeTime === prior.time) || !compared(row.checks?.timenow,spec.live) ||
          !['time','closeTime','open','high','low','close','volume'].every(key => compared(row.checks?.['single.'+key],spec.rows))) return false
    }
  }
  return summary?.finalCases === 4 && summary.executions === 284 && compared(summary.native,18007) && compared(summary.sameSite,1007) &&
    summary.timestampedSiteSnapshots === 253 && summary.sameSiteLiveFrames?.parent === 1 && summary.sameSiteLiveFrames.all === 0 &&
    diagnostic?.matched === true && diagnostic.status === 'diagnostic' && diagnostic.expected?.code === fixture.diagnostic.code &&
    diagnostic.source_sha256 === fixture.sources[fixture.diagnostic.source].sha256 && diagnostic.message?.includes(fixture.diagnostic.message)
}

function taiwanExitEvidence(hash) {
  const file=new URL('pine-taiwan-exits.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  const fixtureName='pine-tv-taiwan-exits-20261125.json'
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash||report.fixture!==fixtureName)return false
  const fixture=taiwanSiteReplayFixture(report,fixtureName,'5d2d1d009bc2165e81cff296970cd2604c433480b8deebe15d2c43a46035768d')
  if(fixture?.captures.length!==39||report.cases?.length!==39||fixture.strategyTradeTimeResolution!=='day'||
     report.symbol!==fixture.symbol||report.timeframe!==fixture.timeframe||
     report.inputs.period_daily_api!=='814d88ca5ac0db8eafd5d82d90fe79090b2941be3770f8c145ee11ba30ab427e'||
     report.first!==fixture.captures[0].first||report.last!==fixture.captures[0].last)return false
  const entryFields=['side','open','qty','entryDate','entryId','entryPrice']
  const exitFields=['exitDate','exitId','exitPrice','pnl','commission','duration']
  for(const [i,spec] of fixture.captures.entries()){
    const ledger=new URL('../testdata/'+spec.trades_file,parityDirectory)
    if(!existsSync(ledger)||sha256(gunzipSync(readFileSync(ledger)))!==spec.trades_sha256)return false
    const row=report.cases[i], compared=spec.bars*fixture.plots.length+1+spec.closed*12+spec.open*6
    if(['id','version','verify','close','recalculate','exportRows','tradeRows','csv_sha256','trades_sha256'].some(key=>row[key]!==spec[key])||
       row.status!=='model'||row.prepared!==true||row.source_sha256!==fixture.sources[spec.id].sha256||
       row.chartBars!==spec.bars||row.expectedClosed!==spec.closed||row.expectedOpen!==spec.open||
       row.observedTrades!==spec.closed+spec.open||row.compared!==compared||row.differences!==0)return false
    const checks=[...fixture.plots.map(name=>[name,spec.bars]),['trades.count',1],
      ...entryFields.map(name=>['trades.'+name,spec.closed+spec.open]),...exitFields.map(name=>['trades.'+name,spec.closed])]
    if(Object.keys(row.checks??{}).length!==checks.length||checks.some(([name,count])=>
      row.checks[name]?.compared!==count||row.checks[name]?.differences!==0))return false
  }
  const {summary}=report
  return summary?.compared===5973&&summary.differences===0&&summary.chartBars===16&&summary.executed===39&&
    summary.passed===39&&summary.closed===173&&summary.open===19
}

function taiwanMinuteExitEvidence(hash) {
  const file = new URL('pine-taiwan-minute-exits.json', parityDirectory)
  if (!existsSync(file)) return false
  const report = JSON.parse(readFileSync(file, 'utf8'))
  const name = 'pine-tv-taiwan-minute-exits-20261125.json'
  if (!/^[a-f0-9]{64}$/.test(report.runtime_sha256) || hash && report.runtime_sha256 !== hash || report.fixture !== name) return false
  const fixture = taiwanSiteReplayFixture(report, name, '8ba6faecf1d0677e6234b00ab35bef7aa878a017730d4d14a105b88ba0209eb1')
  if (fixture?.captures.length !== 23 || report.cases?.length !== fixture.captures.length || report.symbol !== fixture.symbol ||
      fixture.strategyTradeTimeResolution !== 'minute' ||
      report.inputs.minute_api !== '5bbe8f89a1a0ad0092f7b4fe5d99fff4255d7277f4dfccf71c270134a6c8e847') return false
  if (report.held?.length !== fixture.held.length || fixture.held.some((spec, index) => {
    const row = report.held[index]
    return row.id !== spec.id || row.reason !== spec.reason || row.time >= spec.first || !row.differences?.length
  })) return false
  const matchesArchive = (filename, checksum) => {
    const archive = new URL('../testdata/' + filename, parityDirectory)
    return existsSync(archive) && sha256(gunzipSync(readFileSync(archive))) === checksum
  }
  for (const capture of [...fixture.captures, ...fixture.held, ...fixture.earlierExports]) {
    if (!matchesArchive(capture.trades_file, capture.trades_sha256)) return false
  }
  for (const capture of [...fixture.held, ...fixture.earlierExports]) {
    if (!matchesArchive(capture.file, capture.csv_sha256)) return false
  }
  const tradeFields = ['side', 'open', 'qty', 'entryDate', 'entryId', 'entryPrice',
    'exitDate', 'exitId', 'exitPrice', 'pnl', 'commission', 'duration']
  const candleCounts = {}
  let totalFields = 0, totalTrades = 0
  for (const [i, spec] of fixture.captures.entries()) {
    const row = report.cases[i]
    const plots = spec.version >= 5 ? [...fixture.plots, fixture.closeTimePlot] : fixture.plots
    const checks = [...plots.map(plot => [plot, spec.bars]), ['trades.count', 1], ...tradeFields.map(key => ['trades.' + key, spec.closed])]
    const compared = checks.reduce((sum, [, count]) => sum + count, 0)
    if (['id', 'version', 'timeframe', 'verify', 'close', 'recalculate', 'exportRows', 'tradeRows', 'csv_sha256', 'trades_sha256']
        .some(key => row[key] !== spec[key]) || row.status !== 'model' || row.prepared !== true || row.differences !== 0 ||
        row.source_sha256 !== fixture.sources[spec.id].sha256 || row.chartBars !== spec.bars || spec.open !== 0 ||
        row.observedTrades !== spec.closed || row.expectedClosed !== spec.closed || row.expectedOpen !== 0 ||
        row.compared !== compared || Object.keys(row.checks ?? {}).length !== checks.length ||
        checks.some(([key, count]) => row.checks[key]?.compared !== count || row.checks[key]?.differences !== 0)) return false
    if (candleCounts[spec.timeframe] !== undefined && candleCounts[spec.timeframe] !== spec.bars) return false
    candleCounts[spec.timeframe] = spec.bars
    totalFields += compared
    totalTrades += spec.closed
  }
  const { summary, diagnostics } = report
  return summary?.compared === totalFields && summary.differences === 0 && summary.closed === totalTrades &&
    summary.passed === fixture.captures.length && summary.executed === fixture.captures.length &&
    Object.keys(candleCounts).length === 6 && Object.entries(candleCounts).every(([frame, bars]) => summary.candleCounts?.[frame] === bars) &&
    summary.diagnostics === fixture.diagnostics.length && diagnostics?.length === fixture.diagnostics.length &&
    fixture.diagnostics.every((spec, i) => diagnostics[i].id === spec.id && diagnostics[i].matched === true &&
      diagnostics[i].source_sha256 === fixture.sources[spec.id].sha256 && diagnostics[i].site?.status === 'diagnostic' &&
      diagnostics[i].site?.prepared === false && /time_close.*not available/i.test(diagnostics[i].site.message))
}

function taiwanRequestBudgetEvidence(hash, nested=false) {
  const reportName = nested ? 'pine-taiwan-nested-requests' : 'pine-taiwan-request-budget'
  const file = new URL(reportName+'.json', parityDirectory)
  if (!existsSync(file)) return false
  const report = JSON.parse(readFileSync(file,'utf8'))
  const name = reportName.replace('pine-','pine-tv-')+'-20261125.json'
  if (!/^[a-f0-9]{64}$/.test(report.runtime_sha256) || hash && report.runtime_sha256 !== hash || report.fixture !== name) return false
  const digest = nested ? '5ba90296680385c5ffdadf7df9c2a1571910ed766a707d549736bc3b25feab61' :
    'c15a5171a4e856c52f1616b6f237618cf0e40b7d15f0e9ef0a60a49ced874341'
  const fixture = taiwanSiteReplayFixture(report, name, digest, {
    cross: ['testdata/pine-tv-taiwan-self-actions-20261124-3321-1D-v6-history.csv.gz','00317e5f8f6b34d22a838cb7fcdec47b18c2e5a67a8ca25f2759e4a9966c22b4'],
    ...(!nested && { splits: ['internal/httpapi/pine_split_notices.json','621f8c258271502baaf1242e31162d514f82f1500f3c1c736e59fd6f88995f0e'] }),
  })
  const [captures, diagnostics, values] = nested ? [14,10,848] : [24,26,928]
  if (fixture?.captures.length !== captures || fixture.diagnostics.length !== diagnostics || report.cases?.length !== fixture.captures.length ||
    report.diagnostics?.length !== fixture.diagnostics.length || report.symbol !== fixture.symbol || report.timeframe !== fixture.timeframe ||
    report.first !== fixture.first || report.last !== fixture.last ||
    report.inputs.period_daily_api !== '814d88ca5ac0db8eafd5d82d90fe79090b2941be3770f8c145ee11ba30ab427e') return false
  for (const [i, spec] of fixture.captures.entries()) {
    const row = report.cases[i]
    if (['id','version','mode','csv_sha256'].some(key => row[key] !== spec[key]) || row.status !== 'model' || row.prepared !== true ||
      row.source_sha256 !== fixture.sources[spec.id].sha256 || row.bars !== 16 || row.compared !== spec.plots.length * row.bars ||
      row.differences !== 0 || Object.keys(row.checks??{}).length !== spec.plots.length ||
      spec.plots.some(plot => row.checks[plot]?.compared !== row.bars || row.checks[plot]?.differences !== 0)) return false
  }
  for (const [i, spec] of fixture.diagnostics.entries()) {
    const row = report.diagnostics[i]
    const message = spec.phase==='compile' ? /Script requests too many securities: 41\. The limit is 40/ : /too many unique.*(?:limit:|limit is)\s*40\b/i
    if (['id','version','mode'].some(key => row[key] !== spec[key]) ||
      ['phase','code','at','message'].some(key => row.expected?.[key] !== spec[key]) ||
      row.source_sha256 !== fixture.sources[spec.id].sha256 || row.matched !== true || row.site?.status !== 'diagnostic' ||
      row.site.phase !== spec.phase || !message.test(row.site.message)) return false
  }
  const { summary, unusedCrossFields } = report
  return summary?.compared === values && summary.differences === 0 && summary.rendered === captures && summary.matchedDiagnostics === diagnostics &&
    summary.chartBars === 16 && summary.crossBars === 16 && unusedCrossFields?.length === 1 &&
    unusedCrossFields[0].time === fixture.last && unusedCrossFields[0].field === 'volume' &&
    unusedCrossFields[0].tradingView === 181088 && unusedCrossFields[0].site === null
}

function taiwanZigZagEvidence(hash) {
  const file=new URL('pine-taiwan-zigzag.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  const name='pine-tv-taiwan-zigzag-20261125.json'
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash||report.fixture!==name)return false
  const fixture=taiwanSiteReplayFixture(report,name,'c63d65f68ca4ea663d026ab1f42254d491117feaf54f428cfc5ddbe0cd5fa94b',{
    library:['testdata/pine-tv-library-TradingView-ZigZag-9.pine','21f16843d632bc0642a959e6e703780596e7f0ca2ce70f8f9e739d5f6f7c0d92'],
    cross:['testdata/pine-tv-taiwan-self-actions-20261124-3321-1D-v6-history.csv.gz','00317e5f8f6b34d22a838cb7fcdec47b18c2e5a67a8ca25f2759e4a9966c22b4'],
  })
  if(fixture?.captures.length!==15||report.cases?.length!==15||fixture.diagnostics.length!==8||report.diagnostics?.length!==8||
     report.symbol!==fixture.symbol||report.inputs.library!==fixture.library.sha256||
     report.inputs.period_daily_api!=='814d88ca5ac0db8eafd5d82d90fe79090b2941be3770f8c145ee11ba30ab427e'||
     report.inputs.minute_api!=='5bbe8f89a1a0ad0092f7b4fe5d99fff4255d7277f4dfccf71c270134a6c8e847')return false
  for(const [i,spec] of fixture.captures.entries()){
    const row=report.cases[i]
    if(['id','version','variant','timeframe','csv_sha256','warmup'].some(key=>row[key]!==spec[key])||
       row.source_sha256!==fixture.sources[spec.id].sha256||row.chartBars!==spec.rows)return false
    if(spec.id==='v6-trend-30'){
      if(row.status!=='inputs'||row.inputs?.length!==16)return false
      continue
    }
    if(row.status!=='model'||row.prepared!==true||row.differences!==0||row.compared!==spec.rows*spec.plots.length||
       Object.keys(row.checks??{}).length!==spec.plots.length||
       spec.plots.some(key=>row.checks[key]?.compared!==spec.rows||row.checks[key]?.differences!==0))return false
    if(spec.variant.startsWith('trend')){
      const pivots=spec.timeframe==='1D'?5:8
      if(row.drawings?.pivots!==pivots||row.drawings.lines!==pivots||row.drawings.labels!==pivots||row.drawings.differences!==0)return false
    }
  }
  for(const [i,spec] of fixture.diagnostics.entries()){
    const row=report.diagnostics[i]
    if(row.id!==spec.id||row.version!==spec.version||row.source_sha256!==fixture.sources[spec.id].sha256||!row.matched||
       ['phase','line','col','code','message'].some(key=>row.expected?.[key]!==spec[key])||
       row.site?.phase!=='compile'||row.site.status!=='diagnostic'||row.site.message!==spec.message)return false
  }
  const summary=report.summary
  return summary?.rendered===14&&summary.compared===4224&&summary.differences===0&&summary.drawnPivots===26&&
    summary.drawingDifferences===0&&summary.matchedDiagnostics===8&&summary.crossBars===16
}

function taiwanZigZagPeriodEvidence(hash) {
  const file=new URL('pine-taiwan-zigzag-periods.json',parityDirectory)
  const name='pine-tv-taiwan-zigzag-periods-20261126.json'
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash||report.fixture!==name||report.passed!==true)return false
  const fixture=taiwanSiteReplayFixture(report,'pine-tv-taiwan-zigzag-20261125.json','c63d65f68ca4ea663d026ab1f42254d491117feaf54f428cfc5ddbe0cd5fa94b',{
    periods:['testdata/'+name,'0192a12f551c6afa375a192db4c7fec3079497b900642af97e6d0645df280cff'],
    library:['testdata/pine-tv-library-TradingView-ZigZag-9.pine','21f16843d632bc0642a959e6e703780596e7f0ca2ce70f8f9e739d5f6f7c0d92'],
  },'periods')
  if(fixture?.captures.length!==16||report.cases?.length!==16||report.symbol!==fixture.symbol||
     report.inputs.period_daily_api!=='814d88ca5ac0db8eafd5d82d90fe79090b2941be3770f8c145ee11ba30ab427e'||
     report.inputs.minute_api!=='5bbe8f89a1a0ad0092f7b4fe5d99fff4255d7277f4dfccf71c270134a6c8e847')return false
  const timeframes=['1','5','10','15','30','60','1W','1M']
  if([5,6].some(version=>timeframes.some(timeframe=>
    fixture.captures.filter(spec=>spec.version===version&&spec.timeframe===timeframe).length!==1)))return false
  for(const [i,spec] of fixture.captures.entries()){
    const row=report.cases[i], drawings=row.drawing
    if(['version','timeframe','period','first','activeFirst','last','csv_sha256'].some(key=>row[key]!==spec[key])||
       row.source_sha256!==fixture.sources[spec.version].sha256||row.status!=='model'||
       row.prepared!==true||row.rendered!==true||row.inputs?.length!==0||row.siteBars!==spec.bars||
       row.compared!==spec.values*fixture.plots.length||row.differences!==0||
       fixture.plots.some(plot=>row.checks?.[plot]?.compared!==spec.values||row.checks[plot].differences!==0)||
       drawings?.lines!==spec.lines||drawings.labels!==spec.labels||drawings.text?.compared!==spec.labels||
       drawings.geometry?.compared!==2+5*spec.lines+3*spec.labels||drawings.geometry.differences?.length!==0||
       drawings.text.differences?.length!==0||['inputs','values','drawings','text'].some(key=>row.logComparison?.[key]!==0))return false
  }
  const {totals}=report
  return totals?.runs===16&&totals.bars===1598&&totals.values===30040&&totals.pivots===234&&totals.geometry===1904&&totals.labels===234&&
    ['differences','inputDifferences','geometryDifferences','labelDifferences'].every(key=>totals[key]===0)
}

function taiwanZigZagInputEvidence(hash) {
  const file=new URL('pine-taiwan-zigzag-inputs.json',parityDirectory)
  const name='pine-tv-taiwan-zigzag-inputs-20261126.json'
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash||report.fixture!==name||
     report.method!=='stock-intraday-zigzag-native-recaptures'||report.verifiedSubset!==true)return false
  const original=taiwanSiteReplayFixture(report,'pine-tv-taiwan-zigzag-20261125.json','c63d65f68ca4ea663d026ab1f42254d491117feaf54f428cfc5ddbe0cd5fa94b',{
    recapture:['testdata/'+name,'fe4a09c55d1e712f5f361584cad1c683566bc302b09f637008c6cf080b8d6989'],
    library:['testdata/pine-tv-library-TradingView-ZigZag-9.pine','21f16843d632bc0642a959e6e703780596e7f0ca2ce70f8f9e739d5f6f7c0d92'],
  })
  if(!original||report.inputs.period_daily_api!=='814d88ca5ac0db8eafd5d82d90fe79090b2941be3770f8c145ee11ba30ab427e'||
     report.inputs.minute_api!=='5bbe8f89a1a0ad0092f7b4fe5d99fff4255d7277f4dfccf71c270134a6c8e847')return false
  const fixture=JSON.parse(readFileSync(new URL('../testdata/'+name,parityDirectory),'utf8'))
  for(const spec of [fixture.rerun,fixture.minuteAudit,fixture.objectLogs.observed,fixture.objectLogs.paired]){
    const capture=new URL('../testdata/'+spec.file,parityDirectory)
    if(!existsSync(capture)||sha256(gunzipSync(readFileSync(capture)))!==spec.csv_sha256)return false
    if(spec.program){
      const source=new URL('../testdata/'+spec.program.file,parityDirectory)
      if(!existsSync(source)||sha256(readFileSync(source))!==spec.program.sha256)return false
    }
  }
  const {earlierReplay,latestReplay,objectReplay,nativeRequest,siteRequest,matchedSiteRequest}=report.diagnostic??{}
  const matched=(row,count)=>row?.status==='model'&&row.prepared===true&&row.rendered===true&&row.compared===count&&row.differences===0
  return report.changedNativeInputs?.length===3&&report.changedNativePlots?.length===18&&report.priorSiteInputs?.length===16&&
    report.latestSiteInputs?.length===15&&report.minuteInputs?.length===124&&report.siteAggregation?.length===0&&
    report.nativeAggregation?.length===2&&report.siteTrendComparedOnIdenticalInputs===false&&report.passed===false&&
    [earlierReplay,latestReplay,objectReplay].every(row=>matched(row,360)&&row.drawings?.differences===0&&
      row.drawings.lines===6&&row.drawings.labels===6&&row.drawings.unobservedPivots?.join()==='2')&&
    [latestReplay,objectReplay].every(row=>row.recordedDrawings?.geometry.compared===50&&
      row.recordedDrawings.geometry.differences.length===0&&row.recordedDrawings.text.compared===6&&row.recordedDrawings.text.differences.length===0)&&
    [[nativeRequest,5054],[siteRequest,5131]].every(([row,count])=>row?.status==='model'&&row.prepared===true&&
      row.rendered===true&&row.logs?.parents===24&&row.logs.compared===count&&row.logs.differences?.length===0)&&
    matchedSiteRequest?.compared===1931&&matchedSiteRequest.differences?.length===0&&matchedSiteRequest.parents===9
}

function taiwanZigZagProjectionEvidence(hash) {
  const name='pine-tv-taiwan-zigzag-projections-20261125.json'
  const file=new URL('pine-taiwan-zigzag-projections.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash||report.fixture!==name)return false
  const fixture=taiwanSiteReplayFixture(report,name,'2394cd6882462470db474214a7996834a439ca20187f2835513ee9cf36052f5b',{
    library:['testdata/pine-tv-library-TradingView-ZigZag-9.pine','21f16843d632bc0642a959e6e703780596e7f0ca2ce70f8f9e739d5f6f7c0d92'],
  })
  if(fixture?.captures.length!==5||report.cases?.length!==5||fixture.diagnostics.length!==6||report.diagnostics?.length!==6||
     report.symbol!==fixture.symbol||report.inputs.warmup!==fixture.warmup.csv_sha256||
     report.inputs.period_daily_api!=='814d88ca5ac0db8eafd5d82d90fe79090b2941be3770f8c145ee11ba30ab427e'||
     report.inputs.minute_api!=='5bbe8f89a1a0ad0092f7b4fe5d99fff4255d7277f4dfccf71c270134a6c8e847')return false
  const warmup=new URL('../testdata/'+fixture.warmup.file,parityDirectory)
  if(!existsSync(warmup)||sha256(gunzipSync(readFileSync(warmup)))!==fixture.warmup.csv_sha256)return false
  const expected=[[167,1029,26,2],[174,1086,26,1],[57,179,0],[57,179,14],[57,11,0]]
  for(const [i,spec] of fixture.captures.entries()){
    const row=report.cases[i], source=fixture.sources[spec.source]
    const [inputs,compared,missing,projected]=expected[i]
    const checks=Object.values(row.checks??{})
    if(['id','first','last','bars','logs','csv_sha256'].some(key=>row[key]!==spec[key])||
       row.version!==source.version||row.source_sha256!==source.sha256||row.status!=='model'||
       row.inputs?.compared!==inputs||row.inputs.missing!==0||row.inputs.differences!==0||
       row.totals?.compared!==compared||row.totals.missing!==missing||row.totals.differences!==0||
       checks.some(check=>check.differences!==0)||
       checks.reduce((sum,check)=>sum+check.compared,0)!==compared||
       checks.reduce((sum,check)=>sum+check.missing,0)!==missing)return false
    if(projected!==undefined&&(row.drawing?.pivots!==10||row.drawing.projected!==projected||
       row.drawing.dashed!==projected||row.checks['line.coordinates']?.compared!==10||
       row.checks['label.coordinates']?.compared!==10))return false
  }
  for(const [i,spec] of fixture.diagnostics.entries()){
    const row=report.diagnostics[i], {site,native}=row
    if(row.id!==spec.id||row.source_sha256!==fixture.sources[spec.source].sha256||row.matched!==true||
       ['phase','bar','time','line','column','message'].some(key=>native?.[key]!==spec[key])||
       JSON.stringify(native.stack)!==JSON.stringify(spec.stack)||site?.status!=='diagnostic'||
       site.phase!==spec.phase||site.time!==spec.time||site.message?.replace(/^Error on bar \d+: /,'')!==spec.message)return false
  }
  const summary=report.summary
  return summary?.compared===2484&&summary.missing===66&&summary.differences===0&&summary.passed===5&&
    summary.pivots===20&&summary.projected===3&&summary.diagnostics===6
}

function taiwanZigZagUpdateEvidence(hash) {
  const name='pine-tv-taiwan-zigzag-updates-20261125.json'
  const file=new URL('pine-taiwan-zigzag-updates.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash||report.fixture!==name)return false
  const fixture=taiwanSiteReplayFixture(report,name,'d9cd0aae828850a8daf52060ac47fe116ba47d64d0068a90776f546eaa778bd7',{
    library:['testdata/pine-tv-library-TradingView-ZigZag-9.pine','21f16843d632bc0642a959e6e703780596e7f0ca2ce70f8f9e739d5f6f7c0d92'],
  })
  if(fixture?.captures.length!==39||fixture.lanes?.length!==3||report.cases?.length!==3||report.symbol!==fixture.symbol||
     report.inputs.period_daily_api!=='814d88ca5ac0db8eafd5d82d90fe79090b2941be3770f8c145ee11ba30ab427e'||
     report.inputs.minute_api!=='5bbe8f89a1a0ad0092f7b4fe5d99fff4255d7277f4dfccf71c270134a6c8e847')return false
  for(const [name,warmup] of Object.entries(fixture.warmup)){
    const source=new URL('../testdata/'+warmup.file,parityDirectory)
    if(report.inputs['warmup_'+name]!==warmup.csv_sha256||!existsSync(source)||
       sha256(gunzipSync(readFileSync(source)))!==warmup.csv_sha256)return false
  }
  const expected={
    daily:{logs:3151,missing:98,drawings:287,pivots:124,projections:23,closes:6},
    'minute-wide':{logs:8040,missing:225,drawings:686,pivots:298,projections:42,closes:3},
    'minute-matched':{logs:7390,missing:201,drawings:640,pivots:278,projections:39,closes:3},
  }
  const exactChecks=(items,compared,missing)=>{
    const checks=Object.values(items??{})
    return checks.every(check=>check.differences===0)&&
      checks.reduce((n,check)=>n+check.compared,0)===compared&&checks.reduce((n,check)=>n+check.missing,0)===missing
  }
  const matched=(run,counts,frames,executions)=>run?.status==='model'&&run.executions===executions&&run.models===frames&&
    run.totals?.compared===counts.logs&&run.totals.missing===counts.missing&&run.totals.differences===0&&
    run.drawings?.compared===counts.drawings&&run.drawings.missing===0&&run.drawings.differences===0&&
    run.drawings.pivots===counts.pivots&&run.drawings.projections===counts.projections&&
    exactChecks(run.checks,counts.logs,counts.missing)&&exactChecks(run.drawingChecks,counts.drawings,0)&&
    run.checks['log.frame']?.compared===frames&&run.drawingChecks['line.coordinates']?.compared===counts.pivots&&
    run.drawingChecks['label.coordinates']?.compared===counts.pivots
  for(const [i,spec] of fixture.lanes.entries()){
    const row=report.cases[i],counts=expected[spec.id],tail=fixture.captures.filter(c=>c.lane===spec.id).at(-1)
    if(!counts||['id','timeframe','initialBars','updates','siteUpdates'].some(key=>row[key]!==spec[key])||
       row.source_sha256!==fixture.sources[spec.id].sha256||row.exports!==spec.captures||row.last!==tail?.last||
       row.inputs?.warmup?.compared!==61||row.inputs.warmup.differences!==spec.warmupDifferences||
       row.inputs.chart?.compared!==spec.initialBars*7+1||row.inputs.chart.differences!==0||
       row.nativeUpdates!==spec.updates-spec.siteUpdates||row.snapshots?.length!==spec.updates||
       row.snapshots.filter(snapshot=>snapshot.siteThrough!==null).length!==spec.siteUpdates||
       row.snapshots.filter(snapshot=>snapshot.confirmed&&snapshot.siteThrough!==null).length!==counts.closes||
       row.snapshots.filter(snapshot=>snapshot.isNew).length!==counts.closes||
       !matched(row.run,counts,spec.updates+1,spec.initialBars+spec.updates))return false
    if(spec.warmupDifferences){
      const [difference]=row.inputs.warmupDifferences??[]
      const [example]=difference?.examples??[]
      if(row.inputs.warmupDifferences?.length!==1||difference.field!=='warmup.volume'||difference.examples.length!==1||
         example.time!==Date.parse('2026-11-12T09:00:00+08:00')||example.expected!==7549000||example.actual!==7553000)return false
    }
    if(spec.id==='daily'&&!matched(row.combined,{logs:3145,missing:98,drawings:155,pivots:67,projections:12},7,22))return false
  }
  const summary=report.summary
  return summary?.passed===3&&summary.modelFrames===71&&summary.updates===68&&summary.siteUpdates===47&&summary.nativeUpdates===21&&
    summary.logs?.compared===18581&&summary.logs.missing===524&&summary.logs.differences===0&&
    summary.drawings?.compared===1613&&summary.drawings.differences===0
}

function taiwanLibraryEvidence(hash) {
  const file=new URL('pine-taiwan-libraries.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash)return false
  const fixture=equityCaptureEvidence(report,{
    native:['testdata/pine-tv-taiwan-library-20261124.json','d37731562a3e240e7dea9140c6a279de0aa0fe408f4e7890a1f0874c0ac2cffa'],
    site:['testdata/pine-site-taiwan-lower-timeframes-20261124.json.gz','bbe6e98fd6486c1d993c61454be31eceb081baa5509de5ccf6df45cb1ab35cd5'],
    daily:['testdata/pine-site-taiwan-self-actions-20261124.json.gz','57dc1f0f0d99172a434c470eeaae566258e07e94173ee77becf26055779f7b81'],
    calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
  })
  if(fixture?.captures.length!==11||report.cases?.length!==11||report.inputs.library!==fixture.sources[fixture.library].sha256||
    report.inputs.minute_api!=='32c745ff42f6036720f5aef3d341901a795ef01586b5ec4d24dad68cbf0a1e6f')return false
  if(report.inputs.ta14){
    const prior=new URL('../testdata/pine-site-taiwan-ta14-20261127-before.json',parityDirectory)
    if(report.inputs.ta14Before!=='dbd810e990afd1149ec2adb20c4565f5c83968dcad3ad5dbb9ce73f4e35fa11d'||
      !existsSync(prior)||sha256(readFileSync(prior))!==report.inputs.ta14Before)return false
    for(const symbol of ['2330','3321']){
      const csv=new URL('../testdata/pine-tv-taiwan-lower-timeframes-20261124-'+symbol+'-1-v6.csv.gz',parityDirectory)
      if(!existsSync(csv)||sha256(gunzipSync(readFileSync(csv)))!==report.inputs.nativeMinutes?.[symbol])return false
    }
  }
  for(const [i,spec] of fixture.captures.entries()){
    const row=report.cases[i],before=report.baseline?.cases?.[i]
    if(row.id!==spec.id||before?.id!==spec.id)return false
    if(spec.family==='ta'){
      if(before.status!=='source')return false
      // Archived builds only had the native logs. A new replay also needs both
      // pinned imports and an identified minute stream for the nested requests.
      if(row.status==='source'&&!report.inputs.ta14)continue
      const imported=(run,path)=>run?.reads?.some(read=>read.join('/')===path)
      const model=(run,available=spec.rows)=>Number.isInteger(available)&&available>0&&run?.status==='model'&&
        run.rows===available&&run.settings?.metadata?.differences===0&&
        run.totals?.compared===spec.rows*30&&imported(run,'library/TradingView/ta/14')&&
        imported(run,'library/TradingView/RelativeValue/3')&&imported(run,'bars/'+spec.symbol+'/1')
      const detail=row.ta14, tsmc=spec.symbol==='TWSE_DLY:2330'
      const archive=detail?.native
      if(row.status!=='replayed'||!model(archive)||detail?.site?.parents?.expected!==spec.rows||
        !model(detail.site.replay,detail.site.parents.actual)||
        report.inputs.ta14!=='6f92f49c988fe037403611d988c8e8ca84bbe8fde74bde2fa52ffdc4abae5180'||
        report.inputs.relativeValue3!=='b214b53ac29a7d732d9da4b5deee0ee3ab0a678163e8254095b60fda01b15a7e'||
        report.inputs.nativeMinutes?.[spec.symbol.split(':').at(-1)]!==(tsmc?
          'c884798d76e0c8562dd9965af1c4656ee130c0cb231ebbd8ff9f48511a395d1e':'2f5ff58efd43ad3506577c870afcf2d46397265a190201c4b062c243b1891da3'))return false
      if(tsmc){
        if(detail.minuteRevisions?.length!==2)return false
        const digests=['e44f3f262fe39c17ef81046b3c57cee492a828a97120a952ca0d407487a32ad0',
          '9a6cf2c7080ae16180afbec1339402fee3e36dcd2fd022295516abd6f20e1507']
        for(const [j,rev] of detail.minuteRevisions.entries()){
          const raw=new URL('../testdata/'+rev.file,parityDirectory)
          if(rev.sha256!==digests[j]||!existsSync(raw)||sha256(gunzipSync(readFileSync(raw)))!==rev.sha256||
            rev.replacedParents!==24||rev.suppliedMinutes!==[694,693][j]||!model(rev.replay))return false
        }
        if(detail.minuteRevisions[0].replay.totals.differences!==0)return false
      }else if(archive.totals.differences!==0)return false
      continue
    }
    const library=spec.family==='relative',width=library?16:20
    if(row.native?.status!=='model'||row.native.rows!==spec.rows||row.native.settings?.metadata?.differences!==0||
      row.native.totals?.compared!==spec.rows*width||row.native.totals.differences!==0)return false
    if(library&&(!row.native.reads?.some(read=>read.join('/')==='library/TradingView/RelativeValue/4')||
      before.status!=='diagnostic'||!before.message?.includes("resolution 'false'")))return false
    if(!library&&!(before.differences>0))return false
    if(row.site?.matching>0&&(row.site.status!=='model'||row.site.totals?.compared!==row.site.matching*width||row.site.totals.differences))return false
  }
  const {native,site}=report.summary??{}
  return native?.compared===4800&&native.differences===0&&site?.compared===2164&&site.differences===0
}

function taiwanChartTypeEvidence(hash) {
  const file=new URL('pine-taiwan-chart-types.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file))
  const fixture='pine-tv-taiwan-chart-types-20261127.json'
  const digest='dd2ae84e816cbf96d44133fde34c2df4b714451a7053c66a379a7d31ddcfa6d6'
  const bytes=verifiedTaiwanReplayInput(fixture,digest)
  if(!bytes||report.fixture!==fixture||report.fixture_sha256!==digest||report.passed!==true||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256)return false
  const spec=JSON.parse(bytes)
  const read=ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)
  const daily=read(spec.dailyReference)
  if(!daily||!read(spec.minuteReference)||!Object.values(spec.programs).every(read)||
    !Object.values(spec.directPrograms).every(read)||report.cutoff!==spec.cutoff)return false
  const site=JSON.parse(daily).site
  if(report.site?.file!==site.file||report.site?.sha256!==site.sha256||!read(site))return false
  if(report.cases?.length!==7||report.diagnostics?.length!==4||report.nativeOnly?.length!==4)return false
  const flags=['standard','heikinashi','kagi','linebreak','pnf','range','renko']
  for(const ref of spec.captures){
    const packed=verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    if(!packed||sha256(gunzipSync(packed))!==ref.csv_sha256)return false
    if(!['standard','heikinashi'].includes(ref.chartStyle)){
      const r=report.nativeOnly.find(x=>x.chartStyle===ref.chartStyle)
      const mask=1<<flags.indexOf(ref.chartStyle)
      const values=[...flags.map(s=>Number(s===ref.chartStyle)),mask,mask]
      if(!r||r.csv_sha256!==ref.csv_sha256||r.version!==ref.version||r.bars!==ref.rows||
        r.uniqueFlags?.length!==1||JSON.stringify(r.uniqueFlags[0])!==JSON.stringify(values))return false
      continue
    }
    const row=report.cases.find(r=>r.kind===(ref.kind??'function')&&r.version===ref.version&&
      r.timeframe===ref.timeframe&&r.chartStyle===ref.chartStyle)
    const n=ref.timeframe==='30'?134:299
    const columns=ref.columns.slice(1)
    if(!row||row.csv_sha256!==ref.csv_sha256||row.status!=='model'||row.bars!==n||
       row.excludedBars?.length!==ref.rows-n||row.totals?.compared!==n*columns.length||row.totals?.differences!==0||
       !columns.every(name=>row.checks?.[name]?.compared===n&&row.checks[name].missing===0&&row.checks[name].differences===0)||
       row.first!==(n===299?1756774800000:1793667600000)||row.last!==(n===299?1795654800000:1795669200000))return false
    const styles=ref.kind==='direct'?['HeikenAshi','PriceBreak','Renko','Kagi','PnF']:['HeikenAshi']
    if(!styles.every(style=>row.reads?.some(([kind,id])=>kind==='bars'&&id.includes('BarSet'+style))))return false
  }
  return spec.diagnostics.every((d,i)=>{
    const row=report.diagnostics[i]
    return row?.version===d.version&&row.matched&&row.prepared===false&&row.status==='diagnostic'&&
      row.actual==='第 '+d.line+' 行，第 '+d.column+' 欄：'+d.message
  })
}

function taiwanTimeframeArgumentEvidence(hash) {
  const file=new URL('pine-taiwan-timeframe-arguments.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file))
  const manifest='pine-tv-taiwan-timeframe-arguments-20261127.json'
  const digest='04758202fd17fdcce4d39087ae21e7b158e2b1ed6214892debaf8ca49f520900'
  const bytes=verifiedTaiwanReplayInput(manifest,digest)
  if(!bytes||report.fixture!==manifest||report.fixture_sha256!==digest||!report.passed||
     !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256)return false
  const spec=JSON.parse(bytes),daily=verifiedTaiwanReplayInput(spec.dailyReference.file,spec.dailyReference.sha256)
  if(!daily||report.cutoff!==spec.cutoff||report.cases?.length!==spec.captures.length||
     report.diagnostics?.length!==spec.diagnostics.length||report.compileDiagnostics?.length!==spec.compileDiagnostics.length)return false
  const site=JSON.parse(daily).site
  if(report.site?.file!==site.file||report.site.sha256!==site.sha256||!verifiedTaiwanReplayInput(site.file,site.sha256))return false
  const hasSource=(r,ref)=>r?.version===ref.version&&r.source_sha256===ref.source_sha256&&verifiedTaiwanReplayInput(ref.program,ref.source_sha256)
  for(const [index,ref] of spec.captures.entries()){
    const row=report.cases[index],csv=verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    if(!hasSource(row,ref)||!csv||sha256(gunzipSync(csv))!==ref.csv_sha256||row.csv_sha256!==ref.csv_sha256||
       row.kind!==ref.kind||row.bars!==11||row.first!==1794445200000||row.last!==1795654800000)return false
    for(const lane of [row.native,row.site]){
      if(lane?.status!=='model'||lane.totals?.compared!==11*ref.columns.length||lane.totals.differences!==0||
        !ref.columns.every(name=>lane.checks?.[name]?.compared===11&&lane.checks[name].differences===0&&
          lane.checks[name].missing===(name==='Input seconds'?2:name==='1 tick'?11:0)))return false
    }
  }
  for(const ref of spec.diagnostics){
    const row=report.diagnostics.find(r=>r.version===ref.version&&r.kind===ref.kind)
    const [,body,bar,line]=ref.body.match(/^(Error on bar (\d+): .+) at #main\(\):(\d+)$/)
    const expected=ref.title.split(': ')[1]+' · '+body+'（第 '+line+' 行）'
    if(!hasSource(row,ref)||row.body!==ref.body||row.title!==ref.title||row.actual!==expected||!row.matched||
       row.time!==({0:1794445200000,2:1794790800000,5:1795050000000})[bar]||row.precedingStatus!==(bar==='0'?null:'model'))return false
  }
  return spec.compileDiagnostics.every((ref,i)=>{
    const row=report.compileDiagnostics[i]
    return hasSource(row,ref)&&row.prepared===false&&row.matched&&row.actual==='第 '+ref.line+' 行，第 '+ref.column+' 欄：'+ref.message
  })
}

function taiwanTradeValueEvidence(hash,version) {
  const manifest='pine-tv-taiwan-trade-values-20261128.json'
  const digest='b343ef3bc9e93822c4e1a559ca2fd522736882aad9d9195d8e1b90392aebecb3'
  const raw=verifiedTaiwanReplayInput(manifest,digest)
  const prior=verifiedTaiwanReplayInput('pine-site-taiwan-trade-values-20261128-before.json','7b3678ccdba40638c5a1a8ad08fbf636410a4cb5bdb6fb69e1d23cbc3a204332')
  const file=new URL('pine-taiwan-trade-values.json',parityDirectory)
  if(!raw||!prior||!existsSync(file))return
  const spec=JSON.parse(raw),before=JSON.parse(prior),report=JSON.parse(readFileSync(file))
  const checked=ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)
  if(!checked(spec.site)||report.manifest!==manifest||report.manifest_sha256!==digest||before.manifest_sha256!==digest||
     report.site?.sha256!==spec.site.sha256||report.through!==spec.through||!version&&!report.passed||
     !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash||
     !Array.isArray(report.cases)||!Array.isArray(before.cases))return
  const selected=rows=>(rows??[]).filter(c=>!version||c.version===version)
  const captures=selected(spec.captures), errors=selected(spec.diagnostics)
  if(!captures.length||selected(report.cases).length!==captures.length||selected(before.cases).length!==captures.length||
     selected(report.diagnostics).length!==errors.length||selected(before.diagnostics).length!==errors.length)return
  for(const ref of captures){
    const matches=c=>c.version===ref.version&&c.kind===ref.kind
    const c=report.cases.find(matches),previous=before.cases.find(matches),packed=checked(ref),ledger=checked(ref.trades)
    const columns=ref.kind==='precision'?[...spec.columns,...spec.precisionColumns]:spec.columns
    if(!packed||!ledger||!checked(ref.source)||c?.source_sha256!==ref.source.sha256||
       c.kind!==ref.kind||c.version!==ref.version||c.csv_sha256!==ref.csv_sha256||c.trades_sha256!==ref.trades.csv_sha256||
       previous?.kind!==ref.kind||previous.version!==ref.version||
       previous.totals?.differences!==({gross:0,percent:0,fixed:19,precision:83})[ref.kind]||
       c.status!=='model'||c.matchedInputBars!==300||c.totals?.compared!==columns.length*300||
       c.totals.differences!==0||c.totals.missing!==3428||c.ledger?.totals?.compared!==82||
       c.ledger.totals.differences!==0||c.fills?.length!==6||c.fills.filter(trade=>trade.open).length!==1)return
    const csv=gunzipSync(packed),trades=gunzipSync(ledger)
    if(sha256(csv)!==ref.csv_sha256||sha256(trades)!==ref.trades.csv_sha256)return
    const [header,...rows]=csv.toString('utf8').trimEnd().split(/\r?\n/).map(row=>row.split(','))
    const time=header.indexOf('time')
    if(time<0||rows.length!==ref.rows||Number(rows[0][time])*1000!==ref.first||Number(rows.at(-1)[time])*1000!==ref.last)return
    if(!columns.every((name,i)=>{
      const col=header.indexOf(name),check=c.checks?.[name]
      if(col<0||!check)return false
      const valid=rows.filter(row=>row[col]!=='')
      const timeOf=row=>row?Number(row[time])*1000:null
      const valueOf=row=>row[col]===''?null:Number(row[col])
      return check.compared===300&&check.differences===0&&Number.isFinite(check.maxError)&&
        check.maxError<=1e-12&&check.missing===rows.length-valid.length&&
        check.firstValid===timeOf(valid[0])&&check.lastValid===timeOf(valid.at(-1))&&
        c.first?.[i]===valueOf(rows[0])&&c.last?.[i]===valueOf(rows.at(-1))
    }))return
    const [tradeHeader,...pairs]=trades.toString('utf8').trimEnd().split(/\r?\n/).map(row=>row.split(','))
    const amounts=[['commission','Commission TWD',1],['pnl','Net PnL TWD',1],
      ['maxRunup','Favorable excursion TWD',1],['maxDrawdown','Adverse excursion TWD',-1]]
    if(pairs.length!==c.fills.length*2||!amounts.every(([field,title,sign])=>{
      const col=tradeHeader.indexOf(title)
      return col>=0&&c.ledger.checks?.[field]?.compared===6&&c.ledger.checks[field].differences===0&&
        c.fills.every((trade,i)=>pairs[i*2+1][col]!==''&&Number.isFinite(trade[field])&&
          Math.abs(trade[field]-sign*Number(pairs[i*2+1][col]))<=0.0050000001)
    }))return
  }
  const diagnostics=new Set()
  for(const ref of errors){
    const matches=c=>c.version===ref.version&&c.field===ref.field
    const row=report.diagnostics.find(matches),old=before.diagnostics.find(matches)
    if(!checked(ref.source)||row?.version!==ref.version||row.field!==ref.field||row.source_sha256!==ref.source.sha256||
       !row.matched||row.prepared!==false||row.status!=='diagnostic'||row.actual!==row.expected||
       row.actual!=='第 '+ref.line+' 行，第 '+ref.column+' 欄：'+ref.message||
       old?.version!==ref.version||old.field!==ref.field||old.matched)return
    diagnostics.add(ref.version+'/'+ref.field)
  }
  return {diagnostics}
}

function taiwanTradeRecordEvidence(hash) {
  const manifest='pine-tv-taiwan-trade-records-20261127.json'
  const digest='48bb88c7e5858394e823386d5615003babc503968377a194166a0fac94602b6a'
  const raw=verifiedTaiwanReplayInput(manifest,digest)
  const reportFile=new URL('pine-taiwan-trade-records.json',parityDirectory)
  if(!raw||!existsSync(reportFile))return false
  const spec=JSON.parse(raw),report=JSON.parse(readFileSync(reportFile))
  const verified=ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)
  const prior=verifiedTaiwanReplayInput('pine-site-taiwan-trade-records-20261127-before.json',
    '862b1a83fd406db604b75c22be360062c8542fc9f3f71a70dc947528a142e836')
  if(!prior||!verified(spec.site)||!report.passed||report.manifest!==manifest||report.manifest_sha256!==digest||
     report.site?.sha256!==spec.site.sha256||report.through!==spec.through||
     !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash||
     report.cases?.length!==6||report.diagnostics?.length!==4)return false
  const before=JSON.parse(prior)
  const previousPlots={standard:8,empty:49,trailing:45},previousLedger={standard:0,empty:2,trailing:1}
  if(before.manifest_sha256!==digest||before.cases.some(c=>c.totals.differences!==previousPlots[c.kind]||
      c.ledger.totals.differences!==previousLedger[c.kind])||before.diagnostics.some(c=>c.matched))return false
  if(!spec.diagnostics.every((ref,i)=>{
    const row=report.diagnostics[i]
    return verified(ref.source)&&row?.version===ref.version&&row.field===ref.field&&row.source_sha256===ref.source.sha256&&
      row.matched&&row.status==='diagnostic'&&row.prepared===false&&row.actual==='第 '+ref.line+' 行，第 '+ref.column+' 欄：'+ref.message
  }))return false
  return spec.captures.every((ref,i)=>{
    const c=report.cases[i],chart=verified(ref),ledger=verified(ref.trades)
    if(!chart||!ledger||!verified(ref.source)||
       c?.kind!==ref.kind||c.version!==ref.version||c.status!=='model'||c.matchedInputBars!==ref.rows||
       c.source_sha256!==ref.source.sha256||c.csv_sha256!==ref.csv_sha256||c.tradeCsv_sha256!==ref.trades.csv_sha256||
       c.totals?.compared!==8400||c.totals.differences!==0||c.totals.missing!==2314||
       c.ledger?.totals?.compared!==70||c.ledger.totals.differences!==0||c.fills?.length!==6||
       c.ledger.checks?.entrySignal?.compared!==6||c.ledger.checks.entrySignal.differences!==0||
       c.ledger.checks?.exitSignal?.compared!==5||c.ledger.checks.exitSignal.differences!==0||
       c.fills.filter(t=>t.open).length!==1)return false
    const tradeCSV=gunzipSync(ledger)
    if(sha256(tradeCSV)!==ref.trades.csv_sha256)return false
    const [tradeHeader,...trades]=tradeCSV.toString('utf8').trimEnd().split(/\r?\n/).map(line=>line.split(','))
    const signal=tradeHeader.indexOf('Signal'),price=tradeHeader.indexOf('Price TWD')
    if(signal<0||price<0||trades.length!==2*c.fills.length||!c.fills.every((fill,i)=>{
      const exit=trades[2*i],entry=trades[2*i+1]
      return fill.entry&&(fill.entry.comment||fill.entry.id)===entry[signal]&&fill.entry.price===Number(entry[price])&&
        (fill.open?exit[signal]==='Open':fill.exit&&(fill.exit.comment||fill.exit.id)===exit[signal]&&fill.exit.price===Number(exit[price]))
    }))return false
    const csv=gunzipSync(chart)
    if(sha256(csv)!==ref.csv_sha256)return false
    const [header,...rows]=csv.toString('utf8').trimEnd().split(/\r?\n/).map(line=>line.split(','))
    const time=header.indexOf('time')
    if(time<0||rows.length!==ref.rows)return false
    return spec.columns.every((name,index)=>{
      const column=header.indexOf(name),check=c.checks?.[name]
      if(column<0||!check)return false
      const valid=rows.filter(row=>row[column]!=='')
      const timeOf=row=>row?Number(row[time])*1000:null
      const valueOf=row=>row[column]===''?null:Number(row[column])
      return check.compared===rows.length&&check.differences===0&&check.maxError===0&&check.missing===rows.length-valid.length&&
        check.firstValid===timeOf(valid[0])&&check.lastValid===timeOf(valid.at(-1))&&
        c.first?.[index]===valueOf(rows[0])&&c.last?.[index]===valueOf(rows.at(-1))
    })
  })
}

function tsmcFilingShareEvidence(hash) {
  const manifest='pine-tv-tsmc-filing-shares-20261127.json'
  const digest='125f7908a8a152d9a4756dfaf051b16e735282ae7d532f0bd74b26257f35b91f'
  const raw=verifiedTaiwanReplayInput(manifest,digest),file=new URL('pine-tsmc-filing-shares.json',parityDirectory)
  if(!raw||!existsSync(file))return false
  const spec=JSON.parse(raw),report=JSON.parse(readFileSync(file))
  const verified=ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)
  const basis=new URL('../internal/httpapi/'+spec.basis.file,parityDirectory)
  if(!report.passed||report.manifest!==manifest||report.manifest_sha256!==digest||report.financialCutoff!==spec.through||
     report.source?.sha256!==spec.api.sha256||
     !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash||
     !existsSync(basis)||sha256(readFileSync(basis))!==spec.basis.sha256||
     ![spec.site,spec.warmup.site,spec.warmup.native,spec.statementInputs,spec.previousInputs,spec.previousNative,
       spec.previousChartInputs,spec.baseline,spec.baselineManifest,spec.api].every(verified))return false
  const baseline=verifiedTaiwanReplayInput('pine-site-tsmc-filing-shares-20261127-previous.json',
    '473da8ae0d2b12762f2e40d90a6864bce49d94026798decc754696a0a9cff8ae')
  if(!baseline||JSON.parse(baseline).cases.some(c=>c.totals.differences!==41))return false
  if(report.diagnostics?.length!==3||!spec.diagnostics.every((ref,i)=>{
    const row=report.diagnostics[i]
    return verified(ref.source)&&row?.version===ref.version&&row.status==='diagnostic'&&row.prepared===false&&row.matched&&
      row.actual==='第 '+ref.line+' 行，第 '+ref.column+' 欄：'+ref.message
  }))return false
  const verifiedCapture=ref=>{
    const csv=verified(ref)
    return csv&&verified(ref.source)&&sha256(gunzipSync(csv))===ref.csv_sha256
  }
  if(report.cases?.length!==3||!spec.captures.every((ref,i)=>{
    const c=report.cases[i]
    if(!verifiedCapture(ref)||c?.version!==ref.version||c.matchedInputBars!==ref.rows||c.warmup!==1756688400000||
       c.csv_sha256!==ref.csv_sha256||c.totals?.compared!==3000||c.totals.differences!==0||c.totals.missing!==885)return false
    return spec.columns.every(name=>{
      const field=c.checks?.[name],sparse=name.endsWith(' event')
      return field?.compared===ref.rows&&field.differences===0&&field.missing===(sparse?295:0)&&
        field.firstValid===(sparse?1759194000000:ref.first)&&field.lastValid===(sparse?1790730000000:ref.last)
    })
  }))return false
  if(report.historyControls?.length!==2||!spec.historyControls.every((ref,i)=>{
    const c=report.historyControls[i],limited=ref.id==='limited'
    return verifiedCapture(ref)&&c?.id===ref.id&&c.csv_sha256===ref.csv_sha256&&c.source_sha256===ref.source.sha256&&
      c.rows===ref.rows&&c.firstIndex===(limited?0:7555)&&c.siteIndex===(limited?0:1)&&
      c.relativeIndex?.compared===ref.rows&&c.relativeIndex.differences===0&&ref.columns.every(name=>{
        const field=c.checks?.[name]
        return field?.compared===ref.rows&&field.differences===(!limited&&name==='history index'?ref.rows:0)
      })
  }))return false
  const archive=report.archivedCharts
  return archive?.cases?.length===4&&archive.matched?.compared===1196&&archive.matched.missing===608&&
    archive.matched.differences===0&&archive.differentInputs?.compared===0&&
    archive.cases.every(c=>c.status==='model'&&c.excluded.length===(c.id.endsWith('1D')?1:0))
}

function taiwanPriceArrowEvidence(hash) {
  const manifest='pine-tv-taiwan-price-arrows-20261127.json'
  const digest='d5c8f2e06445df9d93d50a22a47b7a5c031c14c3642ea811c5da9e6fa7057f14'
  const raw=verifiedTaiwanReplayInput(manifest,digest), file=new URL('pine-taiwan-price-arrows.json',parityDirectory)
  if(!raw||!existsSync(file))return false
  const spec=JSON.parse(raw), report=JSON.parse(readFileSync(file))
  if(!report.passed||report.manifest!==manifest||report.manifest_sha256!==digest||report.cases?.length!==6||
     !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256||
     ![spec.site,spec.calendar].every(ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)))return false
  return spec.captures.every((ref,i)=>{
    const sample=report.cases[i], packed=verifiedTaiwanReplayInput(ref.file,ref.sha256)
    if(!packed||sha256(gunzipSync(packed))!==ref.csv_sha256||!verifiedTaiwanReplayInput(ref.source.file,ref.source.sha256)||
       sample?.version!==ref.version||sample.csv_sha256!==ref.csv_sha256||sample.matchedInputBars!==ref.rows)return false
    return spec.columns.every(name=>{
      const check=sample.checks?.[name], moved=name==='reverse arrow'
      return check?.compared===ref.rows&&check.differences===0&&check.maxError===0&&check.missing===(moved?33:0)&&
        check.firstValid===(moved?1756861200000:ref.first)&&check.lastValid===ref.last
    })
  })
}

// Later exchange reports can add new days. Every row observable at the
// archived cutoff, including any newly inserted earlier symbol-day, must
// still match the reference dataset.
export function exchangeDaysMatch(ref,archive,through) {
  const path = new URL('../internal/httpapi/'+ref.file,parityDirectory)
  if (!existsSync(path)) return false
  const bytes = readFileSync(path)
  if (sha256(bytes) === ref.sha256) return true
  const old = verifiedTaiwanReplayInput(archive,ref.sha256)
  if (!old) return false
  const projection = {}
  for (const [symbol,rows] of Object.entries(JSON.parse(gunzipSync(bytes)))) {
    const relevant = rows.filter(r => r.date <= through)
    if (relevant.length) projection[symbol] = relevant
  }
  return isDeepStrictEqual(projection,JSON.parse(gunzipSync(old)))
}

function taiwanExchangeVolumeEvidence(hash) {
  const manifest='pine-tv-taiwan-exchange-volume-20261127.json'
  const digest='81322e6bb381a2a0375721ca4befa86c88901c5d3426fe5848a620a7f4fcf1a0'
  const raw=verifiedTaiwanReplayInput(manifest,digest), file=new URL('pine-taiwan-exchange-volume.json',parityDirectory)
  if(!raw||!existsSync(file))return false
  const spec=JSON.parse(raw), r=JSON.parse(readFileSync(file))
  if(!r.passed||r.manifest!==manifest||r.manifest_sha256!==digest||r.cases?.length!==3||
     !/^[a-f0-9]{64}$/.test(r.runtime_sha256)||hash&&hash!==r.runtime_sha256)return false
  for(const ref of [spec.site,spec.beforeAdjustment,spec.official,spec.corporateActions,spec.previous])
    if(!verifiedTaiwanReplayInput(ref.file,ref.sha256))return false
  if (!exchangeDaysMatch(spec.exchangeDays,'pine-site-taiwan-exchange-block-days-20261127.json.gz',spec.through)) return false
  const priceTerms = new URL('../internal/httpapi/'+spec.priceTerms.file,parityDirectory)
  if (!existsSync(priceTerms) || sha256(readFileSync(priceTerms)) !== spec.priceTerms.sha256) return false
  const split=spec.splits
  if(![split,split.source,split.site,split.exchange2022].every(ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256))||
     r.splits?.rows!==300||r.splits.totals?.compared!==1500||r.splits.totals.differences!==0||
     r.splits.totals.missing!==598||!split.columns.every((name,i)=>{
       const check=r.splits.checks?.[name]
       return check?.compared===300&&check.differences===0&&check.missing===(i<2?299:0)
     }))return false
  const previous=JSON.parse(verifiedTaiwanReplayInput(spec.previous.file,spec.previous.sha256))
  return spec.captures.every((ref,i)=>{
    const c=r.cases[i], data=verifiedTaiwanReplayInput(ref.file,ref.sha256)
    if(!data||!verifiedTaiwanReplayInput(ref.source.file,ref.source.sha256)||c.source_sha256!==ref.source.sha256||
       c.file!==ref.file||c.chart!==ref.chart||c.site?.rows!==ref.rows)return false
    const csv=gunzipSync(data)
    if(sha256(csv)!==ref.csv_sha256)return false
    const lines=csv.toString('utf8').trimEnd().split(/\r?\n/),header=lines[0].split(','),last=lines.at(-1).split(',')
    const columns=i<2?previous.captures[i].columns.slice(1):spec.symbols.flatMap(s=>
      ['start','end','open','high','low','close','shares'].map(label=>s.split(':')[1]+' '+label))
    if(i<2?!c.repeatedNativeIdentical:c.beforeAdjustment?.totals?.differences!==1010)return false
    return lines.length===ref.rows+1 && c.site.totals?.compared===ref.rows*columns.length && c.site.totals.differences===0 &&
      columns.every(name=>{
        const check=c.site.checks?.[name],value=c.site.last?.[name],idx=header.indexOf(name)
        return idx>=0&&last[idx]!==''&&check?.firstValid===ref.first&&check.compared===ref.rows&&check.missing===0&&
          check.differences===0&&value?.site===value?.native&&value.native===Number(last[idx])
      })
  })
}

function taiwanNestedTickerEvidence(hash) {
  const file=new URL('pine-taiwan-nested-ticker.json',parityDirectory)
  const manifest='pine-tv-taiwan-nested-ticker-20261127.json'
  const digest='68bae0b72e39fbc675712f73027fc6c6f1c5887b954378fb4892d0b927db1349'
  const raw=verifiedTaiwanReplayInput(manifest,digest)
  if(!raw||!existsSync(file))return false
  const spec=JSON.parse(raw),r=JSON.parse(readFileSync(file))
  if(!r.passed||r.fixture!==manifest||r.fixture_sha256!==digest||r.cutoff!==spec.cutoff||
     !/^[a-f0-9]{64}$/.test(r.runtime_sha256)||hash&&r.runtime_sha256!==hash||
     r.source_sha256!==spec.source.source_sha256||!verifiedTaiwanReplayInput(spec.source.program,r.source_sha256)||
     r.cases?.length!==2||r.diagnostics?.length!==5)return false
  for(const key of ['history','recent']){
    const ref=spec[key]
    if(r[key]?.sha256!==ref.sha256||r[key].file!==ref.file||!verifiedTaiwanReplayInput(ref.file,ref.sha256))return false
  }
  if(r.through!=='2026-11-27'||r.closing?.file!=='pine-site-taiwan-nested-ticker-20261127-close.json'||
     r.closing.sha256!=='a6f0c8bf86c19dd85756f5d9625a006421e082639bc4e9aa712278394dc425ad'||
     !verifiedTaiwanReplayInput(r.closing.file,r.closing.sha256))return false
  if(!spec.diagnostics.every((ref,i)=>{
    const d=r.diagnostics[i]
    return verifiedTaiwanReplayInput(ref.program,ref.source_sha256)&&d?.version===ref.version&&
      d.source_sha256===ref.source_sha256&&d.matched&&d.status==='diagnostic'&&d.prepared===false&&
      d.message==='第 '+ref.line+' 行，第 '+ref.column+' 欄：'+ref.message
  }))return false
  return spec.captures.every((ref,i)=>{
    const c=r.cases[i],packed=verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    if(!packed||c?.symbol!==ref.symbol||c.csv_sha256!==ref.csv_sha256||c.excluded?.length!==1||
       c.excluded[0].time!==ref.last||c.closing?.time!==ref.last||c.closing.equalPriceIdAndClock!==12)return false
    const csv=gunzipSync(packed)
    if(sha256(csv)!==ref.csv_sha256)return false
    const last=csv.toString('utf8').trimEnd().split(/\r?\n/).at(-1).split(',')
    if(c.closing.readout?.length!==14||!ref.columns.slice(1).every((name,k)=>{
      const point=c.closing.readout[k]
      return point?.name===name&&point.native===Number(last[k+6])&&
        (name.endsWith(' shares')?point.site===null:point.site===point.native)
    }))return false
    const peer=spec.captures[1-i].symbol
    const diffs=c.excluded[0].differences
    if(diffs?.length!==2||![ref.symbol,peer].every((sym,j)=>diffs[j].symbol===sym&&diffs[j].site===null&&
       diffs[j].field==='volume'&&diffs[j].native===c.closing.readout.find(p=>p.name===(j?'Peer shares':'Chart shares')).native))return false
    return [[c.native,300,ref.last],[c.site,299,1795654800000]].every(([lane,count,lastTime])=>lane?.status==='model'&&lane.rows===count&&
      lane.totals?.compared===count*14&&lane.totals.differences===0&&lane.totals.missing===0&&
      lane.reads?.some(([kind,s,tf])=>kind==='bars'&&s===peer&&tf==='1D')&&
      ref.columns.slice(1).every(name=>{
        const check=lane.checks?.[name]
        return check?.compared===count&&check.missing===0&&check.differences===0&&check.maxError===0&&
          check.firstValid===ref.first&&check.lastValid===lastTime
      }))
  })
}

function taiwanDeclaredMainPeriodEvidence(hash) {
  const file=new URL('pine-taiwan-declared-main-period.json',parityDirectory)
  const manifest='pine-tv-taiwan-declared-main-period-20261127.json'
  const digest='42b01ad0f95b5cd811147d8439c90cd2d345bc2344d66c704b2b3c48ebc5b880'
  const raw=verifiedTaiwanReplayInput(manifest,digest)
  if(!raw||!existsSync(file))return false
  const spec=JSON.parse(raw),r=JSON.parse(readFileSync(file))
  const read=ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)
  if(!r.passed||r.fixture!==manifest||r.fixture_sha256!==digest||!/^[a-f0-9]{64}$/.test(r.runtime_sha256)||
     hash&&hash!==r.runtime_sha256||r.days!==305||r.weeks!==65||r.warmup!==1756083600000||
     r.first!==1756774800000||r.last!==1795654800000||r.cutoff!==spec.cutoff||
     r.formingWeeks?.length!==1||r.formingWeeks[0].time!==1795395600000||r.formingWeeks[0].forming!==true||
     r.formingWeeks[0].volume!==208887109||r.formingWeeks[0].close!==2145||
     r.cases?.length!==2||r.diagnostics?.length!==5)return false
  const daily=read(spec.dailyReference)
  if(!daily||!read(spec.weeklyReference)||!read(spec.calendar)||spec.calendar.sha256!==r.calendar?.sha256)return false
  const site=JSON.parse(daily).site
  if(site.sha256!==r.site?.sha256||site.file!==r.site.file||!read(site))return false
  if(!spec.diagnostics.every((ref,i)=>{
    const d=r.diagnostics[i]
    return verifiedTaiwanReplayInput(ref.program,ref.source_sha256)&&d?.version===ref.version&&
      d.source_sha256===ref.source_sha256&&d.matched&&d.status==='diagnostic'&&d.prepared===false&&
      d.message==='第 '+ref.line+' 行，第 '+ref.column+' 欄：'+ref.message
  }))return false
  return spec.captures.every((ref,i)=>{
    const c=r.cases[i],packed=verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    if(!packed||!verifiedTaiwanReplayInput(ref.program,ref.source_sha256)||c?.gaps!==ref.gaps||
       c.source_sha256!==ref.source_sha256||c.csv_sha256!==ref.csv_sha256||c.rows!==299)return false
    const csv=gunzipSync(packed)
    if(sha256(csv)!==ref.csv_sha256)return false
    const bars=csv.toString('utf8').trimEnd().split(/\r?\n/).slice(1).map(line=>line.split(','))
    const rows=bars.filter(b=>Number(b[0])*1000<=r.last)
    return rows.length===c.rows&&c.excluded?.length===1&&
      bars.slice(rows.length).every((b,j)=>Number(b[0])*1000===c.excluded[j])&&
      [c.site,c.native].every(lane=>lane?.status==='model'&&lane.totals?.differences===0&&
        lane.totals.compared===2392&&lane.totals.missing===(ref.gaps?1888:0)&&
        [[spec.symbol,'1W'],[spec.requestedSymbol,'1D']].every(([s,t])=>
          lane.reads?.some(([kind,symbol,tf])=>kind==='bars'&&symbol===s&&tf===t))&&
        ref.columns.slice(1).every((name,index)=>{
          const check=lane.checks?.[name],valid=rows.filter(row=>row[6+index]!=='')
          return check?.compared===rows.length&&check.differences===0&&check.missing===rows.length-valid.length&&
            check.firstValid===Number(valid[0][0])*1000&&check.lastValid===Number(valid.at(-1)[0])*1000
        }))
  })
}

function taiwanLegacyCalendarDeltaEvidence(hash) {
  const file=new URL('pine-taiwan-legacy-calendar-deltas.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file))
  const manifest='pine-tv-taiwan-legacy-calendar-deltas-20261127.json'
  const digest='fe36f4a7bd35b4ad9e1afcf9ed70b4942f651683475e2c07c4fc2c207b7eb019'
  const bytes=verifiedTaiwanReplayInput(manifest,digest)
  if(!bytes||report.fixture!==manifest||report.fixture_sha256!==digest||report.passed!==true||
     !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash)return false
  const spec=JSON.parse(bytes),read=ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)
  const daily=read(spec.dailyReference)
  if(!daily||!read(spec.weeklyReference)||!read(spec.calendar)||report.calendar?.sha256!==spec.calendar.sha256||
     report.compareThrough!==spec.compareThrough||report.days!==295||report.weeks!==64||report.cases?.length!==5||
     report.first!==1756774800000||report.last!==1795136400000)return false
  const site=JSON.parse(daily).site
  if(report.site?.file!==site.file||report.site?.sha256!==site.sha256||!read(site))return false
  return spec.captures.every((ref,index)=>{
    const c=report.cases[index],packed=verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    const program=verifiedTaiwanReplayInput(ref.program,ref.source_sha256)
    if(!program||!packed||sha256(gunzipSync(packed))!==ref.csv_sha256||c?.id!==ref.id||
       c.version!==ref.version||c.csv_sha256!==ref.csv_sha256||c.source_sha256!==ref.source_sha256)return false
    const [, ...bars]=gunzipSync(packed).toString('utf8').trimEnd().split(/\r?\n/).map(line=>line.split(','))
    const accepted=bars.filter(row=>Number(row[0])*1000<=report.last),excluded=bars.slice(accepted.length)
    if(accepted.length!==295||excluded.length!==5||c.excluded?.length!==5||
       excluded.some((row,i)=>c.excluded[i]?.time!==Number(row[0])*1000||
         c.excluded[i].reason!==(i===4?'afterSiteCutoff':'weekNotClosedAtSiteCutoff')))return false
    const plots=ref.columns.slice(1)
    return [c.site,c.native].every(lane=>lane?.status==='model'&&lane.totals?.compared===2360&&
      lane.totals.differences===0&&lane.totals.missing===(ref.version<3?371:375)&&
      [2025,2026].every(y=>lane.reads?.some(([k,year])=>k==='calendar'&&year===y))&&
      lane.reads?.some(([k,s,tf])=>k==='bars'&&s===spec.requestedSymbol&&tf==='1W')&&
      plots.every((name,i)=>{
        // The first five CSV fields are the chart time and OHLC. The next is
        // the layout's separate Plot column, before this indicator's outputs.
        const valid=accepted.filter(row=>row[6+i]!=='')
        const check=lane.checks?.[name]
        return check?.compared===295&&check.differences===0&&check.missing===295-valid.length&&
          check.firstValid===Number(valid[0][0])*1000&&check.lastValid===Number(valid.at(-1)[0])*1000
      }))
  })
}

function taiwanTimeframeReplayEvidence(hash,suite='timeframe-seconds') {
  const calendar=suite==='calendar-transitions'
  const file=new URL('pine-taiwan-'+suite+'.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file))
  const manifest='pine-tv-taiwan-'+suite+'-20261127.json'
  const digest=calendar?'088b71ba5b73329d9ff0733ac492edf80b4fbe5b7766e0f8969616e5a5a280a1':
    '058f8e647bc265a510d22eb7a32a17af7b298df636f93612b4ee5818117712f3'
  const raw=verifiedTaiwanReplayInput(manifest,digest)
  if(!raw||report.fixture!==manifest||report.fixture_sha256!==digest||report.passed!==true||
     !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256)return false
  const spec=JSON.parse(raw),daily=verifiedTaiwanReplayInput(spec.dailyReference.file,spec.dailyReference.sha256)
  if(report.cutoff!==spec.cutoff||report.cases?.length!==spec.captures.length||!daily||
     !verifiedTaiwanReplayInput(spec.weeklyReference.file,spec.weeklyReference.sha256))return false
  const {site}=JSON.parse(daily)
  if(report.site?.sha256!==site.sha256||report.site.file!==site.file||!verifiedTaiwanReplayInput(site.file,site.sha256))return false
  return spec.captures.every((ref,i)=>{
    const row=report.cases[i],csv=verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    if(!csv||sha256(gunzipSync(csv))!==ref.csv_sha256||!verifiedTaiwanReplayInput(ref.program,ref.source_sha256)||
       row?.version!==ref.version||row.source_sha256!==ref.source_sha256||row.csv_sha256!==ref.csv_sha256)return false
    const bars=calendar?ref.chartBars-1:87, weeks=calendar?ref.requestedWeeks:19
    if(row.bars!==bars||row.weeklyBars!==weeks||row.independentlyExportedClosedWeeks!==weeks-1||
       row.first!==(bars===299?1756774800000:1784682000000)||row.last!==1795654800000)return false
    if(calendar){
      if(row.afterCutoff?.length!==1||row.afterCutoff[0].bar?.time!==ref.last)return false
      const lines=gunzipSync(csv).toString('utf8').trimEnd().split(/\r?\n/)
      const header=lines.shift().split(',')
      const active=lines.map(line=>line.split(',')).filter(c=>Number(c[0])*1000>=row.first&&Number(c[0])*1000<=row.last)
      if(active.length!==bars)return false
      for(const field of ref.columns.filter(name=>name.endsWith('start'))){
        const column=header.indexOf(field), saved=row.positiveBars?.[field]
        if(column<0||!Array.isArray(saved)||!active.every(c=>['0','1'].includes(c[column])))return false
        const expected=active.filter(c=>c[column]==='1').map(c=>Number(c[0])*1000)
        if(expected.length!==saved.length||expected.some((t,j)=>t!==saved[j]))return false
      }
    }else if(row.distinctSeconds!==69)return false
    return [row.native,row.site].every(lane=>lane?.status==='model'&&lane.totals?.compared===bars*ref.columns.length&&
      lane.totals.differences===0&&lane.totals.missing===(calendar?0:37)&&lane.reads?.some(([kind,symbol,tf])=>
        kind==='bars'&&symbol===spec.symbol&&['1W','W'].includes(tf))&&ref.columns.every(name=>{
          const check=lane.checks?.[name],weekly=name==='Requested seconds'
          return check?.compared===bars&&check.differences===0&&check.missing===(weekly?37:0)&&
            check.firstValid===(weekly?1789088400000:row.first)&&check.lastValid===row.last
        }))
  })
}

function taiwanRelativeV3Evidence(hash) {
  const file=new URL('pine-taiwan-relative-v3.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash)return false
  const verified=(name,digest,packed=false)=>{
    const url=new URL('../'+name,parityDirectory)
    if(!existsSync(url))return false
    const bytes=readFileSync(url)
    return sha256(packed?gunzipSync(bytes):bytes)===digest
  }
  const rv='testdata/pine-tv-taiwan-relative-v3-20261127.json',ta='testdata/pine-tv-taiwan-ta14-readout-20261127.json'
  if(report.capture_sha256!=='14c1f0beb8c7aaba7efcc4eac311a176ad1050b318662261286ded799adab767'||
    report.ta14_capture_sha256!=='96f8379d24a197bcc30d25c78bf8b62f8d9bb3eeea0a95cca3b3cbd3df4904d1'||
    !verified(rv,report.capture_sha256)||!verified(ta,report.ta14_capture_sha256)||
    report.site_sha256!=='eeed26afb13ccda47abf34f9ba7a70d01cc7213f3df2503d9b926cacaf508b05'||
    !verified('testdata/pine-tv-taiwan-true-range-20261126.json',report.site_sha256)||
    report.library_sha256!=='b214b53ac29a7d732d9da4b5deee0ee3ab0a678163e8254095b60fda01b15a7e'||
    !verified('internal/httpapi/pine_libraries/RelativeValue-3-compat.pine',report.library_sha256))return false
  const fixture=JSON.parse(readFileSync(new URL('../'+rv,parityDirectory)))
  const daily=JSON.parse(readFileSync(new URL('../'+ta,parityDirectory)))
  if(report.cases?.length!==4||report.ta14_sha256!==fixture.publicTa.sha256||
    !verified('testdata/'+fixture.publicTa.file,report.ta14_sha256)||
    !Object.values(fixture.programs).every(ref=>verified('testdata/'+ref.file,ref.sha256))||
    !verified('testdata/'+daily.program,daily.source_sha256))return false
  for(const [i,ref] of [...fixture.captures,daily].entries()){
    const nested=ref===daily,row=nested?report.ta14Daily:report.cases[i]
    const titles=nested?daily.titles:fixture.titles,prefix=ref.timeframe==='1D'?63:11
    if(row?.program!==ref.program||row.timeframe!==ref.timeframe||row.rows!==ref.rows||row.matching!==prefix||
      !verified('testdata/'+ref.file,ref.csv_sha256,true))return false
    for(const [data,count] of [[row.native,ref.rows],[row.site,prefix]]){
      if(data?.status!=='model'||data.totals?.differences!==0||data.totals.compared!==count*titles.length||
        !titles.every(title=>data.checks?.[title]?.compared===count&&data.checks[title].differences===0)||
        !data.reads?.some(read=>read.join('/')==='library/TradingView/RelativeValue/3')||
        nested&&!data.reads.some(read=>read.join('/')==='library/TradingView/ta/14'))return false
    }
  }
  return report.diagnostic?.matchedFirstBarAndMessage===true&&report.diagnostic.native.code===fixture.diagnostic.code
}

function taiwanLibraryLegendEvidence(hash, rendererHash) {
  const file=new URL('pine-taiwan-library-legend.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file))
  if(![report.runtime_sha256,report.renderer_sha256].every(h=>/^[a-f0-9]{64}$/.test(h))||
    hash&&hash!==report.runtime_sha256||rendererHash&&rendererHash!==report.renderer_sha256||report.cases?.length!==6)return false
  const capture=(name,digest)=>{
    const bytes=verifiedTaiwanReplayInput(name,digest)
    return bytes&&JSON.parse(bytes)
  }
  const ta=capture('pine-tv-taiwan-ta14-readout-20261127.json','96f8379d24a197bcc30d25c78bf8b62f8d9bb3eeea0a95cca3b3cbd3df4904d1')
  const rv=capture('pine-tv-taiwan-relative-v3-20261127.json','14c1f0beb8c7aaba7efcc4eac311a176ad1050b318662261286ded799adab767')
  const formats=capture('pine-tv-taiwan-legend-na-20261127.json','b003ee255baa4fd1daa6093491e19842262ae7c45c3865afefd6d8b1b1b9e9bf')
  if(!ta||!rv||!formats)return false
  const cases=[ta,...rv.captures.filter(r=>r.timeframe==='1D').map(r=>({...r,titles:rv.titles,
    program:rv.programs[r.program].file,source_sha256:rv.programs[r.program].sha256})),...formats.captures]
  return cases.every((ref,index)=>{
    const row=report.cases[index],local=index<3?'2026-11-20':'2026-11-26'
    if(row.source_sha256!==ref.source_sha256||row.csv_sha256!==ref.csv_sha256||row.cutoff!==local||
      row.matchingBars!==(index<3?59:4)||row.rendered?.length!==ref.titles.length||
      !verifiedTaiwanReplayInput(ref.program,ref.source_sha256))return false
    const url=new URL('../testdata/'+ref.file,parityDirectory)
    if(!existsSync(url))return false
    const csv=gunzipSync(readFileSync(url))
    if(sha256(csv)!==ref.csv_sha256)return false
    const [header,...bars]=csv.toString('utf8').trimEnd().split(/\r?\n/).map(line=>line.split(','))
    const sample=bars.find(r=>Number(r[0])*1000===Date.parse(local+'T09:00:00+08:00')),last=bars.at(-1)
    if(!sample||!last)return false
    if(index<3&&row.imports?.join(',')!==(index===0?'ta/14,RelativeValue/3':'RelativeValue/3'))return false
    return ref.titles.every((title,i)=>{
      const col=header.indexOf(title)
      if(col<0||header.lastIndexOf(title)!==col)return false
      const raw=sample[col],rendered=row.rendered[i]
      if(index>=3){
        const original=ref.legend[i]
        const expected=raw===last[col]?original:raw===''?'∅':Number(raw).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})
        return row.expected?.[i]===expected&&rendered===expected
      }
      if(raw==='')return row.expected?.[i]===null&&rendered==='∅'
      const value=Number(raw),actual=Number(rendered.replaceAll(',','').replace('−','-'))
      return row.expected?.[i]===value&&Math.abs(value-actual)<=Math.max(index===0?5.01e-9:5.01e-13,2*Number.EPSILON*Math.abs(value))
    })
  })
}

function taiwanForEvidence(hash) {
  const file=new URL('pine-taiwan-for.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash)return false
  const fixture=equityCaptureEvidence(report,{
    native:['testdata/pine-tv-taiwan-for-20261125.json','2f6259cd940eecb7ee193e59eec43929d721859fb005a24d2aa0e7d2a851704d'],
    site:['testdata/pine-site-taiwan-lower-timeframes-20261124.json.gz','bbe6e98fd6486c1d993c61454be31eceb081baa5509de5ccf6df45cb1ab35cd5'],
    daily:['testdata/pine-site-taiwan-self-actions-20261124.json.gz','57dc1f0f0d99172a434c470eeaae566258e07e94173ee77becf26055779f7b81'],
    calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
  })
  if(!fixture||report.inputs.minute_api!=='32c745ff42f6036720f5aef3d341901a795ef01586b5ec4d24dad68cbf0a1e6f' ||
    report.cases?.length!==fixture.captures.length||report.shortCases?.length!==fixture.shortCaptures.length ||
    report.diagnostics?.length!==fixture.diagnostics.length)return false
  const replayed=(result,compared)=>result?.status==='model'&&result.totals?.compared===compared&&result.totals.differences===0
  for(const [i,spec] of fixture.captures.entries()){
    const row=report.cases[i], modern=spec.fileKind==='Pine Logs', width=modern?13:6
    if(row.id!==spec.id||!replayed(row.native,width*spec.rows)||!replayed(row.site,width*row.site?.matching)||
      (modern&&(row.native.context?.compared!==8*spec.rows+1||row.native.context.differences!==0||row.site.context?.differences!==0)))return false
  }
  for(const [i,spec] of fixture.shortCaptures.entries()){
    const row=report.shortCases[i], compared=spec.times.length*(spec.program==='v6-state'?1:2)
    if(row.id!==spec.id||!replayed(row.native,compared)||!replayed(row.site,compared)||row.site.matching!==spec.times.length)return false
  }
  for(const [i,spec] of fixture.diagnostics.entries()){
    const row=report.diagnostics[i]
    if(row.id!==spec.id||row.status!=='diagnostic'||row.prepared!==(spec.type==='runtime')||
      (spec.type==='runtime'&&(!row.matched||row.message!==spec.message)))return false
    if(spec.program==='v3-int'&&(!row.matched||row.message!==
      `第 ${spec.line} 行，第 ${spec.column} 欄：Pine Script v3 Error at @L${spec.line}:C${spec.column-1}: ${spec.message}`))return false
  }
  const {native,site,shortNative,shortSite}=report.summary??{}
  return native?.compared===11016&&native.differences===0&&site?.compared===8580&&site.differences===0&&
    shortNative?.compared===15&&shortNative.differences===0&&shortSite?.compared===15&&shortSite.differences===0&&
    report.baseline?.summary?.native?.differences===8724
}

function taiwanBooleanEvidence(hash) {
  const file=new URL('pine-taiwan-boolean.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash)return false
  const fixture=equityCaptureEvidence(report,{
    native:['testdata/pine-tv-taiwan-boolean-20261125.json','84aa2d602b4464238da3ad3764b359f15796a29f2edf8b6cbf68eb63979c5ca2'],
    clocks:['testdata/pine-tv-taiwan-for-20261125.json','2f6259cd940eecb7ee193e59eec43929d721859fb005a24d2aa0e7d2a851704d'],
    site:['testdata/pine-site-taiwan-lower-timeframes-20261124.json.gz','bbe6e98fd6486c1d993c61454be31eceb081baa5509de5ccf6df45cb1ab35cd5'],
    daily:['testdata/pine-site-taiwan-self-actions-20261124.json.gz','57dc1f0f0d99172a434c470eeaae566258e07e94173ee77becf26055779f7b81'],
    calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
  })
  if(fixture?.captures.length!==18||fixture.diagnostics.length!==9||report.cases?.length!==18||report.diagnostics?.length!==9||
    report.inputs.minute_api!=='32c745ff42f6036720f5aef3d341901a795ef01586b5ec4d24dad68cbf0a1e6f')return false
  const replayed=(result,spec,bars,warmup)=>result?.status==='model'&&result.totals?.differences===0&&
    result.totals.compared===spec.names.length*bars-warmup&&Object.keys(result.checks??{}).length===spec.names.length&&
    spec.names.every(name=>result.checks[name]?.compared===bars-(name==='TB_fixnan'?warmup:0)&&result.checks[name].differences===0)
  for(const [i,spec] of fixture.captures.entries()){
    const row=report.cases[i],cross=spec.program.startsWith('merge-'),warmup=Number(spec.id==='2330-1D-v4')
    const matching=cross?34:spec.timeframe==='15'?21:spec.rows-1
    if(row.id!==spec.id||row.sourceBars!==(cross?18:0)||row.site?.matching!==matching||
      !replayed(row.native,spec,spec.rows,warmup)||!replayed(row.site,spec,matching,warmup))return false
    if(warmup&&[row.native,row.site].some(result=>result.unverifiedWarmup?.length!==1||
      result.unverifiedWarmup[0].name!=='TB_fixnan'||result.unverifiedWarmup[0].time!==spec.first))return false
  }
  for(const [i,spec] of fixture.diagnostics.entries()){
    const {expected,actual,matched}=report.diagnostics[i]
    if(expected?.program!==spec.program||!matched||actual?.status!=='diagnostic'||actual.phase!=='compile'||
      actual.location?.[0]!==spec.line||actual.location[1]!==spec.column||!actual.message?.endsWith(spec.message))return false
  }
  const {native,site,diagnostics}=report.summary??{}
  return native?.compared===52567&&native.differences===0&&site?.compared===47652&&site.differences===0&&diagnostics===9&&
    report.baseline?.summary?.native?.differences===5738&&report.baseline.summary.site?.differences===5050
}

function taiwanTrendEventEvidence(hash) {
  const file=new URL('pine-taiwan-trend-events.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash)return false
  const fixture=equityCaptureEvidence({inputs:{native:report.manifest_sha256,site:report.siteInputs?.sha256}},{
    native:['testdata/pine-tv-taiwan-trend-events-20261125.json','3dd0fbbc3b6b25606346d4db920cb8d65d419b6cc225e124f7e12ebde2bba1a8'],
    site:['testdata/pine-site-taiwan-trend-events-20261124.json.gz','c677e3d2c223b0850e39718960c5088d9d093c81875ac281539e2627883b2d70'],
  },'native',{exactSource:true})
  if(fixture?.captures.length!==16||report.cases?.length!==16||report.diagnostics?.length!==2||
    report.siteInputs.cutoff!=='2026-11-23')return false
  const replayed=(result,names,bars)=>Number.isInteger(bars)&&bars>0&&result?.status==='model'&&
    result.totals?.compared===names.length*bars&&result.totals.differences===0&&
    names.every(name=>result.checks?.[name]?.compared===bars&&result.checks[name].differences===0)
  for(const [i,spec] of fixture.captures.entries()){
    const row=report.cases[i], nativeBars=row.native?.totals?.compared/spec.names.length
    if(row.id!==spec.id||row.version!==spec.version||row.timeframe!==spec.timeframe||
      !replayed(row.native,spec.names,nativeBars)||!replayed(row.site,spec.names,row.site?.matching)||
      row.native.unverified?.totals?.compared!==(spec.rows-nativeBars)*spec.names.length)return false
  }
  for(const [i,spec] of fixture.diagnostics.entries()){
    const {expected,actual,matched}=report.diagnostics[i]
    if(!matched||expected?.program?.sha256!==spec.program.sha256||actual?.status!=='diagnostic'||actual.phase!=='compile'||
      actual.first?.message!==spec.message||spec.line!==undefined&&(actual.first.line!==spec.line||actual.first.column!==spec.column))return false
  }
  const {native,site,diagnostics}=report.summary??{}
  return native?.compared===180990&&native.differences===0&&site?.compared===79065&&site.differences===0&&diagnostics===2
}

function taiwanPlotOffsetEvidence(hash) {
  const file=new URL('pine-taiwan-plot-offset.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash)return false
  const fixture=equityCaptureEvidence({inputs:report.hashes},{
    native:['testdata/pine-tv-taiwan-plot-offset-20261125.json','abc23c903f588e1fb0fe4f2b0bd2f8d255c0c2031fbb6b0f5474e7a0dca4d797'],
    clocks:['testdata/pine-tv-taiwan-trend-events-20261125.json','3dd0fbbc3b6b25606346d4db920cb8d65d419b6cc225e124f7e12ebde2bba1a8'],
    site:['testdata/pine-site-taiwan-trend-events-20261124.json.gz','c677e3d2c223b0850e39718960c5088d9d093c81875ac281539e2627883b2d70'],
    daily:['testdata/pine-site-taiwan-plot-offset-20261124.json','71f177c832e2880893ac26a20b22ea5c9f48af10cbac5dd6e01dcadcae62826e'],
  },'native',{exactSource:true})
  if(fixture?.captures.length!==17||report.cases?.length!==17||report.diagnostics?.length!==4||
    fixture.future.sha256!==report.hashes.image)return false
  for(const [i,spec] of fixture.captures.entries()){
    const row=report.cases[i]
    if(row.id!==spec.id||row.version!==spec.version||row.timeframe!==spec.timeframe||row.rows!==spec.rows||
      row.native?.status!=='model'||row.site?.status!=='model'||row.native.totals?.differences!==0||
      row.site.totals?.differences!==0||!spec.names.every(name=>row.native.checks?.[name]?.compared===spec.rows&&
        row.native.checks[name].differences===0&&row.site.checks?.[name]?.compared>0&&row.site.checks[name].differences===0))return false
  }
  for(const [i,{program,version,message,line,column}] of fixture.diagnostics.entries()){
    const row=report.diagnostics[i]
    if(!row.matched||row.expected?.program!==program||row.actual?.phase!=='compile'||row.actual.status!=='diagnostic')return false
    if(version===6&&row.actual.message!==`第 ${line} 行，第 ${column} 欄：${message}`)return false
  }
  if(![report.future?.native,report.future?.site].every(row=>row?.matched&&row.days?.join(',')==='2026-11-25,2026-11-26,2026-11-27'&&
    row.projected?.at(-1)?.value===fixture.future.lastForward&&row.marker?.xloc==='bar_index'&&row.fill))return false
  const {native,site,diagnostics}=report.summary??{}
  return native?.compared===26544&&native.differences===0&&site?.compared===19524&&site.differences===0&&diagnostics===4
}

function taiwanOscillatorEvidence(hash) {
  const file=new URL('pine-taiwan-oscillators.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash||report.cutoff!=='2026-11-24')return false
  const fixture=equityCaptureEvidence({inputs:report.hashes},{
    native:['testdata/pine-tv-taiwan-oscillators-20261125.json','60e6342674aba0ebf2d7292277ee52de6e10c20d6be705965dcd5c89c8075c7d'],
    clocks:['testdata/pine-tv-taiwan-trend-events-20261125.json','3dd0fbbc3b6b25606346d4db920cb8d65d419b6cc225e124f7e12ebde2bba1a8'],
    site:['testdata/pine-site-taiwan-trend-events-20261124.json.gz','c677e3d2c223b0850e39718960c5088d9d093c81875ac281539e2627883b2d70'],
    daily:['testdata/pine-site-taiwan-plot-offset-20261124.json','71f177c832e2880893ac26a20b22ea5c9f48af10cbac5dd6e01dcadcae62826e'],
  },'native',{exactSource:true})
  if(fixture?.captures.length!==23||report.cases?.length!==21||report.nativeErrors?.length!==2||report.diagnostics?.length!==3)return false
  const normal=fixture.captures.filter(spec=>!spec.native_error)
  const failures=fixture.captures.filter(spec=>spec.native_error)
  for(const [i,spec] of failures.entries()){
    const row=report.nativeErrors[i]
    if(row.id!==spec.id||row.expected?.message!==spec.native_error.message||
      row.expected.phase!==spec.native_error.phase||row.site?.status!=='diagnostic')return false
  }
  const batch={native:{compared:0,missing:0},site:{compared:0,missing:0}}
  for(const [i,spec] of normal.entries()){
    const row=report.cases[i]
    if(row.id!==spec.id||row.version!==spec.version||row.kind!==spec.kind||row.timeframe!==spec.timeframe||row.rows!==spec.rows)return false
    for(const feed of ['native','site']){
      const result=row[feed]
      if(result?.status!=='model'||result.totals?.differences!==0)return false
      let compared=0,missing=0
      for(const name of spec.names){
        const count=result.checks?.[name]?.compared??0, absent=result.checks?.[name]?.missing??0
        const excluded=Object.values(result.excluded?.[name]??{}).reduce((sum,value)=>sum+value,0)
        if(!Number.isSafeInteger(count)||!Number.isSafeInteger(absent)||absent<0||absent>count||
          count+excluded!==spec.rows||count>0&&result.checks[name].differences!==0)return false
        if(feed==='native'){
          const historicalPrefixMissing=spec.timeframe==='1D'&&['TRS_ATR7','TRS_RSI_INPUT'].includes(name)
          if(count!==(historicalPrefixMissing?0:spec.rows-(spec.timeframe==='1M'?1:0)))return false
        }
        compared+=count
        missing+=absent
      }
      if(compared!==result.totals.compared||missing!==result.totals.missing)return false
      batch[feed].compared+=compared
      batch[feed].missing+=missing
    }
  }
  for(const [i,spec] of fixture.diagnostics.entries()){
    const row=report.diagnostics[i],message=row.site?.message?.replace(/Pine Script v4 Error at @L\d+:C\d+: /,'')
    if(row.expected?.program!==spec.program||row.site?.status!=='diagnostic'||row.site.phase!=='compile'||!row.exact||
      message!==`第 ${spec.line} 行，第 ${spec.column} 欄：${spec.message}`)return false
  }
  const {native,site,diagnostics,exactDiagnostics}=report.summary??{}
  return native?.compared===batch.native.compared&&native.compared===71956&&native.differences===0&&
    native.missing===batch.native.missing&&native.missing===31692&&site?.compared===batch.site.compared&&
    site.compared===37308&&site.differences===0&&site.missing===batch.site.missing&&site.missing===5116&&
    diagnostics===3&&exactDiagnostics===3
}

function taiwanBandEvidence(hash) {
  const file=new URL('pine-taiwan-bands.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash||report.cutoff!=='2026-11-24')return false
  const fixture=equityCaptureEvidence({inputs:report.hashes},{
    native:['testdata/pine-tv-taiwan-bands-20261125.json','e8ffe1bf29077e241c1b88f83ed661510762c9f167a76bcb18d8c9593252887d'],
    clocks:['testdata/pine-tv-taiwan-trend-events-20261125.json','3dd0fbbc3b6b25606346d4db920cb8d65d419b6cc225e124f7e12ebde2bba1a8'],
    site:['testdata/pine-site-taiwan-trend-events-20261124.json.gz','c677e3d2c223b0850e39718960c5088d9d093c81875ac281539e2627883b2d70'],
    daily:['testdata/pine-site-taiwan-plot-offset-20261124.json','71f177c832e2880893ac26a20b22ea5c9f48af10cbac5dd6e01dcadcae62826e'],
  },'native',{exactSource:true})
  if(fixture?.captures.length!==19||report.cases?.length!==19||report.diagnostics?.length!==3)return false
  const totals={native:{compared:0,missing:0},site:{compared:0,missing:0}}
  for(const [i,spec] of fixture.captures.entries()){
    const row=report.cases[i]
    if(row.id!==spec.id||row.version!==spec.version||row.kind!==spec.kind||row.timeframe!==spec.timeframe||row.rows!==spec.rows)return false
    if(spec.kind==='cross'){
      const tf=spec.version===4?'1W':'W',calls=spec.version===4?1:2
      if(![row.reads?.native,row.reads?.site].every(reads=>reads?.length===calls&&
        reads.every(([kind,symbol,period])=>kind==='bars'&&symbol===fixture.symbol&&period===tf)))return false
    }
    for(const type of ['native','site']){
      const result=row[type]
      if(result?.status!=='model'||result.totals?.differences!==0)return false
      let compared=0,missing=0
      for(const name of spec.names){
        const check=result.checks?.[name]
        const count=check?.compared??0,absent=check?.missing??0
        const excluded=Object.values(result.excluded?.[name]??{}).reduce((sum,value)=>sum+value,0)
        if(!Number.isSafeInteger(count)||!Number.isSafeInteger(absent)||absent<0||absent>count||
          count+excluded!==spec.rows||count>0&&check.differences!==0)return false
        const needsOrigin=name.startsWith('TCB_KC_FULL_')&&spec.timeframe!=='1M'
        const withheld=spec.kind==='cross'?2:['1W','1M'].includes(spec.timeframe)?1:0
        if(type==='native'&&count!==(needsOrigin?0:spec.rows-withheld))return false
        compared+=count
        missing+=absent
      }
      if(compared!==result.totals.compared||missing!==result.totals.missing)return false
      totals[type].compared+=compared
      totals[type].missing+=missing
    }
  }
  for(const [i,spec] of fixture.diagnostics.entries()){
    const row=report.diagnostics[i],message=row.actual?.message?.replace(/Pine Script v4 Error at @L\d+:C\d+: /,'')
    if(row.expected?.program!==spec.program||row.actual?.status!=='diagnostic'||row.actual.phase!=='compile'||!row.matched||
      message!==`第 ${spec.line} 行，第 ${spec.column} 欄：${spec.message}`)return false
  }
  const {native,site,diagnosticsMatched}=report.summary??{}
  return native?.compared===totals.native.compared&&native.compared===99898&&native.differences===0&&
    native.missing===totals.native.missing&&native.missing===50798&&site?.compared===totals.site.compared&&
    site.compared===71074&&site.differences===0&&site.missing===totals.site.missing&&site.missing===26252&&diagnosticsMatched===3
}

function taiwanDirectionEvidence(hash) {
  const file=new URL('pine-taiwan-direction.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  const manifest='pine-tv-taiwan-direction-20261125.json'
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash||
     report.fixture!==manifest||report.cutoff!=='2026-11-24T13:30:00+08:00')return false
  const inputs=Object.fromEntries([
    [manifest,'c084c9eb43968759e5ef6eeae9c0bef32b5040c9adc6b7e97eb35108f12a6531'],
    ['pine-tv-taiwan-trend-events-20261125.json','3dd0fbbc3b6b25606346d4db920cb8d65d419b6cc225e124f7e12ebde2bba1a8'],
    ['pine-site-taiwan-trend-events-20261124.json.gz','c677e3d2c223b0850e39718960c5088d9d093c81875ac281539e2627883b2d70'],
    ['pine-site-taiwan-self-actions-20261124.json.gz','57dc1f0f0d99172a434c470eeaae566258e07e94173ee77becf26055779f7b81'],
    ['pine-site-taiwan-plot-offset-20261124.json','71f177c832e2880893ac26a20b22ea5c9f48af10cbac5dd6e01dcadcae62826e'],
    ['pine-site-taiwan-direction-20261124-15.json','d0e975a49a9d0c11a46e96c8d155ec9b51f2c76c670a5bcee628fedf46dc43fe'],
  ].map(([name,digest])=>[name,['testdata/'+name,digest]]))
  const fixture=equityCaptureEvidence({inputs:report.hashes},inputs,manifest,{exactSource:true})
  if(fixture?.captures.length!==33||report.cases?.length!==33||report.diagnostics?.length!==4)return false
  const totals={native:{compared:0,missing:0},site:{compared:0,missing:0}}
  for(const [i,spec] of fixture.captures.entries()){
    const row=report.cases[i]
    if(['id','version','ticker','kind','timeframe','rows'].some(key=>row[key]!==spec[key]))return false
    if(spec.kind==='cross-stock'&&![row.reads?.native,row.reads?.site].every(reads=>
      reads?.length===2&&reads[0].join('/')==='bars/TWSE:3321/1W'&&reads[1].join('/')==='symbol/TWSE:3321'))return false
    for(const side of ['native','site']){
      const result=row[side]
      if(result?.status!=='model'||result.totals?.differences!==0)return false
      let compared=0,missing=0
      for(const name of spec.names){
        const check=result.checks?.[name]
        const count=check?.compared??0,absent=check?.missing??0
        const excluded=Object.values(result.excluded?.[name]??{}).reduce((sum,value)=>sum+value,0)
        if(!Number.isSafeInteger(count)||!Number.isSafeInteger(absent)||count<0||absent<0||absent>count||
           count+excluded!==spec.rows||count>0&&check.differences!==0)return false
        if(spec.kind==='modulo'&&count!==spec.rows)return false
        compared+=count
        missing+=absent
      }
      if(compared!==result.totals.compared||missing!==result.totals.missing)return false
      totals[side].compared+=compared
      totals[side].missing+=missing
    }
  }
  for(const [i,spec] of fixture.diagnostics.entries()){
    const row=report.diagnostics[i],expected=spec.diagnostic.replace(/ at  #main \(\) : \d+$/,'')
    if(row.expected?.program!==spec.program||row.expected?.diagnostic!==spec.diagnostic||row.actual?.status!=='diagnostic'||
       row.actual.phase!=='runtime'||!row.matched||!row.actual.message?.includes(expected))return false
  }
  const {native,site,diagnosticsMatched}=report.summary??{}
  return native?.compared===totals.native.compared&&native.compared===106730&&native.differences===0&&
    native.missing===totals.native.missing&&native.missing===21892&&site?.compared===totals.site.compared&&
    site.compared===67315&&site.differences===0&&site.missing===totals.site.missing&&site.missing===18346&&diagnosticsMatched===4
}

function verifiedTaiwanReplayInput(name,digest) {
  const url=new URL('../testdata/'+name,parityDirectory)
  if(!existsSync(url))return
  const bytes=readFileSync(url)
  if(sha256(bytes)===digest)return bytes
}

function taiwanHourlyArrayEvidence(hash, rendererHash) {
  const file = new URL('pine-taiwan-hourly-arrays.json',parityDirectory)
  if (!existsSync(file)) return
  const bytes = readFileSync(file)
  if (sha256(bytes)!=='e1594d10b1e4e2c7fe8c4fb58ba87ab30d06a96a238c327d1231bea0548a6032') return
  const report = JSON.parse(bytes)
  if ((hash && hash!==report.runtime_sha256) || (rendererHash && rendererHash!==report.renderer_sha256)) return
  const checked = ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)
  const manifest = checked(report.fixture)
  if (!manifest || !checked(report.workspace)) return
  const spec = JSON.parse(manifest)
  if ([spec.source,spec.exports,spec.siteInputs].every(checked)) return report
}

export function taiwanScriptNameEvidence(report,hash) {
  return verifyScriptNames(report,hash,verifiedTaiwanReplayInput)
}

export function taiwanQuoteTableEvidence(report,view,hash,rendererHash) {
  return verifyQuoteTables(report,view,hash,rendererHash,verifiedTaiwanReplayInput)
}

export function taiwanTableRowEvidence(report,view,hash,rendererHash) {
  return verifyTableRows(report,view,hash,rendererHash,verifiedTaiwanReplayInput)
}

export function taiwanTableIndexEvidence(report,view,hash,rendererHash) {
  return verifyTableIndices(report,view,hash,rendererHash,verifiedTaiwanReplayInput)
}

export function taiwanNamedTableCellEvidence(report,hash) {
  const manifest='pine-tv-taiwan-tables-20261126.json', pin='a354cc132e8652c8d2406bc507b9ab22ac90f3a18dd1301c69e2fa086322ad39'
  if(report?.fixture!==manifest || report.inputs?.native!==pin || !/^[a-f0-9]{64}$/.test(report.runtime_sha256) ||
     hash && report.runtime_sha256!==hash)return false
  const bytes=verifiedTaiwanReplayInput(manifest,pin)
  if(!bytes)return false
  const spec=JSON.parse(bytes), capture=spec.captures.find(c=>c.id==='v6'),program=spec.programs[capture.program]
  if(![capture,capture.image,program,spec.stock,spec.calendar,spec.halts].every(ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)) ||
     !['stock','calendar','halts'].every(k=>report.inputs[k]===spec[k].sha256))return false
  const market=report.market, history=market?.history
  if(market?.symbol!==spec.symbol || market.timeframe!==spec.timeframe || !isDeepStrictEqual(market.range,spec.inputRange) ||
     history?.file!=='pine-tv-taiwan-halts-20261124-2330-1D-v6.csv.gz' || history.rows!==454 || report.targetTime!==spec.targetTime)return false
  const quotes=new URL('../testdata/'+history.file,parityDirectory)
  if(history.csv_sha256!=='94899e45ab06fff5030fbe4c0a300b7631d416f35fdbbb7867437ca0eb06fb4f' ||
     !existsSync(quotes) || sha256(gunzipSync(readFileSync(quotes)))!==history.csv_sha256)return false
  const row=report.cases?.find(c=>c.id===capture.id && c.version===6),value=spec.observedLayout.v6.texts[1][0]
  return row?.status==='model' && row.source_sha256===program.sha256 && row.bars===297 &&
    Array.isArray(row.unpaired) && !row.unpaired.includes(spec.targetTime) &&
    row.totals?.compared===1782 && row.totals.differences===0 && row.totals.missing===0 &&
    row.layout?.nativeImage===capture.image.file && row.layout.differences===0 &&
    isDeepStrictEqual(row.layout.checks?.['text.1,0'],{actual:value,expected:value,matched:true})
}

export function taiwanResolutionEvidence(report,hash,rendererHash) {
  try { return assertResolutionEvidence(report,hash,rendererHash,verifiedTaiwanReplayInput) }
  catch { return false }
}

export function taiwanSortIndexEvidence(report,hash) {
  const name='pine-tv-taiwan-arrays-20261125.json', digest='9b4e4e26b6714b611fcd03cb5d02b5c1a8dd8690dc09263136f96b4831402e79'
  if(report?.fixture!==name || report.inputs?.native!==digest || !/^[a-f0-9]{64}$/.test(report.runtime_sha256) ||
    (hash && hash!==report.runtime_sha256))return false
  const fixture=verifiedTaiwanReplayInput(name,digest)
  if(!fixture)return false
  const spec=JSON.parse(fixture), ref=spec.captures.find(c=>c.id==='mutation-v6'), source=spec.sources[ref.id]
  const row=report.cases?.find(c=>c.id===ref.id), check=row?.checks?.text_ord
  if(row?.status!=='model' || row.version!==6 || row.source_sha256!==source.sha256 || row.timeframe!=='1D' ||
    !verifiedTaiwanReplayInput(source.file,source.sha256) || check?.differences!==0 || check.missing!==0 ||
    check.compared!==ref.rows || row.comparedBars!==ref.rows || row.sortIndices?.length!==ref.rows)return false
  const packed=verifiedTaiwanReplayInput(ref.file,ref.sha256)
  const site=verifiedTaiwanReplayInput('pine-site-taiwan-exchange-volume-20261127.json.gz','75fdb8688d26dc6c84ad35ae0d92f6305f35c8595fc366564feb415de250faab')
  if(!packed || !site)return false
  const raw=gunzipSync(packed)
  if(sha256(raw)!==ref.csv_sha256)return false
  const candles=JSON.parse(gunzipSync(site)).instruments.find(s=>'TWSE_DLY:'+s.symbol===spec.symbol).bars
  const byTime=new Map(candles.map(b=>[Date.parse(b.date+'T09:00:00+08:00'),b]))
  const lines=raw.toString('utf8').trimEnd().split(/\r?\n/), index=8+ref.fields.indexOf('text_ord')
  return lines.length===ref.rows && lines.every((line,i)=>{
    const cells=line.split('|'), values=cells.slice(1,8).map(Number)
    const [time]=values, bar=byTime.get(time)
    if(!bar)return false
    const siteBar=[time,Date.parse(bar.date+'T13:25:00+08:00'),bar.open,bar.high,bar.low,bar.close,bar.non_block_volume]
    return JSON.stringify(siteBar)===JSON.stringify(values) &&
      JSON.stringify(row.sortIndices[i])===JSON.stringify([...values,cells[index]])
  })
}

export function taiwanEquityExtremesEvidence(report, hash) {
  return verifyEquityReplay(report,hash,'pine-tv-taiwan-equity-extremes-20261128.json',
    'aac3f6919a57720318424211b584dd51f3d26ad0e15960e952e5d32ed8d71f53')
}

export function taiwanEquityArithmeticEvidence(report, hash) {
  return report?.complete===true && verifyEquityReplay(report,hash,'pine-tv-taiwan-equity-arithmetic-20261128.json',
    '8da919c60634338984e426e04a96fb9131aab4d48d2e9b041168418ce7a0c183')
}

export function taiwanMarginCallEvidence(report, hash) {
  if(report?.complete!==true || !verifyEquityReplay(report,hash,'pine-tv-taiwan-margin-calls-20261128.json',
    '1e3142c3f3e716342846988ca73ed5d015eda56db083549e17d3fad7eb17dd61'))return false
  const large=report.cases.find(c=>c.kind==='size-precision'), repeat=report.cases.find(c=>c.kind==='trade-values')
  // The second native export adds five getters to the same strategy. Its
  // full-precision observations must also describe the original trade list.
  return repeat.tradeAmounts?.compared===276 && repeat.tradeAmounts.differences===0 &&
    large.trades_sha256===repeat.trades_sha256 && JSON.stringify(large.fills)===JSON.stringify(repeat.fills) &&
    Object.entries(large.outputs).every(([name,series])=>series.replay_sha256===repeat.outputs[name]?.replay_sha256)
}

function verifyEquityReplay(report,hash,manifest,digest) {
  if(report?.fixture!==manifest || report.fixture_sha256!==digest || report.withinTolerance!==true ||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256) || (hash && report.runtime_sha256!==hash))return false
  const raw=verifiedTaiwanReplayInput(manifest,digest)
  if(!raw)return false
  const spec=JSON.parse(raw), site=verifiedTaiwanReplayInput(spec.site.file,spec.site.sha256)
  if(!site || report.site_sha256!==spec.site.sha256 || report.through!==spec.through ||
    !Array.isArray(report.cases) || report.cases.length!==spec.captures.length)return false
  const snapshot=JSON.parse(gunzipSync(site))
  const stock=snapshot.instruments.find(s=>'TWSE_DLY:'+s.symbol===spec.symbols[0])
  if(snapshot.through!==spec.through || stock?.bars.length!==spec.calcBarsCount)return false
  const candles=stock.bars.map(b=>[Date.parse(b.date+'T09:00:00+08:00'),Date.parse(b.date+'T13:25:00+08:00'),
    b.open,b.high,b.low,b.close,b.non_block_volume])
  const inputs=sha256(JSON.stringify(candles))
  if(report.candles_sha256!==inputs)return false
  const indexes=new Map(candles.map(([time],i)=>[time,i]))
  const lastTime=candles.at(-1)[0]
  function readCSV(ref) {
    const packed=verifiedTaiwanReplayInput(ref.file,ref.sha256)
    if(!packed)return
    const bytes=gunzipSync(packed)
    if(sha256(bytes)===ref.csv_sha256)return bytes
  }
  let exactTotal=0
  const capturesMatch=spec.captures.every(ref=>{
    const c=report.cases.find(row=>row?.kind===ref.kind)
    if(c?.status!=='model' || c.bars!==ref.chart.rows || c.source_sha256!==ref.source.sha256 ||
      c.csv_sha256!==ref.chart.csv_sha256 || c.trades_sha256!==ref.trades.csv_sha256 ||
      !verifiedTaiwanReplayInput(ref.source.file,ref.source.sha256))return false
    const chart=readCSV(ref.chart), trades=readCSV(ref.trades)
    if(!chart || !trades)return false
    const [titles,...rows]=chart.toString('utf8').trimEnd().split(/\r?\n/).map(line=>line.split(','))
    const col=title=>titles.indexOf(title), time=row=>Number(row[col('time')])*1000
    if(rows.length!==candles.length || time(rows[0])!==ref.chart.first || time(rows.at(-1))!==ref.chart.last)return false
    const nativeCandles=rows.map(row=>[time(row),...['Chart end','open','high','low','close',spec.volumeColumn??'Chart volume'].map(n=>Number(row[col(n)]))])
    if(sha256(JSON.stringify(nativeCandles))!==inputs || !rows.every((row,i)=>Number(row[col(spec.indexColumn??'Chart index')])===i))return false
    let missingValues=0, caseExactDifferences=0
    const columns=[...spec.columns,...(ref.additionalColumns??[])]
    if(JSON.stringify(Object.keys(c.outputs??{}))!==JSON.stringify(columns))return false
    for(const title of columns){
      const idx=col(title), check=c.outputs?.[title]
      if(idx<0 || check?.compared!==rows.length || check.differences!==0 || check.values?.length!==rows.length)return false
      let missing=0, first=null, last=null, maxError=0, exactDifferences=0, firstDifference
      for(const [i,row] of rows.entries()){
        const actual=check.values[i], expected=row[idx]===''?null:Number(row[idx])
        if(expected===null) {
          if(actual!==null)return false
          missing++
        }else{
          if(!Number.isFinite(actual))return false
          if(Number.isSafeInteger(actual)&&Number.isSafeInteger(expected)&&actual!==expected)return false
          first??=time(row)
          last=time(row)
          maxError=Math.max(maxError,Math.abs(actual-expected))
          if(actual!==expected){
            exactDifferences++
            firstDifference??={time:time(row),expected,actual,present:true}
          }
        }
      }
      if(missing!==check.missing || first!==check.firstValid || last!==check.lastValid ||
        maxError>1e-10 || check.maxError!==maxError || check.exactDifferences!==exactDifferences ||
        JSON.stringify(check.firstExactDifference)!==JSON.stringify(firstDifference) ||
        check.replay_sha256!==sha256(JSON.stringify(check.values.map((v,i)=>[candles[i][0],v]))))return false
      missingValues+=missing
      caseExactDifferences+=exactDifferences
    }
    const expected=tradeLedger(trades)
    if(!Array.isArray(c.fills) || c.fills.length!==ref.trades.trades || expected.length!==c.fills.length)return false
    let fields=1 // The fill count is also checked by the replay.
    for(const [i,trade] of expected.entries()){
      const fill=c.fills[i]
      if(!indexes.has(fill?.entry?.time) || (trade.open?fill.exit!=null:!indexes.has(fill?.exit?.time)))return false
      const actual=tradeFields(fill,indexes,lastTime)
      for(const [field,value] of Object.entries(trade)){
        if(!sameTradeField(field,value,actual[field],ref.trades.moneyFormat))return false
        fields++
      }
    }
    if(ref.trades.marginCalls!==undefined){
      const calls=c.fills.filter(fill=>fill.exit?.comment==='Margin call')
      if(calls.length!==ref.trades.marginCalls || new Set(calls.map(fill=>fill.side)).size!==2)return false
    }
    if(columns.includes('Previous profit')){
      const points=rows.map(row=>row.map(cell=>cell===''?null:Number(cell)))
      const amounts=comparePlottedTradeAmounts(c.fills,plottedTradeAmounts(titles,points))
      if(amounts.differences || amounts.compared!==c.tradeAmounts?.compared || c.tradeAmounts.differences!==0)return false
    }
    exactTotal+=caseExactDifferences
    return c.exactPlotDifferences===caseExactDifferences && c.totals?.compared===columns.length*rows.length &&
      c.totals.differences===0 && c.totals.missing===missingValues &&
      c.ledger?.totals?.compared===fields && c.ledger.totals.missing===0 && c.ledger.totals.differences===0
  })
  return capturesMatch && report.exactPlotDifferences===exactTotal && report.complete===(exactTotal===0)
}

export function taiwanCurrencyCodeEvidence(report, hash) {
  const passed=new Set(), manifest='pine-tv-taiwan-currency-codes-20261128.json'
  const digest='dba8e59b8593cc6256a49df6965b9256e15418c86829769d763d1958672a2894'
  if(report?.fixture!==manifest || report.fixture_sha256!==digest || report.status!=='model' ||
     !/^[a-f0-9]{64}$/.test(report.runtime_sha256) || (hash && report.runtime_sha256!==hash))return passed
  const bytes=verifiedTaiwanReplayInput(manifest,digest)
  if(!bytes)return passed
  const spec=JSON.parse(bytes), ref=spec.export
  if(report.source_sha256!==spec.source.sha256 || report.csv_sha256!==ref.csv_sha256 ||
     report.site_sha256!==spec.site.sha256 || report.through!==spec.through ||
     !verifiedTaiwanReplayInput(spec.source.file,spec.source.sha256) || !verifiedTaiwanReplayInput(spec.site.file,spec.site.sha256))return passed
  const packed=verifiedTaiwanReplayInput(ref.file,ref.sha256)
  if(!packed)return passed
  const csv=gunzipSync(packed)
  if(sha256(csv)!==ref.csv_sha256)return passed
  const [header,...rows]=csv.toString('utf8').trimEnd().split(/\r?\n/).map(l=>l.split(','))
  const field=name=>header.indexOf(name), time=row=>Number(row[field('time')])*1000
  const candles=rows.map(r=>[time(r),...['Chart close time','open','high','low','close','Chart volume'].map(n=>Number(r[field(n)]))])
  if(rows.length!==ref.rows || time(rows[0])!==ref.first || time(rows.at(-1))!==ref.last ||
     report.inputs?.compared!==ref.rows || report.inputs.siteRows!==ref.rows || report.inputs.differences?.length!==0 ||
     sha256(JSON.stringify(candles))!==report.inputs.site_sha256 || !Array.isArray(report.seriesTitles))return passed
  function matched(title) {
    const check=report.outputs?.[title], index=field(title)
    if(!check || index<0 || report.seriesTitles.filter(name=>name===title).length!==1 ||
       check.points!==ref.rows || check.compared!==ref.rows || check.differences!==0 || check.maxError!==0)return false
    const points=rows.map(row=>[time(row),row[index]===''?null:Number(row[index])])
    const valid=points.filter(([,value])=>value!==null)
    return valid.length>0 && check.missing===points.length-valid.length &&
      check.firstValid===valid[0][0] && check.lastValid===valid.at(-1)[0] &&
      check.replay_sha256===sha256(JSON.stringify(points))
  }
  if(!['Chart close time','Chart volume','Chart bar index'].every(matched))return passed
  for(const title of header){
    const code=title.match(/^CV ([A-Z]+) \[[^\]]*\]$/)
    if(code && matched(title))passed.add('currency.'+code[1])
  }
  return passed
}

const bookValueSiteFixture = 'pine-site-taiwan-book-value-20261129.json'
const bookValueSiteHash = '519cc3e38506914d6c7f116c0451cd9983252b16e13c057c199358b7e46ed591'
const fiscalRegressionFixture = 'pine-site-taiwan-fiscal-growth-20261129-regressions.json'
const fiscalRegressionHash = '435de8528ebaba98f27f0c76a5510b1e6533db7b6ce2e3ad15c386d7bfe5f21d'

function financialSourceAtRecordedScope(ref) {
  // The client sources are beside this script's directory in a checkout, in
  // the Docker frontend and in the downloadable archive.
  const url = ref.file.startsWith('web/') ? new URL('../'+ref.file.slice(4),import.meta.url) : new URL('../'+ref.file,parityDirectory)
  if (!existsSync(url)) return false
  const contents=readFileSync(url,'utf8').replaceAll('\r\n','\n')
  return sha256(contents)===ref.sha256_lf || quarterlyCatalogRevision(ref,contents,verifiedTaiwanReplayInput)
}

function financialSourceReplayed(ref) {
  return financialSourceAtRecordedScope(ref) || calendarSourceRevision([ref],verifiedTaiwanReplayInput,financialSourceAtRecordedScope) ||
    accountSourceRevision([ref],verifiedTaiwanReplayInput,financialSourceAtRecordedScope) ||
    halfYearSourceRevision(ref,verifiedTaiwanReplayInput,financialSourceAtRecordedScope)
}

export function taiwanHalfYearBalanceEvidence(report,hash) {
  return verifyHalfYearBalances(report,hash,verifiedTaiwanReplayInput,financialSourceAtRecordedScope)
}

export function taiwanQuarterlyPrecisionEvidence(report,view) {
  return verifyQuarterlyPrecision(report,view,verifiedTaiwanReplayInput)
}

export function taiwanFunctionOverloadEvidence(report,view) {
  return verifyFunctionOverloads(report,view,verifiedTaiwanReplayInput)
}

export function taiwanMethodDispatchEvidence(report,view) {
  return verifyMethodDispatch(report,view,verifiedTaiwanReplayInput)
}

export function taiwanCollectionLoopEvidence(report,view) {
  return verifyCollectionLoops(report,view,verifiedTaiwanReplayInput)
}

export function taiwanEquityAccountEvidence(report,view,before,hash,rendererHash) {
  return verifyEquityAccountReplay(report,view,before,hash,rendererHash,verifiedTaiwanReplayInput,financialSourceAtRecordedScope)
}

// The fiscal growth implementation shares the period queries with the older
// endpoints. Retain evidence on this revision only with the original status
// and full response body, including all timestamps, units and missing values.
function fiscalRegressionMatches() {
  const raw = verifiedTaiwanReplayInput(fiscalRegressionFixture, fiscalRegressionHash)
  if (!raw) return false
  const proof = JSON.parse(raw)
  const read = ref => verifiedTaiwanReplayInput(ref.file, ref.sha256)
  if (!proof.sources.every(financialSourceReplayed) || !read(proof.inputs) ||
      proof.previous.file !== bookValueSiteFixture || proof.previous.sha256 !== bookValueSiteHash) return false
  const previous = read(proof.previous), responses = read(proof.responses)
  if (!previous || !responses) return false
  const book = JSON.parse(previous), actual = gunzipSync(responses)
  if (sha256(actual) !== proof.responses.response_sha256 ||
      !isDeepStrictEqual(proof.requests, [book.regressions.responses, book.api.after])) return false
  const expected = []
  for (const ref of proof.requests) {
    const packed = read(ref)
    if (!packed) return false
    const original = gunzipSync(packed)
    if (sha256(original) !== ref.response_sha256) return false
    expected.push(...JSON.parse(original))
  }
  return expected.length === 598 && isDeepStrictEqual(JSON.parse(actual), expected)
}

export function taiwanRegularMinuteEvidence(report,hash,rendererHash) {
  const fixture = 'pine-tv-taiwan-regular-minutes-20261129.json'
  const digest = '8e6d06612363bb03a8de57af5fcbed8b864df9dfd209d49fe63a3c588a8ad829'
  if (report?.fixture !== fixture || report.fixture_sha256 !== digest ||
      hash && report.runtime_sha256 !== hash || rendererHash && report.renderer_sha256 !== rendererHash ||
      sha256(JSON.stringify(report)) !== '7240fedf2e29721ff3a7550f3469aba49cf32ae2024d4c12919926de8462ef53') return
  const read = ref => verifiedTaiwanReplayInput(ref.file,ref.sha256)
  const originals = verifiedTaiwanReplayInput(fixture,digest), warmup = read(report.lookback)
  const market = read(report.market), minutes = read(report.minutes)
  if (!originals || !warmup || !market || !minutes || !read(report.coverage)) return
  const spec = JSON.parse(originals), history = JSON.parse(warmup), prices = JSON.parse(market)
  const input = JSON.parse(minutes), api = read(input.response), marketSources = read(prices.marketFixture)
  if (!read(input.inputs) || !api || !marketSources || !read(prices.additionalPrices) || !read(prices.tape) ||
      !read(spec.source) || !read(history.source) || history.parent.sha256 !== digest) return
  const historyCSV = read(history.capture), rawApi = gunzipSync(api), sources = JSON.parse(marketSources)
  if (!historyCSV || sha256(gunzipSync(historyCSV)) !== history.capture.csv_sha256 ||
      sha256(rawApi) !== input.response.response_sha256 || JSON.parse(rawApi).input_sha256 !== input.inputs.sha256 ||
      ![sources.calendar,...Object.values(sources.sites),...Object.values(sources.minuteSources).flatMap(s => [s.inputs,s.endpoint])].every(read)) return
  if (spec.captures.length !== report.cases.length) return
  const requests = spec.symbols.flatMap(symbol => spec.frames.map(frame => symbol+'/'+frame))
  const seen = new Set()
  let nativeRows = 0, sameInputs = 0, intrabars = 0
  for (const [i,ref] of spec.captures.entries()) {
    const row = report.cases[i], packed = read(ref)
    if (!packed || row.id !== ref.id || row.csv_sha256 !== ref.csv_sha256) return
    const csv = gunzipSync(packed), lines = messagesFromCSV(csv.toString('utf8'))
    if (sha256(csv) !== ref.csv_sha256 || lines.length !== ref.rows ||
        row.control.sameInputs !== lines.length || row.control.output_sha256 !== sha256(JSON.stringify(lines))) return
    for (const result of [row.control,row.site]) {
      if (result.status !== 'model' || result.differences.length || !isDeepStrictEqual(result.requests,requests) ||
          result.sameInputs !== result.matched.host + result.matched.group + result.matched.intrabar) return
    }
    if (seen.has(ref.csv_sha256)) continue
    seen.add(ref.csv_sha256)
    nativeRows += lines.length
    sameInputs += row.site.sameInputs
    intrabars += row.site.matched.intrabar
  }
  return {charts:seen.size,nativeRows,sameInputs,intrabars}
}

export function taiwanMinuteVolumeEvidence(report,hash,rendererHash) {
  const fixture='pine-site-taiwan-trade-minutes-20261203-exchange.json'
  const digest='7a469b92ba299e65cb4e778864f7d5fd4e597cbab837e86beb18878a0eaf2165'
  if (report?.fixture!==fixture || report.fixture_sha256!==digest ||
      hash && hash!==report.runtime_sha256 || rendererHash && rendererHash!==report.renderer_sha256 ||
      sha256(JSON.stringify(report))!=='f338345925ae7e58d0390782c348b050fcdb764c7594d80dbaa5038676298003' ||
      !report.backend.every(financialSourceAtRecordedScope)) return
  const read=ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)
  const raw=verifiedTaiwanReplayInput(fixture,digest)
  if (!raw) return
  const exchange=JSON.parse(raw), parent=read(exchange.base), oldReport=read(exchange.beforeReport)
  const previous=read(exchange.previousExchange), priorOutput=read(exchange.previousVolumeReport)
  if(!previous || !priorOutput || !isDeepStrictEqual(JSON.parse(previous).api,exchange.previousMinuteAPI) ||
    sha256(gunzipSync(priorOutput))!==exchange.previousVolumeReport.response_sha256)return
  if (!parent || !oldReport || ![exchange.official,exchange.exchangeDays,exchange.previousExchangeDays].every(read) ||
      !exchangeDaysMatch({file:'pine_exchange_block_days.json.gz',sha256:exchange.exchangeDays.sha256},
        exchange.exchangeDays.file,exchange.through)) return
  const base=JSON.parse(parent), original=read(base.native)
  if (!original || !read(base.inputs)) return
  const spec=JSON.parse(original), legacy=read(spec.previous)
  if (!legacy || !read(spec.lookback) || !Object.values(spec.sources).every(read)) return
  const earlierNative=JSON.parse(legacy).captures.find(c=>c.file===report.nativeRevisions.before)
  if (!earlierNative || !read(earlierNative)) return
  for (const ref of [...Object.values(exchange.api),...Object.values(exchange.previousMinuteAPI),...Object.values(base.api)]) {
    const packed=read(ref)
    if (!packed) return
    const api=gunzipSync(packed)
    if (sha256(api)!==ref.response_sha256 || JSON.parse(api).input_sha256!==base.inputs.sha256) return
  }
  const refs=[...spec.captures,base.repeat], seen=new Set()
  const requests=spec.symbols.flatMap(symbol=>spec.frames.map(tf=>symbol+'/'+tf))
  const total={charts:0,native:0,site:0,withoutEvidence:0,intrabars:0}
  if (report.cases.length!==refs.length) return
  for (const [i,ref] of refs.entries()) {
    const run=report.cases[i], packed=read(ref)
    if (!packed || run.id!==ref.id || run.csv_sha256!==ref.csv_sha256) return
    const csv=gunzipSync(packed), lines=messagesFromCSV(csv.toString('utf8'))
    if (sha256(csv)!==ref.csv_sha256 || run.control.sameInputs!==lines.length ||
        run.control.output_sha256!==sha256(JSON.stringify(lines))) return
    for (const r of [run.control,run.withoutEvidence,run.site]) {
      if (r.status!=='model' || r.differences.length || !isDeepStrictEqual(r.requests,requests) ||
          r.sameInputs!==r.matched.host+r.matched.group+r.matched.intrabar) return
    }
    if (ref.source!=='crossMonth' || seen.has(ref.csv_sha256)) continue
    seen.add(ref.csv_sha256)
    total.charts++
    total.native+=lines.length
    total.site+=run.site.sameInputs
    total.withoutEvidence+=run.withoutEvidence.sameInputs
    total.intrabars+=run.site.matched.intrabar
  }
  return total
}

export function taiwanMomentumEvidence(report,hash,rendererHash) {
  const fixture='pine-tv-taiwan-momentum-20261129.json'
  const digest='752bbdc623274081a56924e6a0f70cb0818ff8b496b872c48b510b4c819bbd5a'
  if(report?.fixture!==fixture||report.fixture_sha256!==digest||
    (hash&&report.runtime_sha256!==hash)||(rendererHash&&report.renderer_sha256!==rendererHash)||
    sha256(JSON.stringify(report))!=='49c5c5cead25c9bf1e6424e95637b1c988420cfb14d4b824bf7b01f0e16d9e36')return
  const bytes=verifiedTaiwanReplayInput(fixture,digest)
  if(!bytes)return
  const spec=JSON.parse(bytes),read=ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)
  const beforeFile=verifiedTaiwanReplayInput('pine-site-taiwan-momentum-20261129-before.json.gz',
    'a87501d78223ac7282254c51f13e95643adabc2529d8ed42128b6720d36d5197')
  const probes=report.probes,market=read(spec.marketFixture)
  if(!beforeFile||!market||![spec.tape,spec.additionalPrices,...Object.values(spec.sources)].every(read))return
  const before=JSON.parse(gunzipSync(beforeFile))
  if(sha256(JSON.stringify(before))!=='cb27e276dc6d631b436d3212603e7a0a57ec83f9d88d9c64a7f9dea2701a87b9'||
    before.fixture_sha256!==digest||before.diagnostics.some(d=>d.matched))return
  const stocks=JSON.parse(market)
  if(![stocks.calendar,...Object.values(stocks.sites),...Object.values(stocks.minuteSources).flatMap(s=>[s.inputs,s.endpoint])].every(read))return
  const minuteRef=report.additionalMinutes
  if(minuteRef?.file!=='pine-site-taiwan-trade-minutes-20261203-momentum-sources.json'||
    minuteRef.sha256!=='7978208abd7e68728c7ecabe4407b9f4cafa6eacb0cd0b77faa776cdd040a7d0')return
  const minuteManifest=read(minuteRef)
  if(!minuteManifest)return
  const minute=JSON.parse(minuteManifest),endpoint=read(minute.response)
  const previous=read(minute.previous),priorReport=read(minute.priorReport)
  if(!read(minute.inputs)||!endpoint||!previous||!priorReport)return
  const priorMinute=JSON.parse(previous)
  if(!isDeepStrictEqual(priorMinute.inputs,minute.inputs)||!read(priorMinute.response)||
    sha256(JSON.stringify(JSON.parse(gunzipSync(priorReport))))!=='dfdfdf5e3861c919ea05d56fe57ff82492ef21e8dfd3d614e100a8acde56fae9')return
  const response=gunzipSync(endpoint)
  if(sha256(response)!==minute.response.response_sha256||JSON.parse(response).input_sha256!==minute.inputs.sha256)return
  if(probes?.fixture!=='pine-tv-taiwan-momentum-probes-20261129.json'||probes.fixture_sha256!=='070f33bac3f436f9de9afdb8db0891a0ba4a79e257c51e138480de373b189ddc'||
    probes.compiler!=='pine-tv-taiwan-momentum-compiler-20261129.json'||probes.compiler_sha256!=='a6dfeeba0b288110049df9987f5c7c952b5b7b269f39dcc6ced89cf94a614f72')return
  const probeBytes=verifiedTaiwanReplayInput(probes.fixture,probes.fixture_sha256)
  const compilerBytes=verifiedTaiwanReplayInput(probes.compiler,probes.compiler_sha256)
  if(!probeBytes||!compilerBytes)return
  const probe=JSON.parse(probeBytes),compiler=JSON.parse(compilerBytes)
  if(probe.parent.sha256!==digest||compiler.parent.sha256!==probes.fixture_sha256)return
  let nativeRows=0,siteDifferences=0,aligned=0,unavailable=0
  for(const [source,replay] of [[spec,report],[probe,probes]]){
    if(replay.cases.length!==source.captures.length||replay.diagnostics.length!==source.diagnostics.length)return
    for(const [i,ref] of source.captures.entries()){
      const packed=verifiedTaiwanReplayInput(ref.file,ref.packed_sha256??ref.sha256)
      if(!packed)return
      const raw=gunzipSync(packed),lines=messagesFromCSV(raw.toString('utf8')),c=replay.cases[i]
      if(sha256(raw)!==ref.csv_sha256||lines.length!==ref.rows||c.id!==ref.id||c.csv_sha256!==ref.csv_sha256||
        c.native.status!=='model'||c.native.rows!==lines.length||c.native.differences.length||c.native.changes.length||
        sha256(JSON.stringify(lines))!==c.native.sha256)return
      nativeRows+=lines.length
      if(c.site.status==='unavailable')unavailable++
      else if(c.site.status==='model'){
        aligned+=c.site.aligned.length
        siteDifferences+=c.site.mismatches.length
      }else return
    }
    if(replay.diagnostics.some((d,i)=>d.id!==source.diagnostics[i].id||!d.matched))return
  }
  const transitions=new Set(compiler.transitions.map(t=>t.index))
  const stableIDs=[...new Set(compiler.captures.filter((_,i)=>!transitions.has(i)).map(c=>c.id))]
  if(!isDeepStrictEqual(probes.compilerDiagnostics.map(d=>d.id),stableIDs)||probes.compilerDiagnostics.some(d=>!d.matched))return
  return {nativeRows,siteDifferences,aligned,unavailable,diagnostics:spec.diagnostics.length+probe.diagnostics.length+stableIDs.length,
    unreturned:compiler.unreturned.length}
}

export function taiwanHistoryBufferEvidence(report, hash, rendererHash) {
  const fixture = 'pine-tv-taiwan-history-buffers-20261129.json'
  const digest = '58681105268c494e4d01226d664b6eba6213b8ebe41297439b90cf012f24c5aa'
  if (report?.fixture !== fixture || report.fixture_sha256 !== digest ||
      (hash && report.runtime_sha256 !== hash) || (rendererHash && report.renderer_sha256 !== rendererHash) ||
      sha256(JSON.stringify(report)) !== 'e4588f6a05f5a4f2421cc3510e208aad0e5d696dcd4c256cebc4e4e8c2aec8e4') return
  const manifest = verifiedTaiwanReplayInput(fixture, digest)
  const baseline = verifiedTaiwanReplayInput('pine-site-taiwan-history-buffers-20261129-before.json.gz',
    'de48821a73d3583b3c4aca910b264aef028b3c2cbc58cd7e4527264b919d0d79')
  if (!manifest || !baseline) return
  const spec = JSON.parse(manifest), before = JSON.parse(gunzipSync(baseline))
  const read = ref => verifiedTaiwanReplayInput(ref.file, ref.sha256)
  const market = read(spec.marketFixture)
  if (!market || !read(spec.tape) || !Object.values(spec.sources).every(read) || before.fixture_sha256 !== digest ||
      before.diagnostics.some(d => d.matched) || before.cases.length !== spec.captures.length ||
      report.cases.length !== spec.captures.length || report.diagnostics.length !== spec.diagnostics.length) return
  const stocks = JSON.parse(market)
  const minuteFiles = Object.values(stocks.minuteSources).flatMap(s => [s.inputs, s.endpoint])
  if (![stocks.calendar, ...Object.values(stocks.sites), ...minuteFiles].every(read)) return
  for (const [i, ref] of spec.captures.entries()) {
    const packed = verifiedTaiwanReplayInput(ref.file, ref.packed_sha256)
    if (!packed) return
    const csv = gunzipSync(packed), lines = messagesFromCSV(csv.toString('utf8'))
    const row = report.cases[i]
    if (sha256(csv) !== ref.csv_sha256 || lines.length !== ref.rows ||
        row.id !== ref.id || row.csv_sha256 !== ref.csv_sha256 || row.native.status !== 'model' ||
        row.native.replay !== sha256(JSON.stringify(lines)) || row.native.changes.length ||
        row.site.status !== 'model' || row.differences.length ||
        Object.values(row.remoteSlots ?? {}).some(slot => slot.differences.length)) return
  }
  return {
    sameInputs: report.cases.reduce((n, row) => n + row.aligned.length, 0),
    matchedDiagnostics: report.diagnostics.filter(d => d.matched).length,
    diagnostics: spec.diagnostics.length,
  }
}

export function taiwanFiscalGrowthEvidence(report, hash) {
  const fixture = 'pine-tv-taiwan-fiscal-growth-20261129.json'
  const digest = '7155d486c45e9be23f354d9550459e10081b69806fa8289675e14e1f3f7cb35b'
  if (report?.fixture !== fixture || report.fixture_sha256 !== digest || hash && hash !== report.runtime_sha256 ||
      sha256(JSON.stringify(report)) !== '65f055b0d675ce652b6033dc67c1ae38bd9ef8d0ce1de26651d85a7991a74111') return
  const manifest = verifiedTaiwanReplayInput(fixture, digest)
  if (!manifest || !fiscalRegressionMatches()) return
  const spec = JSON.parse(manifest), read = ref => verifiedTaiwanReplayInput(ref.file, ref.sha256)
  const baseline = verifiedTaiwanReplayInput('pine-site-taiwan-fiscal-growth-20261129-before-replay.json.gz',
    '2986022336b87b6b190192b12a6ac3e47ab05d501e4e238ef3e35264957536e0')
  if (!baseline) return
  const before = JSON.parse(gunzipSync(baseline))
  if (before.fixture_sha256 !== digest || !isDeepStrictEqual(before.api, spec.api.before)) return
  const marketFile = read(spec.marketFixture)
  if (!marketFile || ![spec.tape, spec.siteFinancials, ...Object.values(spec.sources)].every(read) ||
      !isDeepStrictEqual(report.api, spec.api.after) || !isDeepStrictEqual(report.siteFinancials, spec.siteFinancials)) return
  const market = JSON.parse(marketFile)
  const prices = [market.calendar, ...Object.values(market.sites), ...Object.values(market.minuteSources).flatMap(s => [s.inputs, s.endpoint])]
  if (!prices.every(read) || !Object.values(spec.api).every(ref => {
    const packed = read(ref)
    return packed && sha256(gunzipSync(packed)) === ref.response_sha256
  })) return
  if (!isDeepStrictEqual(report.diagnostics, spec.diagnostics.map(d => ({...d, actual:d.message, matched:true})))) return
  const fields = new Map(), cases = new Map(report.cases.map(c => [c.id,c]))
  const controls = new Map(report.signedControls.map(c => [c.id,c]))
  const metrics = ['REVENUE_ONE_YEAR_GROWTH','EARNINGS_PER_SHARE_BASIC_ONE_YEAR_GROWTH','EARNINGS_PER_SHARE_DILUTED_ONE_YEAR_GROWTH']
  let complete = true
  for (const ref of spec.captures) {
    const packed = read(ref)
    if (!packed) return
    const csv = gunzipSync(packed)
    if (sha256(csv) !== ref.csv_sha256) return
    if (ref.source === 'signed' || ref.source === 'dense') {
      const control = controls.get(ref.id)
      if (control?.source !== ref.source || control.api_sha256 !== spec.api['native-operands'].response_sha256 ||
          control.status !== 'model' || control.differences.length || control.first + control.compared !== ref.rows) return
      continue
    }
    const run = cases.get(ref.id)
    if (run?.csv_sha256 !== ref.csv_sha256) return
    if (run.site.equalMessages !== ref.rows || run.native.equalMessages !== ref.rows) complete = false
    if (ref.source !== 'v6' || ref.timeframe !== '1D' || ref.rows !== 300 || ref.repeatOf ||
        run.site.status !== 'model' || run.site.eligible.length !== ref.rows) continue
    const rows = csv.toString('utf8').trimEnd().split(/\r?\n/).slice(1).map(line => line.split('|'))
    if (rows.length !== ref.rows) return
    for (const [i,field] of metrics.entries()) {
      if (i === 2 && ref.period === 'TTM') continue
      const columns = run.site.metrics[field], names = ['base','growth','baseOn','growthOn','usd']
      if (!names.every((name,j) => columns[name].same === ref.rows && columns[name].different === 0 &&
          columns[name].missing === rows.filter(row => row[14 + i*5 + j] === '~').length)) continue
      const key = field+'/'+ref.period
      if (!fields.has(key)) fields.set(key, {values:[], missing:[]})
      const sample = fields.get(key)
      const symbols = columns.growth.missing === ref.rows ? sample.missing : sample.values
      symbols.push(ref.ticker.split(':')[1])
    }
  }
  return {fields, complete}
}

function financialSourceMatches(ref) {
  if (financialSourceReplayed(ref)) return true
  if (!['internal/httpapi/pine_events.go','internal/httpapi/pine_issuer_financial_eps.go'].includes(ref.file)) return false
  const book = verifiedTaiwanReplayInput(bookValueSiteFixture, bookValueSiteHash)
  return !!book && JSON.parse(book).supportingSources.some(previous =>
    previous.file === ref.file && previous.sha256_lf === ref.sha256_lf) && fiscalRegressionMatches()
}

// Check the chain of captured financial responses. Callers reporting the older
// balance fields exclude the FH issuer/field pairs superseded by later filings.
export function financialReplaySourcesMatch(refs) {
  const changed = refs.filter(ref=>!financialSourceMatches(ref))
  if (!changed.length) return true
  const raw = verifiedTaiwanReplayInput(bookValueSiteFixture,bookValueSiteHash)
  if (!raw) return false
  const {regressions:r,supportingSources} = JSON.parse(raw)
  if (!changed.every(ref=>r.priorSources.some(old=>old.file===ref.file && old.sha256_lf===ref.sha256_lf)) ||
      !supportingSources.every(financialSourceMatches)) return false
  const packed = verifiedTaiwanReplayInput(r.responses.file,r.responses.sha256)
  if (!packed) return false
  const body = gunzipSync(packed)
  if (sha256(body)!==r.before_sha256 || r.before_sha256!==r.after_sha256) return false
  const key = q=>JSON.stringify([q.ticker,q.field??'TOTAL_SHARES_OUTSTANDING',q.period,q.end])
  const results = new Map(JSON.parse(body).map(q=>[key(q),q]))
  if (results.size!==r.count) return false
  return r.requests.every(ref=>{
    const bytes = verifiedTaiwanReplayInput(ref.file,ref.sha256)
    if (!bytes) return false
    const original = JSON.parse(ref.file.endsWith('.gz')?gunzipSync(bytes):bytes)
    const queries = original.queries??original
    return queries.length===ref.requests && queries.every(q=>{
      const current = results.get(key(q))
      return current?.status===q.status && isDeepStrictEqual(current.body,q.body)
    })
  })
}

export function taiwanBookValueEvidence(report, hash) {
  if (report?.receipt !== bookValueSiteFixture || report.receipt_sha256 !== bookValueSiteHash ||
      (hash && hash !== report.runtime_sha256) ||
      sha256(JSON.stringify(report)) !== '9ae80587c636b353ca6146940cc8b256cd70bb5ea079d5a7f7699ec7d13b0624') return false
  const receipt = verifiedTaiwanReplayInput(bookValueSiteFixture, bookValueSiteHash)
  if (!receipt) return false
  const site = JSON.parse(receipt)
  const verified = ref => verifiedTaiwanReplayInput(ref.file, ref.sha256)
  const native = verified(site.native)
  if (!native || !site.supportingSources.every(financialSourceMatches) ||
      ![site.balanceInputs, ...Object.values(site.api)].every(verified)) return false
  const spec = JSON.parse(native)
  if (![spec.market, spec.marketFixture, ...Object.values(spec.sources)].every(verified)) return false
  return spec.captures.every(capture => {
    const packed = verifiedTaiwanReplayInput(capture.file, capture.packed_sha256)
    return packed && sha256(gunzipSync(packed)) === capture.csv_sha256
  })
}

function nativeRangeLastValue(ref) {
  const packed = verifiedTaiwanReplayInput(ref.file, ref.packed_sha256)
  if (!packed) return
  const raw = gunzipSync(packed)
  if (sha256(raw) !== ref.csv_sha256) return
  const csv = raw.toString('utf8').trim().split(/\r?\n/)
  const header = csv[0].split(','), end = csv.at(-1).split(',')
  return column => {
    const cell = end[header.indexOf(column)]
    return cell === '' ? null : Number(cell)
  }
}

function conditionalChangeEvidence(report, legend, market, oldHash) {
  const fixture = 'pine-tv-taiwan-change-history-20261129.json'
  const digest = 'ce9bbf1efa148b5eb7f9e4d4b8e56a60cf798dd98f2321916f44413d6bb7f40c'
  const before = 'pine-site-taiwan-change-history-20261129-before.json.gz'
  const beforeHash = 'a8193951627130f6ee275ba70065252642be8eecfedc24dffd276174065ae040'
  if (report?.fixture?.file !== fixture || report.fixture.sha256 !== digest || report.before?.file !== before ||
      report.before.sha256 !== beforeHash || legend?.fixture !== fixture || legend.fixture_sha256 !== digest ||
      !Array.isArray(report.cases) || sha256(JSON.stringify(report.cases)) !== '34a96651b2f3d8c7748a785184315eff688c0fc0e9315508efaeb9b1949bab22')
    return false
  const native = verifiedTaiwanReplayInput(fixture, digest), archived = verifiedTaiwanReplayInput(before, beforeHash)
  if (!native || !archived) return false
  const spec = JSON.parse(native), previous = JSON.parse(gunzipSync(archived))
  if (previous.runtime_sha256 !== oldHash || !isDeepStrictEqual(market, spec.market) ||
      !verifiedTaiwanReplayInput(spec.source.file, spec.source.sha256)) return false
  return spec.captures.every((ref, i) => {
    const value = nativeRangeLastValue(ref), row = report.cases[i], old = previous.changeHistory.cases[i]
    if (!value || old.csv_sha256 !== ref.csv_sha256 || row.csv_sha256 !== ref.csv_sha256 ||
        !isDeepStrictEqual(row.sameInput, old.sameInput) || !old.aligned.differences || row.aligned.differences !== 0) return false
    return ref.id !== 'change-2330-1D' || (legend.id === ref.id && legend.csv_sha256 === ref.csv_sha256 &&
      legend.time === ref.last && isDeepStrictEqual(legend.values, spec.titles.map(value)))
  })
}

export function taiwanRangeBoxEvidence(report, legend, hash, rendererHash) {
  const fixture = 'pine-tv-taiwan-range-boxes-20261129.json'
  const digest = 'e03eadda7a51dc03801ae151b5376bcfdb3b92cf4fcf1c7f3cb876e4538409c4'
  const before = 'pine-site-taiwan-range-boxes-20261129-before.json.gz'
  const beforeHash = 'b6c1f3a9ac304d82281380bb4875afad536752b7b8c1dfbf6d7d1d7f110cd41d'
  if (report?.fixture !== fixture || report.fixture_sha256 !== digest || legend?.fixture !== fixture || legend.fixture_sha256 !== digest ||
      !/^[a-f0-9]{64}$/.test(report.runtime_sha256) || legend.runtime_sha256 !== report.runtime_sha256 ||
      (hash && hash !== report.runtime_sha256) || !/^[a-f0-9]{64}$/.test(legend.renderer_sha256) ||
      (rendererHash && rendererHash !== legend.renderer_sha256) || report.baseline?.file !== before || report.baseline.sha256 !== beforeHash)
    return false
  if (!Array.isArray(report.cases) || sha256(JSON.stringify(report.cases)) !== '50521529e9ab922e6f0c659155bc266ba07648b11afcbf87b7a2d3c66724de9f')
    return false
  const native = verifiedTaiwanReplayInput(fixture, digest)
  const baseline = verifiedTaiwanReplayInput(before, beforeHash)
  if (!native || !baseline) return false
  const spec = JSON.parse(native), previous = JSON.parse(gunzipSync(baseline))
  const read = ref => verifiedTaiwanReplayInput(ref.file, ref.sha256)
  const marketRefs = read(spec.marketFixture)
  if (!marketRefs || !read(spec.market) || !Object.values(spec.sources).every(read)) return false
  const market = JSON.parse(marketRefs), minute = market.minuteSources['2330']
  if (![market.calendar, minute.endpoint, minute.inputs].every(read) || !isDeepStrictEqual(report.market, spec.market)) return false
  if (previous.runtime_sha256 === report.runtime_sha256 || report.diagnostics?.length !== spec.diagnostics.length ||
      legend.diagnostics?.length !== spec.diagnostics.length) return false
  if (!conditionalChangeEvidence(report.changeHistory, legend.changeHistory, spec.market, previous.runtime_sha256)) return false
  for (const [i, ref] of spec.diagnostics.entries()) {
    const message = ref.code + ' · ' + ref.message + '（第 ' + ref.stack[0].line + ' 行）'
    const site = {status: 'diagnostic', message}
    if (previous.diagnostics[i].site.status !== 'model' || !isDeepStrictEqual(report.diagnostics[i], {...ref, site}) ||
        !isDeepStrictEqual(legend.diagnostics[i], {source: ref.source, message})) return false
  }
  for (const [i, ref] of spec.captures.entries()) {
    const value = nativeRangeLastValue(ref), row = report.cases[i]
    if (!value || row.id !== ref.id || row.csv_sha256 !== ref.csv_sha256 || row.aligned.differences !== 0) return false
    if (ref.source !== 'range' || !row.sameInput.includes(ref.last)) continue
    const box = (xloc, prefix) => ({xloc, left: value(prefix + 'left'), right: value(prefix + 'right'),
      top: value(prefix + 'top'), bottom: value(prefix + 'bottom')})
    if (!isDeepStrictEqual(row.boxes, [box('bar_index', 'BX prior '), box('bar_index', 'BX '), box('bar_time', 'BX clock ')])) return false
    if (ref.id === 'range-2330-1D' && (legend.id !== ref.id || legend.csv_sha256 !== ref.csv_sha256 ||
        legend.time !== ref.last || !isDeepStrictEqual(legend.values, spec.titles.range.map(value)))) return false
  }
  return true
}

function nativeStudyRows(data,ref,titles) {
  const [header,...lines]=data.toString('utf8').trimEnd().split(/\r?\n/)
  const names=header.split(','),start=names.indexOf(titles[0])
  if(lines.length!==ref.exported||start<0||!isDeepStrictEqual(names.slice(start,start+titles.length),titles))return
  const rows=lines.slice(-ref.activeRows).map(line=>{
    const cells=line.split(',')
    return {time:1000*Number(cells[0]),values:cells.slice(start,start+titles.length).map(s=>s===''?null:Number(s))}
  })
  if(rows[0]?.time===ref.first&&rows.at(-1)?.time===ref.last)return rows
}

// Recompute the expected time/value pairs and NA positions directly from
// TradingView's CSV. An optional input selection can be different per column.
function nativeSeriesMatch(lane, titles, rows, eligibleFor) {
  if (lane?.status !== 'model' || lane.differences !== 0 || !isDeepStrictEqual(Object.keys(lane.columns??{}),titles)) return false
  let total = 0
  for (const [i,title] of titles.entries()) {
    const eligible = eligibleFor?.(title)
    const points = rows.filter(row=>!eligible || eligible.has(row.time)).map(row=>[row.time,row.values[i]])
    const valid = points.filter(([,value])=>value!==null)
    const stats = lane.columns[title], digest = sha256(JSON.stringify(points))
    if (stats.compared!==points.length || stats.missing!==points.length-valid.length || stats.differences!==0 ||
        stats.maxError!==0 || stats.firstValid!==(valid[0]?.[0]??null) || stats.lastValid!==(valid.at(-1)?.[0]??null) ||
        stats.reference!==digest || stats.replay!==digest || stats.changes!==undefined) return false
    total+=points.length
  }
  return total===lane.compared
}

export function taiwanWeeklyInputEvidence(report,hash) {
  const fixture = 'pine-tv-taiwan-weekly-inputs-20261129.json'
  const digest = '397f59b081283d0434a6c9fbd18e87de1116ca62f0b066fc230b7502dcf9edba'
  if (report?.fixture!==fixture || report.fixture_sha256!==digest || !/^[a-f0-9]{64}$/.test(report.runtime_sha256) ||
      (hash && hash!==report.runtime_sha256) || !Array.isArray(report.cases)) return false
  const raw = verifiedTaiwanReplayInput(fixture,digest)
  if (!raw) return false
  const spec = JSON.parse(raw), read = ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)
  const base=read(spec.marketFixture), previous=read(spec.previousBox)
  if (!base || !previous || !read(JSON.parse(base).calendar) || !read(spec.market) || !Object.values(spec.sources).every(read) ||
      !isDeepStrictEqual(spec.market,report.market) || spec.captures.length!==report.cases.length) return false
  const earlier = JSON.parse(previous).captures.find(c=>c.id===spec.previousBox.capture)
  const csv = ref=>{
    const packed=ref && verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    if (!packed) return
    const data=gunzipSync(packed)
    if (sha256(data)===ref.csv_sha256) return data
  }
  if (!csv(earlier)) return false
  // Pin the actual site-price replay, selected inputs and differences for
  // this frozen domestic dataset, independently of the native-input lanes.
  const site = {cases:report.cases.map(c=>[c.id,c.inputs??c.host,c.site,c.trace??null]),
    repeats:report.repeats,directDaily:report.directDaily}
  if (sha256(JSON.stringify(site))!=='58348f1a67041a1b2d9474d7bf97b96d926fdb15733b69077464d601f1b4ad1d') return false
  return spec.captures.every((ref,i)=>{
    const data=csv(ref), c=report.cases[i], titles=spec.titles[ref.source]
    if (!data || c.id!==ref.id || c.csv_sha256!==ref.csv_sha256) return false
    const rows=nativeStudyRows(data,ref,titles)
    if (!rows) return false
    if(ref.source==='weekly'){
      const candles=new Set(c.inputs.matchedCandles),ordinals=new Set(c.inputs.matched)
      return nativeSeriesMatch(c.recorded,titles,rows) && nativeSeriesMatch(c.aligned,titles,rows,
        title=>title==='WI index'?ordinals:candles)
    }
    return nativeSeriesMatch(c.nativeInputs,titles,rows) && nativeSeriesMatch(c.nativePeerOnly,titles,rows)
  })
}

const strokeMeasurements=new Map()
const loadStrokePixels=createRequire(import.meta.url)
function capturedStrokeImage(file,hash,strokes,measured) {
  const bytes=verifiedTaiwanReplayInput(file,hash)
  if(!bytes)return false
  if(!strokeMeasurements.has(hash)){
    const {measureStrokes}=loadStrokePixels('./pine-stroke-pixels.cjs')
    strokeMeasurements.set(hash,measureStrokes(bytes,strokes))
  }
  return isDeepStrictEqual(measured,strokeMeasurements.get(hash))
}

export function taiwanFootprintRowsEvidence(report,legend,hash,rendererHash) {
  const fixture='pine-tv-taiwan-footprint-rows-20261129.json',digest='90aff4a61c85213fd353c02359d2cf8f875ebcbbf41c643f3a3dfeef91d224bd'
  const grouped='pine-tv-taiwan-footprint-rows-20261129-grouped.json',groupedDigest='a57c1269fd61699510690955df7d193afe8bc94a65168e858842e85130de431a'
  const tape='pine-site-taiwan-footprint-rows-20261129-tape.json',tapeDigest='6c39baed935bd236cfd01e23075e15c3c08c26b4860fd41a24576085b2995b3a'
  if(report?.fixture!==fixture || report.fixture_sha256!==digest || !/^[a-f0-9]{64}$/.test(report.runtime_sha256) ||
    !/^[a-f0-9]{64}$/.test(report.renderer_sha256) || hash&&hash!==report.runtime_sha256 ||
    rendererHash&&rendererHash!==report.renderer_sha256 || report.groupedRef?.file!==grouped ||
    report.groupedRef.sha256!==groupedDigest || report.tapeReceipt?.file!==tape || report.tapeReceipt.sha256!==tapeDigest ||
    legend?.fixture!==fixture || legend.fixture_sha256!==digest || legend.runtime_sha256!==report.runtime_sha256 ||
    legend.renderer_sha256!==report.renderer_sha256 || !Array.isArray(legend.reads) ||
    !['2330/1','2317/1','2330/30','TWSE:2330/seconds'].every(path=>legend.reads.includes(path)))return false
  const raw=verifiedTaiwanReplayInput(fixture,digest),wide=verifiedTaiwanReplayInput(grouped,groupedDigest)
  const before=verifiedTaiwanReplayInput('pine-site-taiwan-footprint-rows-20261129-before.json.gz','1c0e6fe5fb93bcb08fe8e110f3fc9ab90094ffd873eba0cfdb9c819ef37afc30')
  if(!raw||!wide||!before||!verifiedTaiwanReplayInput(tape,tapeDigest))return false
  const spec=JSON.parse(raw),groupedSpec=JSON.parse(wide),prior=JSON.parse(gunzipSync(before))
  const read=ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)
  const market=read(spec.marketFixture)
  if(!market||!Object.values(spec.sources).every(read)||!read(groupedSpec.source))return false
  const saved=JSON.parse(market)
  if(![saved.calendar,...Object.values(saved.sites),...Object.values(saved.minuteSources).flatMap(s=>[s.inputs,s.endpoint])].every(read))return false
  for(const archive of saved.logCaptures.filter(r=>r.source==='archive')){
    const packed=verifiedTaiwanReplayInput(archive.file,archive.packed_sha256)
    if(!packed||sha256(gunzipSync(packed))!==archive.csv_sha256)return false
  }
  const charts=new Map()
  for(const ref of [...spec.captures,...groupedSpec.captures]){
    const packed=verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    if(!packed)return false
    const csv=gunzipSync(packed)
    if(sha256(csv)!==ref.csv_sha256)return false
    if(['chart','peer'].includes(ref.source))charts.set(ref.id,nativeStudyRows(csv,ref,spec.titles[ref.source]))
  }
  if(report.cases?.length!==charts.size||Object.keys(report.sourceChecks??{}).length!==12)return false
  // Check every minute-volume difference across the overlapping 19 sessions
  // per stock. These observations depend only on the two captured feeds.
  const minutes=[]
  for(const code of ['2317','2330']){
    const bars=report.sourceChecks['TWSE_DLY:'+code+'/1D']?.bars
    if(!Array.isArray(bars))return false
    for(const bar of bars.filter(b=>b.nativeWindow&&b.siteWindow))minutes.push([code,bar.time,bar.minuteVolumes])
  }
  if(sha256(JSON.stringify(minutes))!=='3b10cd243262421ec26caa5385aa31f7e8fd8977d8027e0065c9e78fb13d0815')return false
  for(const [i,ref] of spec.captures.filter(r=>charts.has(r.id)).entries()){
    const result=report.cases[i],rows=charts.get(ref.id),titles=spec.titles[ref.source],peer=ref.source==='peer'
    const sourceId=peer?spec.requested+'/1D':ref.symbol+'/'+ref.timeframe
    const source=report.sourceChecks[sourceId]?.bars
    if(!rows||!source||source.length!==36||result?.id!==ref.id||result.source_sha256!==spec.sources[ref.source].sha256||
      result.csv_sha256!==ref.csv_sha256||prior.cases[i]?.csv_sha256!==ref.csv_sha256||
      result.alignment?.length!==rows.length||!nativeSeriesMatch(result.matchedWidth,titles,rows))return false
    const exact=new Set(source.filter(b=>b.nativeWindow&&b.nativeCount>0&&/\/1[DWM]$/.test(sourceId)&&
      (ref.ticks===1?!b.nativeChanges.length:ref.ticks===3&&!b.nativeGroupedChanges.length)).map(b=>b.time))
    const byTarget=new Map(source.map(bar=>[bar.time,bar]))
    for(const [ordinal,a] of result.alignment.entries()){
      const target=peer?rows[ordinal].values[4]:rows[ordinal].time,bar=byTarget.get(target)
      const changes=ref.ticks===1?bar?.siteChanges:ref.ticks===3?bar?.siteGroupedChanges:undefined
      if(a.time!==rows[ordinal].time||a.target!==target||a.ordinal&&!a.host||a.aligned&&!a.host||
        !peer&&a.aligned!==a.host||a.sameInputs!==!!(a.aligned&&bar?.sameInputs)||
        a.sameLevels!==!!(a.aligned&&bar?.siteCount>0&&changes?.length===0))return false
    }
    const selected=predicate=>new Set(result.alignment.filter(predicate).map(a=>a.time))
    if(!nativeSeriesMatch(result.matchedChildren,titles,rows,()=>selected(a=>exact.has(a.target)))||
       !nativeSeriesMatch(result.sameClassifiedRows,titles,rows,t=>selected(a=>a.sameLevels&&(t!==titles[0]||a.ordinal)))||
       !nativeSeriesMatch(result.sameInputs,titles,rows,t=>{
         const n=titles.indexOf(t)
         return selected(a=>n===0?a.ordinal:n<4?a.host:peer&&n<=11?a.aligned:!peer&&n===4?a.host:a.sameInputs)
       }))return false
    // Preserve every unfiltered run, including absent timestamps. Reconstruct
    // its values from the native CSV and the recorded differences.
    for(const lane of [result.native,result.fromChildren,result.site]){
      if(lane?.status!=='model'||lane.compared!==rows.length*titles.length)return false
      let differences=0
      for(const [j,title] of titles.entries()){
        const col=lane.columns?.[title],points=rows.map(r=>[r.time,r.values[j]])
        if(!col||col.compared!==rows.length||col.reference!==sha256(JSON.stringify(points)))return false
        const changes=col.changes??[]
        if(changes.length!==col.differences||new Set(changes.map(c=>c[0])).size!==changes.length)return false
        for(const [idx,...value] of changes){
          if(!Number.isInteger(idx)||idx<0||idx>=points.length||value.length>1||value[0]===points[idx][1])return false
          points[idx]=value.length?[points[idx][0],value[0]]:null
        }
        if(col.replay!==sha256(JSON.stringify(points)))return false
        differences+=changes.length
      }
      if(differences!==lane.differences)return false
    }
  }
  const legendCases=['chart-2330-1D-1','chart-2330-1D-3','chart-2330-30-3','peer-2330-30-3']
  if(!Array.isArray(legend.charts)||legend.charts.length!==legendCases.length)return false
  for(const [i,id] of legendCases.entries()){
    const result=report.cases.find(c=>c.id===id),rows=charts.get(id),last=rows.at(-1)
    const titles=spec.titles[id.startsWith('peer-')?'peer':'chart']
    const values=titles.map((title,column)=>{
      const change=result.site.columns[title].changes?.find(([idx])=>idx===rows.length-1)
      const value=change?change[1]:last.values[column]
      return value==null?null:Number(value.toFixed(6))
    })
    if(!isDeepStrictEqual(legend.charts[i],{id,csv_sha256:result.csv_sha256,time:last.time,values}))return false
  }
  // Keep the amount of confirmed site data visible when the two minute feeds
  // differ. A match on a chart's timestamps alone cannot certify a footprint.
  return report.cases.some(c=>c.sameClassifiedRows?.columns['FP close buy']?.compared>0)&&
    ['2317','2330'].every(code=>report.sourceChecks['TWSE_DLY:'+code+'/1D'].bars.filter(b=>b.nativeCount>0&&
      !b.nativeChanges.length&&!b.nativeGroupedChanges.length).length>=33)
}

export function taiwanActiveInputEvidence(report,legend,hash,rendererHash) {
  const fixture='pine-tv-taiwan-active-inputs-20261129.json', digest='3bb73dab35067609a81a45c2ce13844cecce5bae5a9681627fe331e0d9b338ea'
  if(report?.fixture!==fixture||report.fixture_sha256!==digest||legend?.fixture!==fixture||legend.fixture_sha256!==digest||
     !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||legend.runtime_sha256!==report.runtime_sha256||(hash&&hash!==report.runtime_sha256)||
     !/^[a-f0-9]{64}$/.test(legend.renderer_sha256)||(rendererHash&&rendererHash!==legend.renderer_sha256))return false
  const raw=verifiedTaiwanReplayInput(fixture,digest)
  const before=verifiedTaiwanReplayInput('pine-site-taiwan-active-inputs-20261129-before.json.gz','8240ab6616aa3ee2a4ac5ee8cc02b198dae0795cbfc808b5884933667faf345e')
  const priorUI=verifiedTaiwanReplayInput('pine-site-taiwan-active-inputs-20261129-legend-before.json.gz','ee8a747b02b90c29fee0f8fb1114540a39190e7816c2c3c94d9d241156e42022')
  if(!raw||!before||!priorUI)return false
  const spec=JSON.parse(raw), old=JSON.parse(gunzipSync(before)), read=r=>verifiedTaiwanReplayInput(r.file,r.sha256)
  const priorDialog=JSON.parse(gunzipSync(priorUI))
  const market=read(spec.marketFixture),candles=read(spec.candleFixture)
  if(!market||!candles||!read(spec.source)||!read(spec.market)||!isDeepStrictEqual(spec.source,report.source)||
      !isDeepStrictEqual(spec.dialog,legend.states)||report.dialog?.length!==spec.dialog.length||
      old.fixture_sha256!==digest||old.dialog?.length!==spec.dialog.length||report.cases?.length!==spec.captures.length||
      priorDialog.runtime_sha256!==old.runtime_sha256||priorDialog.fixture_sha256!==digest||priorDialog.states?.length!==spec.dialog.length)return false
  const site=JSON.parse(market), minute=site.minuteSources['2330']
  if(![site.calendar,minute.inputs,minute.endpoint].every(read))return false
  for(const [i,ref] of spec.dialog.entries()){
    const actual=report.dialog[i],prior=old.dialog[i]
    const former=priorDialog.states[i]
    if(prior.id!==ref.id||prior.matched!==false||former.id!==ref.id||!isDeepStrictEqual(former.values,ref.values)||
       !isDeepStrictEqual(prior.enabled,former.enabled)||!actual?.matched||actual.id!==ref.id||!isDeepStrictEqual(actual.enabled,ref.enabled))return false
  }
  const inputs=report.cases.map(c=>[c.id,c.excluded,c.revisions,c.site])
  if(sha256(JSON.stringify(inputs))!=='84c1fe6889c9b541f50833659c2605eb7fc6c2e982678843a0564b2eae561e73')return false
  const archived=JSON.parse(candles).captures, closes=new Map()
  for(const [i,ref] of spec.captures.entries()){
    const c=report.cases[i], packed=verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    const independent=archived.find(r=>r.id==='default-2330-'+ref.timeframe)
    if(!packed||!independent||!verifiedTaiwanReplayInput(independent.file,independent.packed_sha256)||
       c.id!==ref.id||c.csv_sha256!==ref.csv_sha256)return false
    const csv=gunzipSync(packed),rows=nativeStudyRows(csv,ref,spec.titles)
    if(sha256(csv)!==ref.csv_sha256||!rows||!nativeSeriesMatch(c.native,spec.titles,rows))return false
    const excluded=new Set(c.excluded.map(r=>r.time)), selected=new Set(rows.map(r=>r.time).filter(t=>!excluded.has(t)))
    if(!nativeSeriesMatch(c.aligned,spec.titles,rows,()=>selected))return false
    if(ref.timeframe==='1D'&&selected.has(ref.last))closes.set(ref.id,{
      id:ref.id,csv_sha256:ref.csv_sha256,values:rows.at(-1).values.map(n=>n===null?null:Number(n.toFixed(4)))})
  }
  const expected=['default','enabled','locked','after-reopen-cancel','reset'].map(id=>closes.get(id+'-2330-1D'))
  return expected.every(Boolean)&&isDeepStrictEqual(legend.charts,expected)
}

export function taiwanEnumInputEvidence(report,legend,hash,rendererHash) {
  const fixture='pine-tv-taiwan-enum-inputs-20261129.json',digest='74ebb1f3d73784d1e7fc7633d82e1bc8c6a32dacc53af738599e800023f11727'
  if(report?.fixture!==fixture||report.fixture_sha256!==digest||legend?.fixture!==fixture||legend.fixture_sha256!==digest||
     !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||legend.runtime_sha256!==report.runtime_sha256||(hash&&hash!==report.runtime_sha256)||
     !/^[a-f0-9]{64}$/.test(legend.renderer_sha256)||(rendererHash&&legend.renderer_sha256!==rendererHash))return false
  const raw=verifiedTaiwanReplayInput(fixture,digest)
  const before=verifiedTaiwanReplayInput('pine-site-taiwan-enum-inputs-20261129-before.json.gz','87282c8a69f5de9ca68b7e5d0ec40245e2121da4e062eb2f99849e4586e23244')
  if(!raw||!before)return false
  const spec=JSON.parse(raw),titles=spec.titles,old=JSON.parse(gunzipSync(before))
  const read=ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)
  const marketFixture=read(spec.marketFixture)
  if(!marketFixture||!read(spec.source)||!read(spec.market)||!isDeepStrictEqual(report.source,spec.source)||!isDeepStrictEqual(report.market,spec.market)||
     !isDeepStrictEqual(report.menus,spec.menus)||!isDeepStrictEqual(legend.menus,spec.menus))return false
  const market=JSON.parse(marketFixture),minute=market.minuteSources['2330']
  if(![market.calendar,minute.inputs,minute.endpoint].every(read)||old.fixture_sha256!==digest||
     report.cases?.length!==spec.captures.length||report.diagnostics?.length!==spec.diagnostics.length||
     legend.diagnostics?.length!==spec.diagnostics.length)return false
  for(const [i,d] of spec.diagnostics.entries()){
    const a=report.diagnostics[i],l=legend.diagnostics[i],b=old.diagnostics[i]
    const message=`第 ${d.line} 行，第 ${d.column} 欄：${d.message} (${d.code})`
    if(!read(d.source)||!a?.matched||a.code!==d.code||a.message!==message||a.status!=='diagnostic'||!isDeepStrictEqual(a.source,d.source)||
       l?.code!==d.code||l.message!==message||b.code!==d.code||b.matched!==false)return false
  }
  // Preserve all unaligned observations, reasons and unfiltered site results.
  // A missing request timestamp does not qualify a site's remote expression.
  const selection=report.cases.map(c=>[c.id,c.host,c.peer,c.excluded,c.site])
  if(sha256(JSON.stringify(selection))!=='9ccb2b017b1db9eb2fedd622517693385eb2dfb3fc74ebba22dbb590ba3185e7')return false
  const daily=[]
  for(const [i,ref] of spec.captures.entries()){
    const c=report.cases[i],packed=verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    if(!packed||c.id!==ref.id||c.csv_sha256!==ref.csv_sha256)return false
    const csv=gunzipSync(packed)
    if(sha256(csv)!==ref.csv_sha256)return false
    const rows=nativeStudyRows(csv,ref,titles),host=new Set(c.host),peer=new Set(c.peer)
    if(!rows||!nativeSeriesMatch(c.native,titles,rows)||!nativeSeriesMatch(c.aligned,titles,rows,t=>titles.indexOf(t)<14?host:peer))return false
    if(ref.id.startsWith('choice-')||ref.id.startsWith('default-2330-1D'))daily.push({ref,rows})
  }
  return daily.length===18&&report.updates?.length===daily.length&&legend.cases?.length===daily.length&&daily.every(({ref,rows},i)=>{
    const updated=report.updates[i],shown=legend.cases[i]
    return updated?.id===ref.id&&nativeSeriesMatch(updated,titles,rows)&&shown?.id===ref.id&&shown.csv_sha256===ref.csv_sha256&&
      isDeepStrictEqual(shown.settings,ref.settings)&&isDeepStrictEqual(shown.values,rows.at(-1).values)
  })
}

export function taiwanStrokeEvidence(report,legend,hash,rendererHash) {
  const fixture='pine-tv-taiwan-strokes-20261129.json',digest='828a69eababfaaa105f12895936289e9bb83031ac9068f13a0cc5999e735e49e'
  const prefix='pine-site-taiwan-strokes-20261129-'
  const baseline={file:prefix+'before.json.gz',sha256:'bf91372814b8afec267add0fdcf8bdee844868998f3b65bb28a2baa850ec094c'}
  if(report?.fixture!==fixture||report.fixture_sha256!==digest||legend?.fixture!==fixture||legend.fixture_sha256!==digest||
     !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||legend.runtime_sha256!==report.runtime_sha256||
     (hash&&hash!==report.runtime_sha256)||!/^[a-f0-9]{64}$/.test(legend.renderer_sha256)||
     (rendererHash&&rendererHash!==legend.renderer_sha256)||!isDeepStrictEqual(report.baseline,baseline))return false
  const read=ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)
  const raw=verifiedTaiwanReplayInput(fixture,digest),old=read(baseline)
  if(!raw||!old)return false
  const spec=JSON.parse(raw),previous=JSON.parse(gunzipSync(old))
  const market=read(spec.marketFixture)
  if(!market||!read(spec.market)||!read(spec.source)||!isDeepStrictEqual(spec.market,report.market)||!isDeepStrictEqual(spec.source,report.source))return false
  const base=JSON.parse(market),minute=base.minuteSources['2330']
  if(![base.calendar,minute.endpoint,minute.inputs].every(read)||report.cases?.length!==spec.captures.length||
     report.images?.length!==spec.images.length||report.before?.length!==2||legend.charts?.length!==2)return false
  // Bind the frozen domestic inputs and retain every difference caused by
  // dissimilar candles or history lengths, including the unaligned month.
  const selections=report.cases.map(c=>[c.id,c.sameInput,c.excluded,c.all])
  if(sha256(JSON.stringify(selections))!=='e8293cc5af942340466524701528f48a0c8d40daec25a800ee5d3ff49f35991a'||
     sha256(JSON.stringify(report.model??null))!=='1501f0706534425ca517ac69e43a1f78e266afe543e02816115f508b7465cd43')return false
  let closing
  for(const [i,ref] of spec.captures.entries()){
    const c=report.cases[i],packed=verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    if(!packed||c.id!==ref.id||c.csv_sha256!==ref.csv_sha256)return false
    const csv=gunzipSync(packed)
    if(sha256(csv)!==ref.csv_sha256)return false
    const rows=nativeStudyRows(csv,ref,spec.titles),eligible=new Set(c.sameInput)
    if(!rows||!nativeSeriesMatch(c.native,spec.titles,rows)||!nativeSeriesMatch(c.aligned,spec.titles,rows,()=>eligible))return false
    if(ref.id==='2330-1D'&&eligible.has(ref.last))closing=rows.at(-1).values.slice(4)
  }
  const native=report.images.find(r=>r.id==='day-medium')
  if(!closing||!native||legend.reference!==native.sha256)return false
  for(const [i,ref] of spec.images.entries()){
    const r=report.images[i]
    if(r.id!==ref.id||r.sha256!==ref.sha256||!capturedStrokeImage(ref.file,ref.sha256,spec.strokes,r.measured)||
       strokeDifferences(r.measured,native.measured,spec.strokes).length)return false
  }
  return ['canvas2d','webgl2'].every((backend,i)=>{
    const before=report.before[i],after=legend.charts[i],prior=previous.charts[i]
    if(prior.backend!==backend||before.backend!==backend||before.file!==prefix+'before-'+backend+'.png'||before.sha256!==prior.png_sha256||
       after.backend!==backend||after.id!=='2330-1D'||after.csv_sha256!==spec.captures[0].csv_sha256||
       !isDeepStrictEqual(after.values,closing)||!isDeepStrictEqual(after.differences,[]))return false
    if(!capturedStrokeImage(before.file,before.sha256,spec.strokes,before.measured)||
       !capturedStrokeImage(prefix+'after-'+backend+'.png',after.png_sha256,spec.strokes,after.measured))return false
    const priorDifferences=strokeDifferences(before.measured,native.measured,spec.strokes)
    return priorDifferences.length>0&&isDeepStrictEqual(before.differences,priorDifferences)&&
      strokeDifferences(after.measured,native.measured,spec.strokes).length===0
  })
}

export const annualShareFixture = Object.freeze({
  file:'pine-tv-taiwan-annual-shares-20261129.json',
  sha256:'ffc31584ea60ff5a78e8ab1015a7da86c8e639680af82bea65c1b07122979d31',
})

// The original chart exports remain tied to their first backend. A new replay
// can reference the later capture of the public endpoint and its implementation.
export function commonShareSources(spec, revision) {
  if(revision===undefined)return spec.supportingSources
  if(revision!==annualShareFixture.sha256)return
  const raw=verifiedTaiwanReplayInput(annualShareFixture.file,revision)
  if(!raw)return
  const current=JSON.parse(raw)
  return spec.supportingSources.map(original=>current.supportingSources.find(f=>f.file===original.file)??original)
}

export function taiwanAnnualShareEvidence(report, hash) {
  if(report?.fixture!==annualShareFixture.file || report.fixture_sha256!==annualShareFixture.sha256 ||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256) || (hash && hash!==report.runtime_sha256))return false
  const raw=verifiedTaiwanReplayInput(annualShareFixture.file,annualShareFixture.sha256)
  if(!raw)return false
  const spec=JSON.parse(raw)
  if(report.cutoff!==spec.through || report.market?.sha256!==spec.market.sha256 ||
     report.events?.sha256!==spec.events.sha256 || report.api?.after?.sha256!==spec.api.after.sha256 ||
     report.api?.before?.sha256!==spec.api.before.sha256)return false
  const inputs=[spec.source,spec.market,spec.events,spec.crossChecks,spec.api.after,spec.api.before,...spec.siteFilings]
  if(!inputs.every(ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)))return false
  if(!financialReplaySourcesMatch(spec.supportingSources))return false
  const original=spec.captures.filter(c=>c.timeframe==='1D')
  const results=report.cases?.filter(c=>c.source==='annual' && c.timeframe==='1D')
  if(original.length!==2 || results?.length!==2)return false
  return original.every(ref=>{
    const c=results.find(result=>result.id===ref.id)
    if(c?.csv_sha256!==ref.csv_sha256 || c.before?.status!=='diagnostic' || c.site?.status!=='model' ||
      c.nativeChart?.status!=='model' || c.prices?.native!==ref.bars || c.prices.aligned!==ref.bars ||
      c.prices.site!==ref.bars || c.site.differences!==0 || c.nativeChart.differences!==0)return false
    const packed=verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    if(!packed)return false
    const csv=gunzipSync(packed)
    if(sha256(csv)!==ref.csv_sha256)return false
    const [header,...rows]=csv.toString('utf8').trimEnd().split(/\r?\n/).map(line=>line.split(','))
    const times=rows.map(r=>1000*Number(r[header.indexOf('time')]))
    if(times.length!==ref.bars || times[0]!==ref.first || times.at(-1)!==ref.last ||
      JSON.stringify(times)!==JSON.stringify(c.prices.eligible))return false
    return spec.columns.every(title=>{
      const col=header.indexOf(title)
      if(col<0)return false
      const values=rows.map((r,i)=>[times[i],r[col]===''?null:Number(r[col])])
      const valid=values.filter(([,v])=>v!==null), digest=sha256(JSON.stringify(values))
      return [c.site,c.nativeChart].every(lane=>{
        const stats=lane.columns?.[title]
        return stats?.compared===ref.bars && stats.differences===0 && stats.reference===digest &&
          stats.replay===digest && stats.missing===ref.bars-valid.length &&
          stats.firstValid===(valid[0]?.[0]??null) && stats.lastValid===(valid.at(-1)?.[0]??null)
      })
    })
  })
}

// A verified observation is bounded to its issuer and data date. Other
// issuers with missing inputs remain visible in the same report.
export function taiwanProfileCapitalEvidence(report, legend, hash, rendererHash) {
  const fixture='pine-tv-taiwan-profile-capital-20261129.json'
  const digest='a45b1eebd8a8fa35f9a6f7d136056e1608537a8d7bce3c0642d0abefd6e21e92'
  if(report?.fixture!==fixture || report.fixture_sha256!==digest || legend?.fixture_sha256!==digest ||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256) || legend.runtime_sha256!==report.runtime_sha256 ||
    !/^[a-f0-9]{64}$/.test(legend.renderer_sha256) || (hash && report.runtime_sha256!==hash) ||
    (rendererHash && legend.renderer_sha256!==rendererHash))return false
  // Includes the actual peer opens, closes and reasons for excluding unequal
  // inputs, along with both earlier and later executions of the originals.
  if(sha256(JSON.stringify(report))!=='5abf90c026957ed9d7bd2a957c0df4cce40e7c52bf3b84144d1ddeb6a1dc2748')return false
  const raw=verifiedTaiwanReplayInput(fixture,digest)
  if(!raw)return false
  const spec=JSON.parse(raw), checked=ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)
  const market=checked(spec.after)
  if(!market || ![spec.before,spec.siteRecords,spec.sources.direct,spec.sources.cross,spec.prior,spec.events].every(checked) ||
    report.cutoff!==spec.through || legend.through!==spec.through || report.records?.sha256!==spec.siteRecords.sha256 ||
    report.market?.after?.sha256!==spec.after.sha256 || report.market?.before?.sha256!==spec.before.sha256 ||
    legend.source_sha256!==spec.sources.direct.sha256)return false
  for(const [file,expected] of [
    ['pine_profile_shares.go','e1c782d9f1ec8295ab09c8bc8469652b99f2332bd068e1cacf36c936a84f3b10'],
    ['pine_profile_share_disclosures.json','5304e6bedebe40bbbaaa86a27a3d5210971b95d2ff86318a40a2de013073c1a7'],
  ]){
    const url=new URL('../internal/httpapi/'+file,parityDirectory)
    if(!existsSync(url)||sha256(readFileSync(url,'utf8').replaceAll('\r\n','\n'))!==expected)return false
  }
  const stocks=new Map(JSON.parse(gunzipSync(market)).instruments.map(s=>[s.symbol,s]))
  const direct=spec.captures.filter(c=>c.source==='direct'), results=report.cases?.filter(c=>c.source==='direct')
  if(results?.length!==direct.length || legend.cases?.length!==7)return false
  const format=new Intl.NumberFormat('en-US',{maximumFractionDigits:8,useGrouping:false})
  return direct.every(ref=>{
    const result=results.find(c=>c.id===ref.id), ui=legend.cases.find(c=>c.id===(ref.repeatOf??ref.id))
    const stock=stocks.get(ref.symbol.split(':')[1])
    if(!stock || result?.symbol!==ref.symbol || result.csv_sha256!==ref.csv_sha256 || result.before?.status!=='model' ||
      result.after?.status!=='model' || ui?.symbol!==ref.symbol || ui.csv_sha256!==ref.csv_sha256 || ui.time!==ref.last)return false
    const packed=verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    if(!packed)return false
    const csv=gunzipSync(packed)
    if(sha256(csv)!==ref.csv_sha256)return false
    const [header,...bars]=csv.toString('utf8').trimEnd().split(/\r?\n/).map(line=>line.split(','))
    const cols=spec.titles.direct, index=cols.map(n=>header.indexOf(n))
    if(index.some(i=>i<0) || bars.length!==ref.activeRows || ui.values?.length!==cols.length || ui.native?.length!==cols.length)return false
    const value=(bar,i)=>bar[index[i]]===''?null:Number(bar[index[i]])
    const last=bars.at(-1), profile=stock.pine_shares_outstanding_total
    if(!cols.every((title,i)=>{
      const n=value(last,i), expected=n===null?null:Number(format.format(n))
      let displayed=expected
      if(i>=4 && i<=7 && profile===undefined)displayed=null
      if(title==='QS holders' && stock.pine_shareholders===undefined)displayed=null
      if(title==='QS float' && stock.pine_shares_outstanding_float===undefined)displayed=null
      return ui.native[i]===expected && ui.values[i]===displayed
    }))return false
    if(profile===undefined){
      const control=result.after.sameChart?.['QS total']
      return control?.compared>0 && (stock.kind==='etf'
        ? control.missing===control.compared && control.differences===0
        : control.missing===0 && control.differences===control.compared)
    }
    const site=stock.bars.slice(-bars.length), times=bars.map(bar=>1000*Number(bar[header.indexOf('time')]))
    if(site.length!==bars.length || result.chart?.native!==bars.length || result.chart.site!==bars.length ||
      JSON.stringify(result.chart.sameInput)!==JSON.stringify(times) || times[0]!==ref.first || times.at(-1)!==ref.last)return false
    if(!bars.every((bar,i)=>{
      const s=site[i]
      return value(bar,0)===i && value(bar,1)===times[i] && times[i]===Date.parse(s.date+'T09:00:00+08:00') &&
        value(bar,2)===Date.parse(s.date+'T13:25:00+08:00') && value(bar,3)===s.non_block_volume &&
        value(bar,4)===profile && ['open','high','low','close'].every(n=>s[n]===Number(bar[header.indexOf(n)]))
    }))return false
    return ['QS total','QS fraction','QS capitalization','QS turnover'].every(title=>{
      const column=cols.indexOf(title), series=sha256(JSON.stringify(bars.map((bar,i)=>[times[i],value(bar,column)])))
      const first=result.before.sameChart?.[title], all=result.after.columns?.[title], same=result.after.sameChart?.[title]
      return first?.differences===bars.length && all?.firstValid===ref.first && all.lastValid===ref.last &&
        [all,same].every(c=>c?.compared===bars.length && c.missing===0 && c.differences===0 && c.reference===series && c.replay===series)
    })
  })
}

// Validate the reported-share series separately from the instrument profile.
// A strict financial request can return a complete, entirely missing series.
export function taiwanCommonShareEvidence(report, hash) {
  const manifest='pine-tv-taiwan-common-shares-20261128.json'
  const digest='f5c560f97ffe027254390741cd0564405d919951cf0e33c7ee777844e55651a7'
  if(report?.fixture!==manifest || report.fixture_sha256!==digest || !report.financialOutputsMatch ||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256) || (hash && report.runtime_sha256!==hash))return false
  const raw=verifiedTaiwanReplayInput(manifest,digest)
  if(!raw)return false
  const spec=JSON.parse(raw)
  if(report.cutoff!==spec.through || report.site_sha256!==spec.site.sha256 || report.filings_sha256!==spec.filings.sha256 ||
    ![spec.site,spec.balances,spec.after].every(ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)))return false
  const filings=new URL('../'+spec.filings.file,parityDirectory)
  if(!existsSync(filings) || sha256(readFileSync(filings))!==spec.filings.sha256)return false
  const sources=commonShareSources(spec,report.backend_fixture_sha256)
  if(!sources)return false
  if(!financialReplaySourcesMatch(sources))return false
  const finalCases=report.cases?.filter(c=>c.lane==='after')
  if(finalCases?.length!==spec.captures.length)return false
  return spec.captures.every(ref=>{
    const c=finalCases.find(result=>result.id===ref.id)
    if(c?.status!=='model' || c.bars!==ref.bars || c.source_sha256!==ref.source.sha256 ||
      c.csv_sha256!==ref.csv_sha256 || c.api_sha256!==spec.after.sha256 ||
      !verifiedTaiwanReplayInput(ref.source.file,ref.source.sha256))return false
    const packed=verifiedTaiwanReplayInput(ref.file,ref.sha256)
    if(!packed)return false
    const csv=gunzipSync(packed)
    if(sha256(csv)!==ref.csv_sha256)return false
    const [header,...rows]=csv.toString('utf8').trimEnd().split(/\r?\n/).map(line=>line.split(','))
    const time=row=>Number(row[header.indexOf('time')])*1000
    if(rows.length!==ref.bars || time(rows[0])!==ref.first || time(rows.at(-1))!==ref.last)return false
    const candles=rows.map(row=>[time(row),...['open','high','low','close','Chart end','Chart volume'].map(n=>Number(row[header.indexOf(n)]))])
    if(sha256(JSON.stringify(candles))!==c.input_sha256)return false
    return ref.columns.filter(title=>title!=='Profile shares').every(title=>{
      const index=header.indexOf(title), check=c.outputs?.[title]
      if(index<0 || check?.compared!==ref.bars || check.differences!==0 || check.maxError!==0)return false
      const points=rows.map(row=>[time(row),row[index]===''?null:Number(row[index])])
      const valid=points.filter(([,value])=>value!==null)
      return check.missing===points.length-valid.length && check.firstValid===(valid[0]?.[0]??null) &&
        check.lastValid===(valid.at(-1)?.[0]??null) && check.replay_sha256===sha256(JSON.stringify(points))
    })
  })
}

export function taiwanBalanceRatioEvidence(report,hash) {
  const matched=new Map()
  const fixture='pine-tv-taiwan-balance-ratios-20261128.json'
  const digest='228aae5d1d1893823f8f1516bb9163bb65b6f73d98e06048165dc7625c9eccbb'
  if(report?.fixture!==fixture || report.fixture_sha256!==digest || (hash && report.runtime_sha256!==hash) ||
     sha256(JSON.stringify(report))!=='156f772868b581b673d524a54ad232e9fe59c53f8dc5b4d8cf275fb4902f58e6')return matched
  const raw=verifiedTaiwanReplayInput(fixture,digest)
  if(!raw)return matched
  const spec=JSON.parse(raw)
  const inputs=[spec.site,spec.siteFinancials,spec.minuteAPI,spec.minuteInputs,spec.calendar,...Object.values(spec.api),...Object.values(spec.sources)]
  if(!inputs.every(ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)))return matched
  if(!financialReplaySourcesMatch(spec.supportingSources))return matched
  for(const ref of spec.captures){
    const packed=verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    if(!packed || sha256(gunzipSync(packed))!==ref.csv_sha256)return new Map()
    if(ref.source!=='ratios' || ref.timeframe!=='1D' || ref.calculatedBars!==300 || ref.repeatOf)continue
    const c=report.cases.find(item=>item.id===ref.id)
    if(c?.after.status!=='model' || c.priceInputs.identical!==ref.calculatedBars || c.csv_sha256!==ref.csv_sha256)return new Map()
    for(const row of report.dailyFields.filter(row=>row.ticker===ref.ticker)){
      if(row.status==='pending' || changedHalfYearQuery(row.ticker,row.field,row.period))continue
      const cols=['on','off'].map(gap=>c.after.columns[[row.field,row.period,gap].join(' ')])
      if(row.differences || row.componentDifferences || !cols.every(s=>s.compared===300 && !s.differences && s.replay_sha256===s.native_sha256))return new Map()
      const name=row.field+'/'+row.period
      if(!matched.has(name))matched.set(name,{values:[],missing:[]})
      matched.get(name)[row.status==='matched-values'?'values':'missing'].push(row.ticker.split(':')[1])
    }
  }
  return matched
}

export function taiwanEquityTickerOptionEvidence(report,hash) {
  const fixture='pine-tv-taiwan-equity-ticker-options-20261128.json'
  const digest='7ecbf30465f47c5d7bcc8716e10d239dfb53f6293413442d05c9eb99e1ec36ee'
  if(report?.fixture!==fixture || report.fixture_sha256!==digest || (hash&&report.runtime_sha256!==hash) ||
     sha256(JSON.stringify(report))!=='68836aa2253513d98f23e36fe52df77edb8cf3e063a5c892c71da1dbb4174b5f')return false
  const raw=verifiedTaiwanReplayInput(fixture,digest)
  if(!raw)return false
  const spec=JSON.parse(raw)
  const read=ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)
  const csv=ref=>{
    const packed=read(ref)
    if(!packed)return
    const original=gunzipSync(packed)
    if(sha256(original)===ref.csv_sha256)return original.toString('utf8')
  }
  if(![...Object.values(spec.sources),...Object.values(spec.sites),spec.controlProgram,spec.minuteAPI,spec.minuteInputs,
       spec.calendar,spec.peerOverlap.input,...spec.priorRuns].every(read)||
     !spec.nativeControls.every(csv)||!spec.peerControls.every(ref=>csv(ref)&&(!ref.logs||csv(ref.logs))))return false
  const compiler=read(spec.compiler)
  if(!compiler)return false
  const rejected=JSON.parse(compiler)
  if(rejected.length!==32||report.compiler?.length!==rejected.length||report.cases?.length!==spec.captures.length)return false
  for(const [i,expected] of rejected.entries()){
    const observed=report.compiler[i]
    if(sha256(expected.source)!==expected.source_sha256||observed?.source_sha256!==expected.source_sha256||
       observed.id!==expected.id||observed.expected!==expected.diagnostic||!observed.matched||observed.status!=='diagnostic'||
       observed.site?.split(/\r?\n/)[0].replace(/^第 \d+ 行，第 \d+ 欄：/,'').replace(/\s+\(CE(\d+)\)$/,'(CE$1)')!==expected.diagnostic)return false
  }
  for(const [i,ref] of spec.captures.entries()){
    const c=report.cases[i], original=csv(ref)
    if(!original||c.id!==ref.id||c.csv_sha256!==ref.csv_sha256||c.source_sha256!==spec.sources[ref.source].sha256)return false
    const [header,...lines]=original.trimEnd().split(/\r?\n/).map(line=>line.split(','))
    if(lines.length!==ref.exported)return false
    const rows=lines.filter(row=>row[header.indexOf('Bar ordinal')]!=='')
    const times=new Set(c.input?.eligible), matched=rows.filter(row=>times.has(Number(row[0])*1000))
    if(rows.length!==ref.calculatedBars||!matched.length||matched.length!==times.size)return false
    const lanes=[[matched,c.sameInputs],[rows,c.nativeControl]]
    for(const [samples,model] of lanes){
      if(model?.status!=='model'||model.differences!==0||model.compared!==samples.length*spec.columns[ref.source].length)return false
      for(const title of spec.columns[ref.source]){
        const column=header.indexOf(title), result=model.columns[title]
        if(column<0||result?.compared!==samples.length||result.differences!==0)return false
        const values=samples.map(row=>[Number(row[0])*1000,row[column]===''?null:Number(row[column])])
        const expected=sha256(JSON.stringify(values))
        if(result.native_sha256!==expected||result.site_sha256!==expected)return false
      }
    }
  }
  return spec.logs.every(ref=>{
    const original=csv(ref), logs=report.cases.find(c=>c.id===ref.capture)?.logs
    if(!original||!logs?.matched||logs.actual?.length!==ref.rows)return false
    return original.trimEnd().split(/\r?\n/).slice(1).every((line,i)=>{
      const match=/^([^,]+),"(.*)"$/.exec(line)
      return match&&logs.actual[i]==='['+match[1]+'] '+match[2].replaceAll('""','"')
    })
  })
}

export function taiwanFinancialPrecisionEvidence(report,hash) {
  const fixture='pine-tv-taiwan-financial-precision-20261128.json'
  const digest='dd18ef7902f478da078d492e3fc78c49da1ad190a7b936f1f05377c76eb29617'
  if(report?.fixture!==fixture || report.fixture_sha256!==digest || (hash && report.runtime_sha256!==hash) ||
    sha256(JSON.stringify(report))!=='e9c6c0ecc33be51940c3edda336ac5de73889e17e8e720838f891294cbed8c2e')return false
  const raw=verifiedTaiwanReplayInput(fixture,digest)
  if(!raw)return false
  const spec=JSON.parse(raw)
  if(report.financialAPI?.sha256!==spec.financialAPI.sha256 || report.cases?.length!==spec.captures.length)return false
  const refs=[...Object.values(spec.sources),...Object.values(spec.sites),spec.financialAPI,spec.siteFinancials,
    spec.minuteAPI,spec.minuteInputs,spec.calendar,...spec.nativeFeeds.map(f=>({file:f.file,sha256:f.packed_sha256}))]
  if(!refs.every(f=>verifiedTaiwanReplayInput(f.file,f.sha256)))return false
  if(!financialReplaySourcesMatch(spec.supportingSources))return false
  for(const [i,ref] of spec.captures.entries()){
    const c=report.cases[i], packed=verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    if(c?.id!==ref.id || c.csv_sha256!==ref.csv_sha256 || c.source_sha256!==spec.sources[ref.source].sha256 || !packed)return false
    const csv=gunzipSync(packed)
    if(sha256(csv)!==ref.csv_sha256)return false
    const [header,...lines]=csv.toString('utf8').trimEnd().split(/\r?\n/).map(line=>line.split(','))
    const rows=lines.filter(row=>row[header.indexOf('Bar ordinal')]!=='')
    const times=c.priceInputs?.eligibleTimes
    if(!Array.isArray(times) || times.length!==c.priceInputs.eligible || rows.length!==ref.activeRows)return false
    const eligible=new Set(times), selected=rows.filter(row=>eligible.has(Number(row[0])*1000))
    if(selected.length!==times.length || c.sameInputs?.status!=='model' || c.sameInputs.differences!==0 ||
       c.sameInputs.compared!==selected.length*spec.columns[ref.source].length)return false
    for(const [samples,model] of [[rows,c.native],[selected,rows.length===selected.length?c.site:c.sameInputs]]){
      if(model?.status!=='model' || model.differences!==0)return false
      for(const title of spec.columns[ref.source]){
        const col=header.indexOf(title), check=model.columns?.[title]
        if(col<0 || !check || check.compared!==samples.length || check.differences!==0)return false
        const points=samples.map(row=>[Number(row[0])*1000,row[col]===''?null:Number(row[col])])
        if(sha256(JSON.stringify(points))!==check.replay_sha256 || check.native_sha256!==check.replay_sha256)return false
      }
    }
  }
  // Each claimed quarterly issuer has both weekly and monthly site candles.
  // The longer Taiwan minute windows with different inputs remain pending.
  return ['2330','2317','6488'].every(code=>['1W','1M'].every(tf=>
    report.cases.some(c=>c.id===code+'-'+tf+'-13' && c.priceInputs.eligible===13))) &&
    report.cases.some(c=>c.id==='inventory-6488-1D-450-history' && c.priceInputs.eligible===450)
}

export function taiwanProfitMarginEvidence(report,hash) {
  return taiwanIncomeStatementEvidence(report,hash,{
    fixture:'pine-tv-taiwan-profit-margins-20261128.json',
    digest:'80a0f3ec488237b4ccfa8ca4a377513ebd119d7096a935b2d441223bb9d97ccb',
    reportDigest:'917050441efa2a326d68e131e934baa10c91993da1f0a8d6dd550988a34f4abc',
    program:'matrix', operands:{GROSS_MARGIN:'GROSS_PROFIT',OPERATING_MARGIN:'OPER_INCOME',NET_MARGIN:'NET_INCOME'},
  })
}

export function taiwanRevenueCostEvidence(report,hash) {
  return taiwanIncomeStatementEvidence(report,hash,{
    fixture:'pine-tv-taiwan-revenue-costs-20261128.json',
    digest:'fc0ff89614f08c88479e89e324b6ddc07e0f38f71de0ab41fbd95b134eb24926',
    reportDigest:'663265a5d24003dca3a6775b867cf82770305e3136c0d4a8a549ae2392f085d0',
    program:'costs', operands:{COST_OF_GOODS:'GROSS_PROFIT'},
  })
}

export function taiwanChartEndpointEvidence(report,hash) {
  const fixture='pine-tv-taiwan-chart-endpoints-20261128.json'
  const digest='eca0267951f7b0dac500f704d542242eb88946b4cb6b75128e895b3fa6ca3426'
  if(report?.fixture!==fixture || report.fixture_sha256!==digest || (hash && report.runtime_sha256!==hash) ||
     sha256(JSON.stringify(report))!=='8e9630959cf350013362303fab42a370d88c97c8ffa7bc9e6558ee9ef475b7ba')return false
  const bytes=verifiedTaiwanReplayInput(fixture,digest)
  if(!bytes)return false
  const spec=JSON.parse(bytes), read=ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)
  if(![...Object.values(spec.sources),...Object.values(spec.sites),spec.calendar,spec.minuteAPI,spec.minuteInputs,
    spec.controlProgram,...spec.peerControls,...spec.peerControls.flatMap(r=>r.logs?[r.logs]:[])].every(read))return false
  if(report.cases.length!==spec.captures.length)return false
  return spec.captures.every((ref,i)=>{
    const result=report.cases[i],packed=verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    if(!packed || result.id!==ref.id || result.source_sha256!==spec.sources[ref.source].sha256 ||
       result.csv_sha256!==ref.csv_sha256)return false
    const csv=gunzipSync(packed)
    if(sha256(csv)!==ref.csv_sha256)return false
    const [head,...all]=csv.toString('utf8').trimEnd().split(/\r?\n/).map(line=>line.split(','))
    const cols=spec.columns[ref.source], rows=all.filter(row=>row[head.indexOf('Chart end')]!=='')
    const times=new Set(result.inputs.eligible), selected=rows.filter(row=>times.has(Number(row[0])*1000))
    if(rows.length!==ref.activeRows||selected.length!==result.inputs.eligible.length)return false
    return [[rows,result.native],[selected,result.sameInputs]].every(([bars,run])=>
      run.status==='model' && !run.differences && run.compared===bars.length*cols.length && cols.every(title=>{
        const col=head.indexOf(title), check=run.columns[title]
        if(col<0||check.compared!==bars.length||check.differences||check.replay_sha256!==check.native_sha256)return false
        return check.replay_sha256===sha256(JSON.stringify(bars.map(row=>
          [Number(row[0])*1000,row[col]===''?null:Number(row[col])])))
      }))
  })
}

export function taiwanTimestampEvidence(report,hash) {
  const fixture='pine-tv-taiwan-timestamps-20261128.json'
  const digest='d22b49c1169f3bd7862b689f96533385ec965b76c1347b0de93a986ffd320c80'
  if(report?.fixture!==fixture || report.fixture_sha256!==digest || (hash&&hash!==report.runtime_sha256) ||
    sha256(JSON.stringify(report))!=='2e27dd5decc5efdffc037165f7f5075fe2d045b9c203813f9c958f3b78f472c0')return false
  const bytes=verifiedTaiwanReplayInput(fixture,digest)
  if(!bytes)return false
  const spec=JSON.parse(bytes)
  if(![...Object.values(spec.sources),...Object.values(spec.sites),spec.calendar,spec.minuteAPI,spec.minuteInputs,
      spec.controlProgram,...spec.peerControls,...spec.peerControls.flatMap(r=>r.logs?[r.logs]:[])]
    .every(ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)))return false
  function original(ref) {
    const packed=verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    if(!packed)return
    const csv=gunzipSync(packed)
    if(sha256(csv)===ref.csv_sha256)return csv
  }
  if(report.cases?.length!==spec.captures.length || report.diagnostics?.length!==spec.diagnostics.length ||
    !spec.diagnostics.every((d,i)=>{
      const result=report.diagnostics[i]
      return result?.source===d.source && result.source_sha256===spec.sources[d.source].sha256 &&
        result.phase===d.phase && result.phaseMatches && result.locationMatches && result.matched &&
        result.status==='diagnostic' && result.expected===d.message && result.message.includes(d.message) &&
        (!d.code || result.message.includes(d.code))
    }))return false
  return spec.captures.every((ref,i)=>{
    const result=report.cases[i],csv=original(ref),ledger=ref.trades&&original(ref.trades)
    if(!csv || result.id!==ref.id || result.csv_sha256!==ref.csv_sha256 ||
       result.source_sha256!==spec.sources[ref.source].sha256 || ref.trades&&(!ledger||result.trade_csv_sha256!==ref.trades.csv_sha256))return false
    if(ref.unconfirmedInput)return result.pending===ref.unconfirmedInput && !result.sameInputs && !result.native
    const [header,...all]=csv.toString('utf8').trimEnd().split(/\r?\n/).map(row=>row.split(','))
    const columns=spec.columns[ref.source],starts=header.flatMap((_,j)=>columns.every((name,k)=>header[j+k]===name)?[j]:[])
    if(starts.length!==1 || all.length!==ref.exported)return false
    const start=starts[0],rows=all.filter(row=>row[start]!=='')
    const eligible=new Set(result.inputs.eligible),site=rows.filter(row=>eligible.has(Number(row[0])*1000))
    if(rows.length!==ref.activeRows||site.length!==result.inputs.eligible.length||site.length&&!result.inputs.chartAxis)return false
    const trades=ledger&&tradeLedger(ledger)
    return [[rows,result.native],[site,result.sameInputs]].every(([selection,run])=>{
      if(run?.status!=='model'||run.compared!==columns.length*selection.length||run.differences)return false
      if(trades){
        const fills=run.trades?.fills
        if(selection.length!==ref.activeRows||!fills||fills.length!==trades.length||!trades.every((ref,j)=>
          Object.entries(ref).every(([key,value])=>sameTradeField(key,value,fills[j]?.[key]))))return false
      }
      return columns.every((title,j)=>{
        const check=run.columns[title]
        if(!check||check.differences||check.compared!==selection.length||check.native_sha256!==check.replay_sha256)return false
        const expected=selection.map(row=>[Number(row[0])*1000,row[start+j]===''?null:Number(row[start+j])])
        return check.replay_sha256===sha256(JSON.stringify(expected))
      })
    })
  })
}

// Validates the captured evidence, including any recorded disagreements.
// The release gate separately requires zero same-input differences.
export function taiwanPolylineEvidence(report,hash) {
  const fixture='pine-tv-taiwan-polylines-20261128.json'
  const digest='bacd1e32e88df18442257e829dcbe609bf9f963c98a913641f4026d93465790d'
  if(report?.fixture!==fixture || report.fixture_sha256!==digest || (hash&&hash!==report.runtime_sha256) ||
     sha256(JSON.stringify(report))!=='ac014c3c643481754b6b9cf0d92df351f594b5d647048cdbe395c9b58726fe99')return false
  const bytes=verifiedTaiwanReplayInput(fixture,digest)
  if(!bytes)return false
  const spec=JSON.parse(bytes)
  if(spec.version!==6 || report.cases?.length!==spec.captures.length || report.diagnostics?.length!==spec.diagnostics.length ||
    ![...Object.values(spec.sources),...Object.values(spec.sites),spec.image,spec.calendar,spec.minuteAPI,spec.minuteInputs,
      spec.controlProgram,...spec.peerControls,...spec.peerControls.flatMap(c=>c.logs?[c.logs]:[])]
      .every(ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)))return false
  if(!spec.diagnostics.every((d,i)=>{
    const result=report.diagnostics[i]
    const location=d.phase==='compile'?'第 '+d.line+' 行，第 '+d.column+' 欄':'第 '+d.line+' 行'
    return result?.source===d.source && result.source_sha256===spec.sources[d.source].sha256 &&
      result.status==='diagnostic' && result.phaseMatches && result.locationMatches && result.matched &&
      result.message.includes(d.code) && result.message.includes(d.message) && result.message.includes(location) &&
      (d.phase!=='runtime'||result.message.includes('Error on bar '+d.bar+':'))
  }))return false
  return capturedChartSeriesMatch(spec,report)
}

const polylineDailyBatches=new Map([
  ['collection',['8787e4f3fa3ce1afedbe27875e804e2b5fdb8d222ca515c3780f924663263b31','50d352382208cc7ba98361f1980f68175154f7cf903ca14d42f7280f251436d2']],
  ['allocation',['1f696ba2abdf5d97237c105ee44a1f6099e4c4bea21a27196efd03f6d4e1f96e','7768789c0aded0695fc75268e8f29304623a00c4956b0b47fb2f9990ecde62e5']],
])
export function taiwanPolylineCollectionEvidence(report,hash,batch='collection') {
  if(!polylineDailyBatches.has(batch))return false
  const [digest,reportDigest]=polylineDailyBatches.get(batch)
  const fixture='pine-tv-taiwan-polyline-'+batch+'-20261128.json'
  if(report?.fixture!==fixture||report.fixture_sha256!==digest||(hash&&hash!==report.runtime_sha256)||
    sha256(JSON.stringify(report))!==reportDigest)return false
  const bytes=verifiedTaiwanReplayInput(fixture,digest)
  if(!bytes)return false
  const spec=JSON.parse(bytes)
  if(spec.version!==6||spec.chart!=='TWSE_DLY:2330'||spec.session!=='regular'||spec.adjustForDividends||
    spec.timezone!=='Asia/Taipei'||!spec.marketClosed||spec.chartType!=='standard candles'||
    report.cases?.length!==spec.captures.length||
    ![...Object.values(spec.sources),spec.calendar].every(ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)))return false
  const priceRef=spec.sites['2330'],priceBytes=verifiedTaiwanReplayInput(priceRef.file,priceRef.sha256)
  if(!priceBytes)return false
  const prices=JSON.parse(gunzipSync(priceBytes))
  const stock=prices.instruments.find(s=>s.symbol==='2330')
  if(!stock||prices.through!==spec.through)return false
  return capturedChartSeriesMatch(spec,report,new Map(stock.bars.map(bar=>[bar.date,bar])))
}

function capturedChartSeriesMatch(spec,report,dailyPrices) {
  const normalized=new Map()
  return spec.captures.every((c,i)=>{
    const result=report.cases[i],packed=verifiedTaiwanReplayInput(c.file,c.packed_sha256)
    if(!packed||result?.id!==c.id||result.source_sha256!==spec.sources[c.source].sha256||result.csv_sha256!==c.csv_sha256)return false
    const csv=gunzipSync(packed)
    if(sha256(csv)!==c.csv_sha256)return false
    const [header,...all]=csv.toString('utf8').trimEnd().split(/\r?\n/).map(row=>row.split(','))
    const titles=c.titles??spec.columns[c.source],starts=header.flatMap((_,j)=>titles.every((name,k)=>header[j+k]===name)?[j]:[])
    if(starts.length!==1||all.length!==c.exported)return false
    const rows=all.slice(-c.activeRows),offset=starts[0],eligible=result.inputs.eligible
    if(eligible.length!==(result.inputs.firstDifference?.ordinal??rows.length) ||
       !eligible.every((time,j)=>time===Number(rows[j][0])*1000) ||
       ((c.source==='peer5'||c.source==='peer')&&!result.inputs.peerAxis))return false
    if(dailyPrices){
      if(c.timeframe!=='1D'||eligible.length!==c.calculatedBars||result.inputs.firstDifference!==null)return false
      for(const row of rows){
        const price=dailyPrices.get(new Date(Number(row[0])*1000).toISOString().slice(0,10))
        if(!price||price.market!=='twse'||price.volume_basis!=='twse_non_block'||Number(row[offset+3])!==price.non_block_volume||
          Number(row[offset+1])!==Date.parse(price.date+'T09:00:00+08:00')||
          Number(row[offset+2])!==Date.parse(price.date+'T13:25:00+08:00')||
          !['open','high','low','close'].every((field,j)=>price[field]===Number(row[j+1])))return false
      }
      const samples=sha256(JSON.stringify(rows.map(r=>[...r.slice(0,5),...r.slice(offset,offset+titles.length)])))
      if(c.repeatOf){
        const prior=normalized.get(c.repeatOf)
        if(!prior||c.byteIdentical!==(prior.csv===c.csv_sha256)||
          result.nativeBarsAndPlotsIdentical!==(prior.samples===samples))return false
      }
      normalized.set(c.id,{samples,csv:c.csv_sha256})
    }
    const inputs=rows.slice(0,eligible.length)
    return [[rows,result.native],[rows,result.site],[inputs,result.sameInputs]].every(([selection,run])=>{
      if(run?.status!=='model'||run.compared!==selection.length*titles.length)return false
      if(c.source==='vertices'&&selection.length===rows.length&&!run.geometry?.matched)return false
      let differences=0
      for(const [j,title] of titles.entries()){
        const check=run.columns[title]
        const expected=selection.map(row=>[Number(row[0])*1000,row[offset+j]===''?null:Number(row[offset+j])])
        if(check?.compared!==expected.length || check.native_sha256!==sha256(JSON.stringify(expected)) ||
           (check.replay_sha256===check.native_sha256)!==(check.differences===0))return false
        const mismatches=check.mismatches??[]
        if(mismatches.length!==check.differences || (mismatches.length&&JSON.stringify(check.first)!==JSON.stringify(mismatches[0])))return false
        const at=new Map(expected),seen=new Set()
        for(const row of mismatches){
          if(seen.has(row.time)||!at.has(row.time)||at.get(row.time)!==row.expected||row.present&&row.actual===row.expected)return false
          seen.add(row.time)
        }
        differences+=check.differences
      }
      return differences===run.differences
    })
  })
}

const minuteConstituentFixture='pine-tv-taiwan-minute-constituents-20261128.json'
const minuteBindingFixture='pine-tv-taiwan-minute-bindings-20261128.json'
const decemberVolumeTimings={file:'pine-site-taiwan-volume-watchdog-20261203.json',sha256:'5f242059d26982fffd12cf5a189db6875613b9ea38b07b410c72d3c0159b162d'}
const stockHistoryFixtures={
  'pine-tv-taiwan-signed-volume-20261128.json':{
    fixture:'dfa244f4d19a93827af1111952fb9a100bdc13693589c84699cfeeaa9a36a4fd',receipt:'e385d8066b631f3d6907742900bcb98bc902d3267631d3739dcba18c7147b0f5',
    archives:[
      {file:'pine-site-taiwan-signed-volume-20261128-before.json.gz',sha256:'cff3304595b38748664f9bbed0c6f47ca251ddffb51114f0f89adb1d9fed7030'},
      {file:'pine-site-taiwan-signed-volume-20261129-before.json.gz',sha256:'6f031bba969b5eb0e9f085a8cc1f9d7cd80c840f39966d0c406eef224b319245'},
      {file:'pine-site-taiwan-volume-watchdog-20261129.json',sha256:'4182fdd6daf31548b5ce0e9e6ee800e633208d2da0608687c9128a14d6e0646d'},
      decemberVolumeTimings,
    ]},
  'pine-tv-taiwan-nested-history-20261128.json':{
    fixture:'e8f27620828d26e6dee6e66e76f768efd6f639b4b2fabb89428198232a7b2327',receipt:'e18cc7dc1f0fed1544f3bbb6b703e5102984453ea84589df0075f34883ca80f0',
    archives:[
      {file:'pine-site-taiwan-nested-history-20261128-before.json.gz',sha256:'13ebf8eaca03a22fcff59bdc682b153a9fc34a9d7a470cbda20f032a471185b4'},
      {file:'pine-site-taiwan-nested-history-20261129-before.json.gz',sha256:'f2bab886bbd5ce148d550634c9ea3ae25f55fc02ceff8f1fb74c96b340028078'},
      {file:'pine-site-taiwan-volume-watchdog-20261202.json',sha256:'7b9d8d833368552fe955b65027f62e7a9adce5672c2b5355a13bcca3b2bd2250'},
      decemberVolumeTimings,
    ]},
  'pine-tv-taiwan-signed-volume-repeat-20261129.json':{
    archives:[decemberVolumeTimings],
    fixture:'0f0226425c4fe1dd32251b64f60b33c62d3612a1c6b347be47aa9cdd47f1744f',receipt:'f24eecda4b30f58a2648e63269374a257be1a07864064bb48cfd33f5feb54e0e'},
  'pine-tv-taiwan-tuple-controls-20261129.json':{
    fixture:'3f27075156e0256be26584d7370d071157a54cf16668490f7c7aace3f63ddc77',receipt:'9593640a20074bea95158180486f0778699febceec5d137b46754fe5d2165c27',
    archives:[{file:'pine-site-taiwan-tuple-controls-20261129-before.json.gz',sha256:'0d9e393dcaab05fd222def12c40f248d332cb837af38e4c1c0b7e056e22ae995'}]},
}

const stockHistoryReports=['pine-taiwan-signed-volume.json','pine-taiwan-nested-stock-history.json',
  'pine-taiwan-signed-volume-repeat.json','pine-taiwan-tuple-controls.json']

function matchedStockHistory(report){
  return report.cases.every(c=>[c.native,c.sameInputs].every(run=>run.status==='model'&&run.compared>0&&run.differences===0))&&
    (report.controls??[]).every(c=>c.native.matched)
}

// These receipts include timeouts and mismatching plots. Verify the recorded
// result independently of whether it satisfies the release requirement.
export function taiwanStockHistoryEvidence(report,hash){
  const pin=stockHistoryFixtures[report?.fixture]
  if(!pin||report.fixture_sha256!==pin.fixture||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||
    hash&&hash!==report.runtime_sha256||sha256(JSON.stringify(report))!==pin.receipt)return false
  const manifest=verifiedTaiwanReplayInput(report.fixture,pin.fixture)
  if(!manifest)return false
  const spec=JSON.parse(manifest)
  const inputs=spec.signedFixture?[spec.signedFixture]:
    [spec.library,spec.calendar,...Object.values(spec.sites),...Object.values(spec.minuteSources).flatMap(s=>[s.inputs,s.endpoint])]
  if(![...(pin.archives??[]),...Object.values(spec.sources),...inputs].every(r=>verifiedTaiwanReplayInput(r.file,r.sha256)))return false
  for(const capture of spec.logCaptures??[]){
    const packed=verifiedTaiwanReplayInput(capture.file,capture.packed_sha256)
    if(!packed||sha256(gunzipSync(packed))!==capture.csv_sha256)return false
  }
  if(report.cases.length!==spec.captures.length)return false
  return spec.captures.every((ref,i)=>{
    const item=report.cases[i],packed=verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    if(!packed||item.id!==ref.id||item.csv_sha256!==ref.csv_sha256||item.source_sha256!==spec.sources[ref.source].sha256)return false
    const csv=gunzipSync(packed)
    if(sha256(csv)!==ref.csv_sha256)return false
    const [header,...dat]=csv.toString('utf8').trimEnd().split(/\r?\n/)
    const titles=ref.titles?spec.titles[ref.titles]:spec.titles,cols=header.split(','),start=cols.indexOf(titles[0])
    if(dat.length!==ref.exported||start<0||!titles.every((t,j)=>cols[start+j]===t))return false
    const rows=dat.slice(-ref.activeRows).map(line=>line.split(',')), byTime=new Map(rows.map(r=>[1000*Number(r[0]),r]))
    if(byTime.size!==ref.activeRows)return false
    return ['native','site','sameInputs'].every(lane=>{
      const run=item[lane]
      if(run.status!=='model')return run.status==='timeout'||run.status==='diagnostic'
      let compared=0,differences=0
      for(const [j,title] of titles.entries()){
        const times=lane==='sameInputs'?item.inputs.eligible[item.inputs.columnGroups?.[title]??title]:[...byTime.keys()]
        const col=run.columns[title]
        if(!times||!col||col.compared!==times.length||new Set(times).size!==times.length)return false
        const expected=[]
        for(const time of times){
          const row=byTime.get(time)
          if(!row)return false
          expected.push([time,row[start+j]===''?null:Number(row[start+j])])
        }
        if(sha256(JSON.stringify(expected))!==col.reference)return false
        const actual=[...expected],changes=col.changes??[]
        if(changes.length!==col.differences)return false
        let previous=-1
        for(const change of changes){
          const [index,value]=change
          if(!Number.isSafeInteger(index)||index<=previous||index>=actual.length||![1,2].includes(change.length))return false
          if(change.length===2&&value===expected[index][1])return false
          actual[index]=change.length===1?null:[times[index],value]
          previous=index
        }
        if(sha256(JSON.stringify(actual))!==col.replay)return false
        compared+=times.length
        differences+=changes.length
      }
      return compared===run.compared&&differences===run.differences
    })
  })
}

export function taiwanMinuteConstituentEvidence(report,hash) {
  if(report?.fixture!==minuteConstituentFixture||report.bindingFixture!==minuteBindingFixture||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||(hash&&report.runtime_sha256!==hash)||
    sha256(JSON.stringify(report))!=='ce602bd7246f3f17d7243d2e6251abb82a16f19674f03821648b5a6fa51cdd18')return false
  const fixture=verifiedTaiwanReplayInput(minuteConstituentFixture,'76873836b5927b4c140ae9e02260e647256db66b085daedc02b4683e564eeee1')
  const binding=verifiedTaiwanReplayInput(minuteBindingFixture,'0127cebdca81f31346eafee5205cffc715828b2e5febb14a3de85e774597091c')
  if(!fixture||!binding||sha256(fixture)!==report.fixture_sha256||sha256(binding)!==report.binding_sha256)return false
  const spec=JSON.parse(fixture),bindings=JSON.parse(binding),sources={...spec.sources,...bindings.sources}
  const prices=[...Object.values(spec.sites),spec.calendar,spec.minuteAPI,spec.minuteInputs,spec.peerMinuteAPI,spec.peerMinuteInputs]
  const captures=[...spec.captures,...bindings.captures]
  if(![...Object.values(sources),...prices].every(ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256))||
    captures.length!==report.cases?.length||report.diagnostics?.length!==spec.diagnostics.length)return false
  if(!spec.diagnostics.every((ref,i)=>{
    const d=report.diagnostics[i]
    return d?.matched&&d.status==='diagnostic'&&d.source===ref.source&&d.source_sha256===sources[ref.source].sha256&&
      d.phase===ref.phase&&d.message.includes(ref.code)&&d.message.includes(ref.message)&&
      (ref.line===undefined||d.message.includes('第 '+ref.line+' 行，第 '+ref.column+' 欄'))
  }))return false
  for(const c of [...spec.historyControls,...bindings.earlierExports]){
    const packed=verifiedTaiwanReplayInput(c.file,c.packed_sha256)
    if(!packed||sha256(gunzipSync(packed))!==c.csv_sha256)return false
  }
  return captures.every((c,i)=>{
    const result=report.cases[i],packed=verifiedTaiwanReplayInput(c.file,c.packed_sha256)
    if(!packed||result?.id!==c.id||result.source_sha256!==sources[c.source].sha256||result.csv_sha256!==c.csv_sha256)return false
    const raw=gunzipSync(packed)
    if(sha256(raw)!==c.csv_sha256)return false
    const [header,...data]=raw.toString('utf8').trimEnd().split(/\r?\n/).map(row=>row.split(','))
    const rows=data.slice(-c.activeRows), start=header.indexOf(c.titles[0]),eligible=new Set(result.inputs.eligible)
    if(data.length!==c.exported||eligible.size!==result.inputs.eligible.length||!c.titles.every((t,j)=>header[start+j]===t))return false
    const same=rows.filter(r=>eligible.has(Number(r[0])*1000))
    if(same.length!==eligible.size||rows.length!==same.length+Object.values(result.inputs.excluded).reduce((n,v)=>n+v,0))return false
    return [[result.native,rows],[result.sameInputs,same]].every(([run,selection])=>
      run.status==='model'&&run.differences===0&&run.compared===selection.length*c.titles.length&&c.titles.every((title,j)=>{
        const col=run.columns[title]
        const expected=selection.map(r=>[Number(r[0])*1000,r[start+j]===''?null:Number(r[start+j])])
        return col?.compared===selection.length&&col.differences===0&&col.native_sha256===sha256(JSON.stringify(expected))&&
          col.replay_sha256===col.native_sha256
      }))
  })
}

const displayFixture='pine-tv-taiwan-display-20261128.json'
const displayDigest='29b38986dfa9c84b6a4d847ae6bbc3d55d1740226eb6ca231237c212acdbe021'
export function taiwanDisplayEvidence(report,hash) {
  if(report?.fixture!==displayFixture||report.fixture_sha256!==displayDigest||(hash&&report.runtime_sha256!==hash)||
    sha256(JSON.stringify(report))!=='0842883cd189f350fe68f192c09ecadeb7bfaebf9130729772cf8e9907780491')return false
  const raw=verifiedTaiwanReplayInput(displayFixture,displayDigest)
  if(!raw)return false
  const spec=JSON.parse(raw)
  const refs=[...Object.values(spec.sources),...Object.values(spec.sites),spec.calendar,spec.minuteAPI,spec.minuteInputs,
    spec.controlProgram,...spec.peerControls,...spec.peerControls.flatMap(c=>c.logs?[c.logs]:[]),
    ...spec.captures.flatMap(c=>c.image?[c.image]:[])]
  if(spec.version!==6||spec.chart!=='TWSE_DLY:2330'||spec.session!=='regular'||spec.adjustForDividends||
    spec.captures.length!==37||report.cases?.length!==spec.captures.length||report.diagnostics?.length!==spec.diagnostics.length||
    !refs.every(ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256))||
    !capturedChartSeriesMatch(spec,report))return false
  if(!spec.diagnostics.every((d,i)=>{
    const result=report.diagnostics[i]
    return result?.matched&&result.status==='diagnostic'&&result.source===d.source&&result.source_sha256===spec.sources[d.source].sha256&&
      result.message.includes('第 '+d.line+' 行，第 '+d.column+' 欄')&&result.message.includes(d.code)&&result.message.includes(d.message)
  }))return false
  return spec.captures.every((c,i)=>{
    const {native,site,sameInputs}=report.cases[i]
    return native.exportedTitlesMatch&&site.exportedTitlesMatch&&sameInputs.exportedTitlesMatch&&native.differences===0&&sameInputs.differences===0&&
      [native,site].every(lane=>{
        const shown=lane.readouts
        return shown?.matched&&JSON.stringify(shown.legend)===JSON.stringify(c.ui.legend)&&
          (shown.dataWindow===c.ui.dataWindow||c.ui.dataWindowTruncated&&shown.dataWindow.startsWith(c.ui.dataWindow+' '))
      })
  })
}

export function taiwanDisplayChartEvidence(report,chart,hash,rendererHash) {
  if(!chart||chart.fixture!==displayFixture||chart.fixture_sha256!==displayDigest||chart.runtime_sha256!==report?.runtime_sha256||
    (hash&&chart.runtime_sha256!==hash)||!/^[a-f0-9]{64}$/.test(chart.renderer_sha256)||
    (rendererHash&&rendererHash!==chart.renderer_sha256)||chart.cases?.length!==8||
    sha256(JSON.stringify(chart))!=='3cca7c7676d5c1be67c37db4828d8ab243583c6e78b3cc4a320d1d10a445b5af')return false
  const bytes=verifiedTaiwanReplayInput(displayFixture,displayDigest)
  if(!bytes)return false
  const spec=JSON.parse(bytes)
  return chart.cutoff===spec.through && ['singles','unions-low','unions-high','minus-low','minus-high','aliases','aliases-off','equality'].every((id,i)=>{
    const native=spec.captures.find(c=>c.id===id),row=chart.cases[i]
    const paired=report.cases.find(c=>c.id===id)
    return row?.id===id && paired?.inputs.firstDifference===null && row.time===native.last&&row.source_sha256===spec.sources[native.source].sha256&&
      row.csv_sha256===native.csv_sha256&&row.dataWindow===native.ui.dataWindow&&JSON.stringify(row.legend)===JSON.stringify(native.ui.legend)&&
      (id!=='singles'||JSON.stringify(row.ink?.pane)==='[false,true,false,false,false,false,true]'&&
        JSON.stringify(row.ink?.scale)==='[false,false,true,false,false,false,true]')
  })
}

function taiwanIncomeStatementEvidence(report,hash,{fixture,digest,reportDigest,program,operands}) {
  const matched=new Map()
  if(report?.fixture!==fixture || report.fixture_sha256!==digest || (hash && report.runtime_sha256!==hash) ||
     sha256(JSON.stringify(report))!==reportDigest)return matched
  const raw=verifiedTaiwanReplayInput(fixture,digest)
  if(!raw)return matched
  const spec=JSON.parse(raw)
  const read=ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)
  const original=ref=>{
    const compressed=verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    if(!compressed)return
    const bytes=gunzipSync(compressed)
    if(sha256(bytes)===ref.csv_sha256)return bytes
  }
  const diagnostics=spec.diagnostics??[]
  if(report.api?.sha256!==spec.api.after.sha256 || report.siteFinancials?.sha256!==spec.siteFinancials.sha256 ||
     report.cases?.length!==spec.captures.length || report.diagnostics?.length!==diagnostics.length ||
     ![...Object.values(spec.sources),...Object.values(spec.api),spec.siteFinancials,spec.site,spec.calendar,spec.minuteAPI,spec.minuteInputs].every(read) ||
     !original(spec.longMinuteControl)||!original(spec.weeklyControl)||(spec.dailyControl&&!read(spec.dailyControl)))return matched
  if(!financialReplaySourcesMatch(spec.supportingSources))return matched
  if(!diagnostics.every((d,i)=>report.diagnostics[i]?.ticker===d.ticker && report.diagnostics[i].matched &&
       report.diagnostics[i].actual===d.message && report.diagnostics[i].status==='diagnostic'))return matched
  for(const [i,ref] of spec.captures.entries()){
    const bytes=original(ref), result=report.cases[i]
    if(!bytes || result.id!==ref.id || result.csv_sha256!==ref.csv_sha256 ||
       result.source_sha256!==spec.sources[ref.source].sha256 || result.site?.status!=='model' || result.nativePrices?.status!=='model')return new Map()
    if(ref.priorExport && !original(ref.priorExport))return new Map()
    if(ref.source!==program||ref.timeframe!=='1D'||ref.calculatedBars!==300||ref.repeatOf)continue
    const [head,...lines]=bytes.toString('utf8').trimEnd().split(/\r?\n/).map(s=>s.split(','))
    if(lines.length!==ref.activeRows || result.priceInputs?.eligible?.length!==lines.length ||
       lines.some((row,j)=>Number(row[0])*1000!==result.priceInputs.eligible[j]))return new Map()
    for(const [field,operand] of Object.entries(operands))for(const period of ['FQ','FH','FY','TTM']){
      if(field==='OPERATING_MARGIN' && period==='TTM')continue
      const label=field+'/'+period
      const titles=[field+' '+period+' on',field+' '+period+' off',operand+' '+period+' off','TOTAL_REVENUE '+period+' off']
      if(!titles.every(title=>{
        const col=head.indexOf(title), check=result.site.columns?.[title]
        if(col<0||!check||check.compared!==lines.length||check.differences!==0)return false
        const points=lines.map(row=>[Number(row[0])*1000,row[col]===''?null:Number(row[col])])
        return sha256(JSON.stringify(points))===check.replay_sha256 && check.native_sha256===check.replay_sha256
      }))continue
      const missing=result.site.columns[titles[1]].missing===lines.length
      if(!matched.has(label))matched.set(label,{values:[],missing:[]})
      matched.get(label)[missing?'missing':'values'].push(ref.ticker.split(':')[1])
    }
  }
  return matched
}

export function taiwanBalanceSheetEvidence(report,hash) {
  const result=new Map()
  const manifest='pine-tv-taiwan-balance-sheets-20261128.json'
  const digest='80a5b5c2d144bf3ccdabf30105953d5ae5ad02290d67272519d7b9bd28d3e3e7'
  if(report?.fixture!==manifest || report.fixture_sha256!==digest || (hash && report.runtime_sha256!==hash) ||
    sha256(JSON.stringify(report))!=='e9aaf43f1038b5d9b3527c216fde068ffdb417ad1218cfefc8b020277cd009dc')return result
  const raw=verifiedTaiwanReplayInput(manifest,digest)
  if(!raw)return result
  const spec=JSON.parse(raw)
  const refs=[spec.site,spec.financialInputs,...Object.values(spec.api),...Object.values(spec.componentApi)]
  if(!refs.every(ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)))return result
  if(!financialReplaySourcesMatch(spec.supportingSources))return result
  const checks=new Map()
  for(const ref of [...spec.captures,...spec.componentCaptures]){
    const packed=verifiedTaiwanReplayInput(ref.file,ref.sha256)
    if(!packed || !verifiedTaiwanReplayInput(ref.source.file,ref.source.sha256))return new Map()
    const csv=gunzipSync(packed)
    if(sha256(csv)!==ref.csv_sha256)return new Map()
    if(ref.firstOrdinal>0)continue
    const detailed=Array.isArray(ref.periods)
    const receipt=detailed?spec.componentApi.after:spec.api.after
    const c=(detailed?report.components:report.cases).find(r=>r.stage==='after' && r.id===ref.id)
    if(c?.status!=='model' || c.source_sha256!==ref.source.sha256 || c.api_sha256!==receipt.sha256 ||
      c.csv_sha256!==ref.csv_sha256)return new Map()
    const [header,...rows]=csv.toString('utf8').trimEnd().split(/\r?\n/).map(line=>line.split(','))
    const times=rows.map(row=>Number(row[0])*1000)
    const controls=['open','high','low','close','Chart end','Share volume'].map(key=>header.indexOf(key))
    const bars=rows.map((row,i)=>[times[i],...controls.map(col=>Number(row[col]))])
    if(rows.length!==ref.bars || sha256(JSON.stringify(bars))!==report.chart_inputs_sha256)return new Map()
    for(const period of ref.periods??[ref.period])for(const field of detailed?spec.componentFields:spec.fields){
      if(changedHalfYearQuery(ref.issuer,field,period))continue
      const titles=detailed?['event','carry'].map(g=>period+' '+field+' '+g):['on','off'].map(g=>field+' '+g)
      const match=titles.every(title=>{
        const col=header.indexOf(title),check=c.outputs[title]
        if(check.differences || check.compared!==rows.length || col<0)return false
        const points=rows.map((row,i)=>[times[i],row[col]===''?null:Number(row[col])])
        return sha256(JSON.stringify(points))===check.replay_sha256
      })
      const key=field+'/'+period
      if(!checks.has(key))checks.set(key,new Map())
      const byIssuer=checks.get(key)
      byIssuer.set(ref.issuer,match && byIssuer.get(ref.issuer)!==false)
    }
  }
  for(const [key,byIssuer] of checks){
    const issuers=[...byIssuer.keys()].filter(issuer=>byIssuer.get(issuer))
    if(issuers.length)result.set(key,issuers)
  }
  return result
}

export function taiwanAccountCurrencyEvidence(report,hash) {
  const manifest='pine-tv-taiwan-account-currency-20261128.json'
  const digest='f666339f16f58af23c7af976289eeb6ca710f89f9cf7c2e31f1b50b52b9d9248'
  if(report?.fixture!==manifest || report.fixture_sha256!==digest || !/^[0-9a-f]{64}$/.test(report.runtime_sha256) ||
    (hash && hash!==report.runtime_sha256))return
  const bytes=verifiedTaiwanReplayInput(manifest,digest)
  if(!bytes)return
  const spec=JSON.parse(bytes)
  const read=ref=>ref&&verifiedTaiwanReplayInput(ref.file,ref.sha256)
  const csv=ref=>{
    const packed=verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    if(!packed)return
    const raw=gunzipSync(packed)
    if(sha256(raw)===ref.csv_sha256)return raw
  }
  const market=read(spec.site), registry=read(spec.siteRates)
  if(!market || !registry || report.site?.sha256!==spec.site.sha256 || report.siteRates?.sha256!==spec.siteRates.sha256)return
  const quotes=JSON.parse(gunzipSync(market)).instruments.find(stock=>stock.symbol==='2330')?.bars
  const fx=spec.captures.find(c=>c.id==='fx-reference'), history=spec.extendedRates
  const rates=JSON.parse(registry)
  if(!quotes || rates.through!==spec.through || rates.pairs.length!==2 || !rates.pairs.every(p=>p.registered===0) ||
    !read(history.source) || !csv(history.data) || report.extendedRateReference!==history.data.csv_sha256 ||
    report.rateReference!==fx.data.csv_sha256 || report.cases?.length!==19 || report.diagnostics?.length!==2)return
  // These replays share the extended daily input even for the short explicit
  // requests. Preserve their observed discrepancies as part of the evidence.
  const common=report.cases.filter(c=>c.lane==='common-history')
  if(sha256(JSON.stringify(common))!=='79877ee3f9a7ced577d3523ac033a81506aef4932852212f9355a81a9dc0f901')return
  for(const ref of spec.captures){
    const raw=csv(ref.data)
    if(!raw || !read(ref.source) || ref.trades && !csv(ref.trades) || ref.previousTradeExport && !csv(ref.previousTradeExport))return
    const [header,...rows]=raw.toString('utf8').trimEnd().split(/\r?\n/).map(line=>line.split(','))
    if(rows.length!==quotes.length || !rows.every((r,i)=>{
      const quote=quotes[i]
      return Number(r[0])*1000===Date.parse(quote.date+'T09:00:00+08:00') &&
        ['open','high','low','close'].every((key,col)=>Number(r[col+1])===quote[key]) &&
        Number(r[header.indexOf('Share volume')])===quote.non_block_volume
    }))return
    const usesFX=ref===fx || ref.currency==='USD'
    for(const lane of usesFX?['native-rates','site']:['site']){
      const c=report.cases.find(c=>c.id===ref.id && c.lane===lane)
      if(!c || c.csv_sha256!==ref.data.csv_sha256 || c.source_sha256!==ref.source.sha256)return
      const brokerOnly=ref.id==='usd-percent'||ref.id==='usd-contract'
      const requested=usesFX?(brokerOnly?['TWD']:['TWD','USD']):[]
      if(!Array.isArray(c.reads) || JSON.stringify(c.reads)!==JSON.stringify(requested.map(base=>['events','currency_rate',base])))return
      if(usesFX && lane==='site'){
        if(c.status!=='diagnostic' || c.diagnostic!=='本站尚無對應的總經或匯率資料集' || c.outputs || c.trades)return
        continue
      }
      if(c.status!=='model')return
      if(usesFX && c.rate_sha256!==(brokerOnly?history.data.csv_sha256:fx.data.csv_sha256))return
      for(const title of ref.columns){
        const col=header.indexOf(title), output=c.outputs?.[title]
        if(col<0 || !output || output.compared!==rows.length || output.differences!==0)return
        const points=rows.map(r=>[Number(r[0])*1000,r[col]===''?null:Number(r[col])])
        const valid=points.filter(([,v])=>v!==null)
        if(output.replay_sha256!==sha256(JSON.stringify(points)) || output.missing!==points.length-valid.length ||
          output.firstValid!==(valid[0]?.[0]??null) || output.lastValid!==(valid.at(-1)?.[0]??null))return
      }
      if(ref.trades){
        const n=ref.trades.rows/2
        const checks=c.trades?.checks
        if(c.trades?.expected!==n || c.trades.actual!==n || !checks ||
          !['side','open','qty','entryDate','exitDate','entryId','exitId','entryPrice','exitPrice','duration','pnl','commission','maxRunup','maxDrawdown'].every(field=>
            checks[field]?.compared===n && checks[field].differences===0))return
      }
    }
  }
  for(const d of spec.diagnostics){
    const observed=report.diagnostics.find(c=>c.id===d.id)
    if(!read(d.source) || observed?.status!=='diagnostic' || observed.source_sha256!==d.source.sha256 ||
       !observed.matched || observed.expected!==d.message || observed.actual!==d.message)return
  }
  const scopes=new Map()
  for(const key of ['strategy.cancel','strategy.cancel_all','strategy.closedtrades.first_index'])
    scopes.set(key,'台積電 300 根日 K 已核對當次取消、下一棒取消、重用訂單 ID、取消出場與取消全部訂單，含收盤與隔棒開盤成交')
  for(const key of ['strategy.account_currency','request.currency_rate'])
    scopes.set(key,'台幣帳戶、省略幣別及 currency.NONE 已逐棒核對，包含直接傳參、先存入變數、缺值與兩份原生錯誤診斷。本站台美匯率與共用歷史的起算差異待核對')
  for(const key of ['strategy.convert_to_account','strategy.convert_to_symbol'])
    scopes.set(key,'台幣帳戶已用本站行情逐棒核對正數、負數、零與缺值。美元有效匯率重播相符，共用較長匯率歷史時前 23 棒有差異，本站台美匯率待補')
  for(const name of ['netprofit','openprofit','grossprofit','grossloss','equity','closedtrades.profit','closedtrades.profit_percent',
    'closedtrades.commission','closedtrades.max_runup','closedtrades.max_drawdown','opentrades.profit','opentrades.commission',
    'opentrades.max_runup','opentrades.max_drawdown'])
    scopes.set('strategy.'+name,'台積電日 K 美元帳戶，百分比及每股固定手續費各 75 筆交易已用原生匯率核對，本站匯率待補')
  return scopes
}

export function taiwanCalculationModeEvidence(report,hash) {
  const fixture='pine-tv-taiwan-calculation-modes-20261128.json'
  const digest='6c472881cf05db1a0a8759a1eed1375a9a59cc8cb32a0aeed596b6c18a465609'
  if(report?.fixture!==fixture||report.fixture_sha256!==digest||(hash&&report.runtime_sha256!==hash)||
    sha256(JSON.stringify(report))!=='96c2277d865c195c37bc87a6de3d80221976f5eaaaace800b974dc4d8ecf90ab')return
  const raw=verifiedTaiwanReplayInput(fixture,digest)
  if(!raw)return
  const spec=JSON.parse(raw)
  const refs=[...Object.values(spec.sites),...Object.values(spec.sources),spec.minuteAPI,spec.minuteInputs,spec.calendar]
  if(!refs.every(ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)))return
  if(!spec.diagnostics.every(d=>report.diagnostics.some(r=>r.source===d.source&&r.matched&&
    r.actual==='第 '+d.line+' 行，第 '+d.column+' 欄：'+d.message+' ('+d.code+')')))return
  const decode=ref=>{
    const packed=verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    if(!packed)return
    const bytes=gunzipSync(packed)
    if(sha256(bytes)===ref.csv_sha256)return bytes.toString('utf8')
  }
  for(const ref of spec.captures){
    const c=report.cases.find(item=>item.id===ref.id), columns=spec[ref.source+'Columns']
    if(!c||c.native.status!=='model'||c.site.status!=='model')return
    const csv=decode(ref.chartExport)
    if(!csv)return
    const [header,...all]=csv.trimEnd().split(/\r?\n/).map(line=>line.split(','))
    if(JSON.stringify(header.slice(6))!==JSON.stringify(columns)||
      [c.native,c.site].some(run=>JSON.stringify(run.titles)!==JSON.stringify(columns)))return
    const selected=new Set(c.inputs.eligibleTimes)
    const native=all.slice(-ref.calculatedBars), site=native.filter(row=>selected.has(Number(row[0])*1000))
    if(site.length!==selected.size)return
    for(const [i,title] of columns.entries())for(const [rows,run] of [[native,c.native.all],[site,c.site.matching]]){
      const points=rows.map(row=>[Number(row[0])*1000,row[6+i]===''?null:Number(row[6+i])])
      const output=run.outputs[title]
      if(output.differences!==0||output.compared!==points.length||output.compared_sha256!==sha256(JSON.stringify(points)))return
    }
    if(ref.trades){
      const ledger=decode(ref.trades)
      if(!ledger||ledger.trimEnd().split(/\r?\n/).length!==2*ref.tradeCount+1||
        [c.native,c.site].some(run=>run.trades.expected!==ref.tradeCount||run.trades.actual!==ref.tradeCount||run.trades.differences))return
    }
  }
  return true
}

export function taiwanModeLibraryEvidence(report,hash) {
  const fixture='pine-tv-taiwan-calculation-modes-20261128-library.json'
  const digest='720d8ce8737bfb250ba880e10ff241905554fcfcd96ebf1872dde63205f4ff41'
  if(report?.fixture!==fixture || report.fixture_sha256!==digest || !/^[0-9a-f]{64}$/.test(report.runtime_sha256) ||
    (hash && report.runtime_sha256!==hash))return
  const raw=verifiedTaiwanReplayInput(fixture,digest)
  if(!raw)return
  const spec=JSON.parse(raw)
  if(report.source_sha256!==spec.source.sha256 || ![spec.source,spec.calendar,...Object.values(spec.sites)]
      .every(ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)) || report.cases?.length!==spec.captures.length)return
  for(const capture of spec.captures){
    const result=report.cases.find(c=>c.symbol===capture.chart && c.timeframe===capture.timeframe)
    const packed=verifiedTaiwanReplayInput(capture.file,capture.sha256)
    if(!packed || result?.csv_sha256!==capture.csv_sha256 || result.matchingInputs!==capture.rows || result.bars!==capture.rows)return
    const csv=gunzipSync(packed)
    if(sha256(csv)!==capture.csv_sha256)return
    const [header,...rows]=csv.toString('utf8').trimEnd().split(/\r?\n/).map(line=>line.split(','))
    if(rows.length!==capture.rows || JSON.stringify(header.slice(6))!==JSON.stringify(spec.columns))return
    for(const lane of [result.native,result.site]){
      if(lane?.status!=='model' || JSON.stringify(lane.titles)!==JSON.stringify(spec.columns))return
      for(const [i,title] of spec.columns.entries()){
        const points=rows.map(row=>[Number(row[0])*1000,row[i+6]===''?null:Number(row[i+6])])
        const out=lane.outputs?.[title]
        if(out?.compared!==points.length || out.differences!==0 || out.replay_sha256!==sha256(JSON.stringify(points)))return
      }
    }
  }
  return true
}

export function taiwanVolumeIndicatorEvidence(report,hash) {
  const manifest='pine-tv-taiwan-volume-indicators-20261128.json'
  const digest='8469b900704a411af53d6c0dda50a86b46341b0497fdc8ec1f1f6b8e35719e17'
  if(report?.fixture!==manifest || report.fixture_sha256!==digest ||
    !/^[0-9a-f]{64}$/.test(report.runtime_sha256) || (hash && hash!==report.runtime_sha256))return
  // Bind the audited site history and the exact worker that produced these results.
  if(sha256(JSON.stringify(report))!=='e33479e8d7cb8887bfe06bf70ae9aff7f755dbe08d53f2daca1ee59c74247745')return
  const bytes=verifiedTaiwanReplayInput(manifest,digest)
  if(!bytes)return
  const spec=JSON.parse(bytes)
  if(![spec.source,spec.site,spec.minuteInputs,spec.calendar].every(ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)))return
  const api=verifiedTaiwanReplayInput(spec.minuteAPI.file,spec.minuteAPI.sha256)
  if(!api || sha256(gunzipSync(api))!==spec.minuteAPI.response_sha256)return
  const pointwise=new Set(['bar_close_time','volume_shares','intraday_intensity','williams_variable_ad'])
  const names={
    accumulation_distribution:'Variables/ta.accdist',intraday_intensity:'Variables/ta.iii',on_balance_volume:'Variables/ta.obv',
    price_volume_trend:'Variables/ta.pvt',williams_ad:'Variables/ta.wad',williams_variable_ad:'Variables/ta.wvad',
    negative_volume_index:'Variables/ta.nvi',positive_volume_index:'Variables/ta.pvi',volume_weighted_ma:'Functions/ta.vwma',
    money_flow_index:'Functions/ta.mfi',monthly_vwap:'Functions/ta.vwap',
  }
  const counts=new Map()
  for(const ref of spec.captures) {
    const packed=verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    if(!packed)return
    const raw=gunzipSync(packed)
    if(sha256(raw)!==ref.csv_sha256)return
    if(ref.id.endsWith('-repeat')){
      if(report.repeatedDaily[ref.settings].first!==ref.csv_sha256)return
      continue
    }
    const c=report.cases.find(c=>c.id===ref.id)
    if(c?.native.status!=='model' || c.site.status!=='model' || c.csv_sha256!==ref.csv_sha256)return
    const [header,...exported]=raw.toString('utf8').trimEnd().split(/\r?\n/).map(line=>line.split(','))
    const rows=exported.slice(-ref.rows), matched=new Set(c.inputs.matchedTimes)
    for(const title of spec.columns){
      const column=header.indexOf(title)
      if(column<0)return
      const points=rows.map(row=>[Number(row[0])*1000,row[column]===''?null:Number(row[column])])
      const eligible=pointwise.has(title)?points.filter(([time])=>matched.has(time)):points.slice(0,c.inputs.matchingPrefix)
      for(const [lane,values] of [['native',points],['site',eligible]]){
        const result=c[lane].outputs[title]
        if(result.compared!==values.length || result.differences!==0 || result.compared_sha256!==sha256(JSON.stringify(values)))return
      }
      if(names[title])counts.set(names[title],(counts.get(names[title])??0)+eligible.length)
    }
  }
  return counts
}

export function taiwanDrawingArrayEvidence(report,hash) {
  const manifest='pine-tv-taiwan-drawing-arrays-20261128.json'
  const digest='374dce756b2e8d09f42efe6576018b91f31f8dbc6a3eb7a47151697fde680679'
  if(report?.fixture!==manifest || report.fixture_sha256!==digest || (hash && hash!==report.runtime_sha256) ||
    sha256(JSON.stringify(report))!=='62b3496e393e6e590247330c336fcf12453a6a2cc6b1fc691765b7423f05e77f')return
  const bytes=verifiedTaiwanReplayInput(manifest,digest)
  if(!bytes)return
  const spec=JSON.parse(bytes)
  if(![spec.site,spec.minuteInputs,spec.calendar].every(ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)))return
  const api=verifiedTaiwanReplayInput(spec.minuteAPI.file,spec.minuteAPI.sha256)
  if(!api || sha256(gunzipSync(api))!==spec.minuteAPI.response_sha256 ||
    JSON.parse(gunzipSync(api)).input_sha256!==spec.minuteInputs.sha256)return

  for(const ref of [...spec.minuteSources,...spec.captures]){
    const packed=verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    if(!packed || !verifiedTaiwanReplayInput(ref.source,ref.source_sha256))return
    const csv=gunzipSync(packed)
    if(sha256(csv)!==ref.csv_sha256)return
    const [header,...exported]=csv.toString('utf8').trimEnd().split(/\r?\n/).map(line=>line.split(','))
    if(exported.length!==(ref.exported??ref.rows))return
    if(spec.minuteSources.includes(ref))continue
    const c=report.cases.find(c=>c.id===ref.id)
    if(c?.native.status!=='model' || c.site.status!=='model' || c.csv_sha256!==ref.csv_sha256 ||
      c.source_sha256!==ref.source_sha256 || c.children?.some(b=>b.mismatched.length))return
    const bars=exported.slice(-ref.rows), eligible=new Set(c.eligible)
    for(const title of ref.columns){
      const col=header.indexOf(title)
      if(col<0)return
      const points=bars.map(row=>[Number(row[0])*1000,row[col]===''?null:Number(row[col])])
      const exact=(check,values)=>check?.compared===values.length && check.differences===0 &&
        check.replay_sha256===sha256(JSON.stringify(values))
      if(!exact(c.native.outputs[title],points) ||
        !exact((c.site.matchedInputs??c.site.outputs)[title],points.filter(([time])=>eligible.has(time))))return
    }
  }
  const results=new Map()
  for(const name of ['array.new_line','array.new_linefill','array.new_box','array.new_label','array.new_table','array.new_color'])
    results.set(name,'台積電 300 根日 K 已核對陣列長度、預設缺值及傳入的初始值，含圖形參照')
  results.set('array.new<type>','台積電 300 根日 K 已核對 array.new<line> 的長度與共用線條參照')
  for(const name of ['linefill.new','linefill.delete','linefill.all','linefill.get_line1','linefill.get_line2',
    'line.all','line.new','line.delete','line.get_x1','line.get_x2','line.get_y1','line.get_y2'])
    results.set(name,'台積電日、週、月 K 已核對通道次序、邊界座標與刪除後的參照。分鐘 K 僅採計行情相符的連續區段')
  for(const name of ['line.set_x1','line.set_x2','line.set_y1'])
    results.set(name,'台積電 300 根日 K 已核對移動線條端點後讀回的通道座標')
  for(const name of ['box.set_lefttop','box.get_left','box.get_top','label.set_x','label.get_x','label.get_text'])
    results.set(name,'台積電 300 根日 K 已核對透過陣列參照移動圖形後讀回的座標與標籤文字')
  for(const name of ['table.all','table.delete'])
    results.set(name,'台積電 300 根日 K 已核對透過陣列取得表格及刪除前後的表格數量')
  results.set('request.security_lower_tf','六種分鐘 K 的 78 根主圖棒已核對一分 K 元組與順序，本站主圖與子棒行情皆相同的 30 根已逐棒對上')
  return results
}

function taiwanIssuerEquityEvidence(hash) {
  const manifest='pine-tv-taiwan-issuer-equity-20261128.json'
  const digest='64115fe9bf8c02d633b14456dac728280afe287f3dc400e97daced79fdd3c4eb'
  const raw=verifiedTaiwanReplayInput(manifest,digest), file=new URL('pine-taiwan-issuer-equity.json',parityDirectory)
  if(!raw||!existsSync(file))return
  const spec=JSON.parse(raw), ref=spec.captures.find(c=>c.version===6), report=JSON.parse(readFileSync(file))
  const c=report.cases?.find(c=>c.version===6)
  if(report.fixture!==manifest||report.fixture_sha256!==digest||report.through!==spec.through||
     !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256||
     c?.rows!==ref.rows||c.status!=='model'||c.source_sha256!==ref.source.sha256||c.csv_sha256!==ref.csv_sha256||
     report.site?.sha256!==spec.site.sha256||!verifiedTaiwanReplayInput(spec.site.file,spec.site.sha256)||
     !verifiedTaiwanReplayInput(ref.source.file,ref.source.sha256))return
  const packed=verifiedTaiwanReplayInput(ref.file,ref.sha256)
  if(!packed)return
  const csv=gunzipSync(packed)
  if(sha256(csv)!==ref.csv_sha256)return
  const [header,...rows]=csv.toString('utf8').trimEnd().split(/\r?\n/).map(line=>line.split(','))
  const fields=new Map(), names={total:'shares_outstanding_total',float:'shares_outstanding_float',holders:'shareholders',employees:'employees'}
  const stamps=rows.map(row=>Number(row[header.indexOf('time')])*1000)
  if(rows.length!==ref.rows||stamps[0]!==ref.first||stamps.at(-1)!==ref.last)return
  const labels=['Chart',...spec.requests.map(request=>request.label)]
  const excluded=new Map()
  for(const label of labels){
    const input=c.inputs?.[label]
    if(!input||input.compared+input.gaps!==ref.rows||!Array.isArray(input.mismatches))return
    const times=new Set(input.mismatches.map(entry=>entry.time))
    if(times.size!==input.mismatches.length||[...times].some(time=>!stamps.includes(time)))return
    excluded.set(label,times)
  }
  let complete=labels.every(label=>excluded.get(label).size===0)
  for(const column of spec.columns){
    const [label,field]=column.split(' '), index=header.indexOf(column), result=c.outputs?.[column]
    if(index<0||!result)return
    const matches=stamps.map(time=>!excluded.get('Chart').has(time)&&!excluded.get(label).has(time))
    for(const [lane,sample] of [['all',rows],['sameCandles',rows.filter((_,i)=>matches[i])]]){
      const check=result[lane], valid=sample.filter(row=>row[index]!=='')
      const timeOf=row=>row?Number(row[header.indexOf('time')])*1000:null
      if(!check||check.compared!==sample.length||!sample.length||check.missing!==sample.length-valid.length||
         check.firstValid!==timeOf(valid[0])||check.lastValid!==timeOf(valid.at(-1))||
         !Number.isInteger(check.differences)||check.differences<0||check.differences>sample.length)return
    }
    if(result.all.differences)complete=false
    if(Object.hasOwn(names,field)){
      const key='syminfo.'+names[field], sum=fields.get(key)??{compared:0,missing:0,differences:0}
      for(const name of Object.keys(sum))sum[name]+=result.sameCandles[name]
      fields.set(key,sum)
    }
  }
  if(report.complete!==complete)return
  return {fields,complete}
}

export function taiwanShareholderEvidence(report, legend, hash, rendererHash) {
  const fixture='pine-tv-taiwan-holder-profiles-20261128.json'
  const digest='c3b4027c8369aeff3f6a2f714bc9658d03633eace6c8ce711d6e158dce6bb6be'
  const previous='64115fe9bf8c02d633b14456dac728280afe287f3dc400e97daced79fdd3c4eb'
  if(report?.fixture!==fixture || report.fixture_sha256!==digest || report.prior_sha256!==previous ||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256) || (hash && report.runtime_sha256!==hash) ||
    legend?.fixture_sha256!==digest || legend.runtime_sha256!==report.runtime_sha256 ||
    !/^[a-f0-9]{64}$/.test(legend.renderer_sha256) || (rendererHash && legend.renderer_sha256!==rendererHash))return
  const bytes=verifiedTaiwanReplayInput(fixture,digest), priorBytes=verifiedTaiwanReplayInput('pine-tv-taiwan-issuer-equity-20261128.json',previous)
  if(!bytes || !priorBytes)return
  const spec=JSON.parse(bytes), prior=JSON.parse(priorBytes)
  const read=ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)
  const after=read(spec.after), records=read(spec.records), exchange=read(spec.etfVolume)
  if(!after || !records || !exchange || sha256(gunzipSync(exchange))!==spec.etfVolume.raw_sha256 ||
    !read(spec.before) || !read(spec.source) || legend.fixture!==fixture || legend.source_sha256!==spec.source.sha256 ||
    report.cutoff!==spec.through || legend.through!==spec.through || legend.cases?.length!==spec.captures.length ||
    report.disclosures_sha256!==spec.disclosures.sha256 || report.records_sha256!==spec.records.sha256)return
  const file=new URL('../'+spec.disclosures.file,parityDirectory)
  if(!existsSync(file) || sha256(readFileSync(file))!==spec.disclosures.sha256)return
  const stocks=new Map(JSON.parse(gunzipSync(after)).instruments.map(stock=>[stock.symbol,stock]))
  const exchangeReport=JSON.parse(gunzipSync(exchange))
  const volumeColumn=exchangeReport.fields.indexOf('成交股數')
  const exchangeDay=exchangeReport.data.find(row=>row[0]==='114/11/21')
  const siteDay=stocks.get('0050')?.bars.find(bar=>bar.date==='2025-11-21')
  if(exchangeReport.stat!=='OK' || !exchangeReport.title.includes('0050') || volumeColumn<0 ||
    Number(exchangeDay?.[volumeColumn]?.replaceAll(',',''))!==327691489 || siteDay?.volume!==327691489)return
  const history=JSON.parse(records)
  for(const fact of JSON.parse(readFileSync(file))){
    if(stocks.get(fact.symbol)?.pine_shareholders!==fact.shareholders || !fact.register_dates.every(date=>
      history.some(row=>row.symbol===fact.symbol && row.date===date && row.payload.NumberOfSharesIssued===fact.issued_shares)))return
  }
  const result={compared:0,differences:0}
  const original=prior.captures.find(c=>c.version===6)
  const refs=[...spec.captures.map(c=>({...c,program:'shareholders',source:spec.source,requests:spec.requests,columns:spec.columns})),
    {...original,program:'issuer',chart:prior.chart,requests:prior.requests,columns:prior.columns}]
  const final=report.cases?.filter(c=>c.lane==='after')
  if(final?.length!==refs.length)return
  for(const ref of refs){
    const c=final.find(r=>r.chart===ref.chart && r.program===ref.program)
    if(c?.status!=='model' || c.rows!==ref.rows || c.csv_sha256!==ref.csv_sha256 || c.site_sha256!==spec.after.sha256 ||
      c.source_sha256!==ref.source.sha256 || !read(ref.source))return
    const packed=read(ref)
    if(!packed)return
    const csv=gunzipSync(packed)
    if(sha256(csv)!==ref.csv_sha256)return
    const [header,...rows]=csv.toString('utf8').trimEnd().split(/\r?\n/).map(l=>l.split(','))
    const stamp=row=>Number(row[header.indexOf('time')])*1000
    const value=(row,title)=>{const cell=row[header.indexOf(title)];return cell===''?null:Number(cell)}
    if(rows.length!==ref.rows || stamp(rows[0])!==ref.first || stamp(rows.at(-1))!==ref.last)return
    const ui=legend.cases.find(r=>r.chart===ref.chart)
    if(ref.program==='shareholders' && (ui?.csv_sha256!==ref.csv_sha256 || ui.time!==ref.last || ui.values?.length!==ref.columns.length))return
    for(const {label,symbol} of [{label:'Chart',symbol:ref.chart},...ref.requests]){
      const info=c.inputs?.[label], stock=stocks.get(symbol.split(':')[1])
      if(!stock || info?.compared+info?.gaps!==ref.rows || !Array.isArray(info.mismatches))return
      const skip=new Set(info.mismatches.map(m=>m.time))
      if(info.mismatches.length!==skip.size)return
      // The two native exports and TWSE disagree by one share for this ETF day.
      // It is the only candle excluded from these frozen market snapshots.
      if(label==='ETF'){
        const [m]=info.mismatches
        const day=rows.find(row=>stamp(row)===1763686800000)
        if(skip.size!==1 || m.time!==1763686800000 || m.sourceTime!==m.time || !day || value(day,'ETF volume')!==327691490 ||
          !m.fields || Object.keys(m.fields).join()!=='volume' || m.fields.volume?.native!==327691490 || m.fields.volume.site!==siteDay.volume)return
      }else if(skip.size)return
      const sample=rows.filter(row=>!skip.has(stamp(row)))
      const start=label==='Chart'?'time':label+' start'
      if(info.gaps!==rows.filter(row=>value(row,start)===null).length)return
      for(const title of ref.columns.filter(title=>title.split(' ')[0]===label)){
        const holders=title.endsWith(' holders')
        if(!holders && ref.program==='issuer')continue
        const check=c.outputs?.[title], native=sample.map(row=>[stamp(row),value(row,title)])
        const replay=holders?sample.map(row=>[stamp(row),value(row,start)===null?null:stock.pine_shareholders??null]):native
        const differences=replay.filter(([,v],i)=>v!==native[i][1]).length
        const valid=native.filter(([,v])=>v!==null)
        if(check?.sameCandles?.compared!==sample.length || check.sameCandles.differences!==differences ||
          check.sameCandles.missing!==sample.length-valid.length || check.sameCandles.firstValid!==(valid[0]?.[0]??null) ||
          check.sameCandles.lastValid!==(valid.at(-1)?.[0]??null) || check.replay_sha256!==sha256(JSON.stringify(replay)))return
        if(ref.program==='shareholders' && ui.values[ref.columns.indexOf(title)]!==replay.at(-1)[1])return
        if(ref.program==='issuer' && holders){result.compared+=sample.length;result.differences+=differences}
      }
    }
  }
  return result
}

function taiwanSessionFlagEvidence(hash) {
  const file=new URL('pine-taiwan-session-flags.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!report.passed||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256)return false
  const spec=readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/pine-tv-taiwan-session-flags-20261127.json','7a9b08ac0ab91c74a31f5ff5975d3787f2837f7e0131280075452d3071817d22')
  if(!spec||report.cutoff!=='2026-11-26'||report.site_fixture?.file!==spec.site_fixture.file||
     report.site_fixture?.sha256!==spec.site_fixture.sha256||report.cases?.length!==spec.captures.length||
     report.diagnostics?.length!==spec.diagnostics.length||report.replay?.length!==spec.replay.observations.length)return false
  const verified=verifiedTaiwanReplayInput
  const site=verified(spec.site_fixture.file,spec.site_fixture.sha256)
  if(!site||!Object.values(JSON.parse(site).site).every(ref=>verified(ref.file,ref.sha256)))return false
  const old=verified('pine-site-taiwan-session-flags-20261127-before.json.gz','e9dbd194e6e67f9d49413c0f10f87119bccf043a99653248e1f1610d86b9e44c')
  if(!old)return false
  const before=JSON.parse(gunzipSync(old))
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
  for(const [i,ref] of spec.captures.entries()){
    const row=report.cases[i],baseline=before.cases[i],packed=verified(ref.file,ref.packed_sha256)
    if(!packed||sha256(gunzipSync(packed))!==ref.csv_sha256||!verified(ref.program,ref.source_sha256)||
       row?.program!==ref.program||row.version!==ref.version||row.kind!==ref.kind||row.timeframe!==ref.timeframe||
       row.status!=='model'||!row.paired||row.paired!==baseline.paired||row.first!==baseline.first||row.last!==baseline.last||
       !same(row.excluded,baseline.excluded)||!same(row.counts,baseline.counts)||
       row.totals?.compared!==row.paired*ref.columns.length||row.totals.missing!==baseline.totals.missing||
       row.totals.differences!==0||Object.keys(row.checks??{}).length!==ref.columns.length)return false
    if(!ref.columns.every(name=>{
      const check=row.checks[name],expected=baseline.checks[name]
      return check?.compared===row.paired&&check.missing===expected.missing&&check.firstValid===expected.firstValid&&check.differences===0
    }))return false
    if(ref.kind==='lower'&&(row.paired!==7||!same(row.reads,[['bars',spec.symbol,'60']])))return false
    if(ref.kind==='scoped'&&!row.counts.Selected)return false
    if(ref.kind==='history'&&ref.version>=5&&(!row.beforeWindow||!ref.columns.every(name=>row.beforeWindow[name]===0)))return false
  }
  if(report.totals?.compared!==54127||report.totals.missing!==1771||report.totals.differences!==0||
     report.replayTotals?.compared!==378||report.replayTotals.missing!==0||report.replayTotals.differences!==0)return false
  const columns=spec.captures.find(r=>r.version===6&&r.timeframe==='60'&&r.kind==='chart').columns
  for(const [i,obs] of spec.replay.observations.entries()){
    const row=report.replay[i],baseline=before.replay[i]
    if(row?.date!==obs[0]||row.clock!==obs[1]||row.volume!==obs[7]||row.time!==baseline.time||
       row.forming!==baseline.forming||row.site?.status!==baseline.site.status)return false
    if(row.site.status==='inputs'&&!same(row.site.fields,baseline.site.fields))return false
    const compared=[row.native,row.stream,...(row.site.status==='inputs'?[]:[row.site])]
    if(!compared.every(run=>run?.status==='model'&&run.totals?.compared===columns.length&&run.totals.differences===0&&
       columns.every(name=>run.checks?.[name]?.compared===1&&run.checks[name].firstValid===row.time&&
         run.checks[name].missing===0&&run.checks[name].differences===0)))return false
  }
  return spec.diagnostics.every((ref,i)=>{
    const row=report.diagnostics[i]
    const location='第 '+ref.line+' 行，第 '+ref.column+' 欄：Pine Script v'+ref.version+' Error at @L'+ref.line+':C'+(ref.column-1)+': '
    return verified(ref.program,ref.source_sha256)&&row?.program===ref.program&&row.status==='diagnostic'&&
      row.prepared===false&&row.matched&&row.message===location+ref.message
  })
}

function taiwanCrossRangeEvidence(hash) {
  const file=new URL('pine-taiwan-cross-ranges.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!report.passed||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256)return false
  const fixture=readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/pine-tv-taiwan-cross-ranges-20261127.json','6403d5b6f99c66dd9e42aa4c073a7acbb6a383fae428daf4d5bd955d27727621')
  if(!fixture||report.cases?.length!==fixture.captures.length||report.diagnostics?.length!==fixture.diagnostics.length||
     report.site_fixture?.file!==fixture.site_fixture.file||report.site_fixture.sha256!==fixture.site_fixture.sha256)return false
  const verified=verifiedTaiwanReplayInput
  const site=verified(fixture.site_fixture.file,fixture.site_fixture.sha256)
  if(!site||!Object.values(JSON.parse(site).site).every(ref=>verified(ref.file,ref.sha256)))return false
  const before=verified('pine-site-taiwan-cross-ranges-20261127-before.json.gz','845c09d6e0ea131dfa844e8f18d70cab0c68b776718bcc27bdd9b6013c63cbaa')
  if(!before)return false
  const baseline=JSON.parse(gunzipSync(before))
  for(const [i,ref] of fixture.captures.entries()){
    const row=report.cases[i],packed=verified(ref.file,ref.packed_sha256)
    if(!packed||!verified(ref.program,ref.source_sha256)||row?.program!==ref.program||row.status!=='model'||
       report.bars!==ref.rows||report.first!==ref.first||report.last!==ref.last)return false
    const csv=gunzipSync(packed)
    if(sha256(csv)!==ref.csv_sha256)return false
    const [header,...lines]=csv.toString('utf8').trimEnd().split(/\r?\n/)
    if(lines.length!==ref.rows||header!==['time','open','high','low','close',...ref.columns].join(','))return false
    let matched=lines.map(line=>line.split(','))
    if(ref.frame==='weekly'){
      const previous=baseline.cases[i],weekIndex=5+ref.columns.indexOf('Week time')
      if(row.weeks!==64||row.pairedDays!==248||row.excludedDays!==52||
         JSON.stringify(row.unpairedWeeks)!==JSON.stringify(previous.unpairedWeeks)||
         !row.reads?.some(([kind,symbol,tf])=>kind==='bars'&&symbol===fixture.peer&&['W','1W'].includes(tf)))return false
      const weeks=[...new Set(matched.map(fields=>Number(fields[weekIndex])))]
      const excluded=new Set(previous.unpairedWeeks.map(w=>w.time))
      const eligible=new Set(weeks.filter((time,j)=>j>0&&!excluded.has(time)&&!excluded.has(weeks[j-1])))
      matched=matched.filter(fields=>eligible.has(Number(fields[weekIndex])))
    }
    if(row.pairedDays!==matched.length||Object.keys(row.checks??{}).length!==ref.columns.length||
       row.totals?.compared!==matched.length*ref.columns.length||row.totals.differences!==0)return false
    let missing=0
    for(const [j,name] of ref.columns.entries()){
      const present=matched.filter(fields=>fields[j+5]!=='')
      const check=row.checks[name],empty=matched.length-present.length
      if(check?.compared!==matched.length||check.differences!==0||check.missing!==empty||
         check.firstValid!==(present.length?Number(present[0][0])*1000:null))return false
      missing+=empty
    }
    if(row.totals.missing!==missing)return false
  }
  if(report.summary?.compared!==86376||report.summary.missing!==13101||report.summary.differences!==0)return false
  return fixture.diagnostics.every((ref,i)=>{
    const row=report.diagnostics[i],prefix=ref.version===4?'第 5 行，第 6 欄：':''
    return verified(ref.program,ref.source_sha256)&&row?.program===ref.program&&row.prepared&&row.matched&&
      row.status==='diagnostic'&&row.message===prefix+ref.code+' · '+ref.native.replace(' at  #main () : 5','（第 5 行）')
  })
}

function taiwanPanelEvidence(hash) {
  const file=new URL('pine-taiwan-panel-constants.json',parityDirectory)
  if(!existsSync(file))return
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!report.namedConstantsMatched||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash)return
  const fixture=readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/pine-tv-taiwan-panel-constants-20261126.json','5d59e23a1852d6653cb60c71e083a3206cfc728bacca7eb2808ab6df683ef75b')
  if(!fixture||report.site_fixture?.sha256!==fixture.site_fixture.sha256||report.site_fixture?.file!==fixture.site_fixture.file||
     report.cases?.length!==6||report.summary?.compared!==27000||report.summary.differences!==0||report.summary.missing!==0)return
  const verified=verifiedTaiwanReplayInput
  const site=verified(fixture.site_fixture.file,fixture.site_fixture.sha256)
  if(!site||!Object.values(JSON.parse(site).site).every(ref=>verified(ref.file,ref.sha256)))return
  for(const [i,ref] of fixture.captures.entries()){
    const row=report.cases[i], packed=verified(ref.file,ref.packed_sha256)
    if(row?.version!==ref.version||row.status!=='model'||!packed||!verified(ref.program,ref.source_sha256)||
       report.bars!==ref.rows||report.first!==ref.first||report.last!==ref.last)return
    const csv=gunzipSync(packed)
    if(sha256(csv)!==ref.csv_sha256)return
    const [header,...lines]=csv.toString('utf8').trimEnd().split(/\r?\n/)
    if(lines.length!==ref.rows||header!==['time','open','high','low','close',...ref.columns].join(',')||
       JSON.stringify(row.titles)!==JSON.stringify(ref.columns)||row.totals?.compared!==ref.rows*ref.columns.length||
       row.totals.differences!==0||row.totals.missing!==0)return
    if(!ref.columns.every(name=>{
      const check=row.checks?.[name]
      return check?.compared===ref.rows&&check.differences===0&&check.missing===0&&check.firstValid===ref.first
    }))return
    if(ref.image){
      if(!verified(ref.image.file,ref.image.sha256)||row.tables?.length!==fixture.positions.length||
         !fixture.positions.every((p,j)=>{
           const table=row.tables.find(t=>t.position===p)
           return table?.text===String(j+1)&&table.size===fixture.sizes[j%fixture.sizes.length]
         }))return
    }else{
      const cells=lines.map(line=>line.split(','))
      if(row.markers?.length!==fixture.sizes.length||!fixture.sizes.every((size,j)=>{
        const marker=row.markers[j],name='Mark'+(j+1),column=ref.columns.indexOf(name)+5
        return marker?.matched===true&&marker.name===name&&marker.size===size&&
          marker.count===cells.filter(fields=>fields[column]==='1').length
      }))return
    }
  }
  const controls=report.numericControls?.length===fixture.numericControls.length&&fixture.numericControls.every((ref,i)=>{
    const row=report.numericControls?.[i]
    if(row?.version!==ref.version||!verified(ref.program,ref.source_sha256))return false
    if(ref.diagnostic){
      const {line,column,message}=ref.diagnostic
      const prefix='第 '+line+' 行，第 '+column+' 欄：'+(ref.version===4?'Pine Script v4 Error at @L'+line+':C'+(column-1)+': ':'')
      return row.program===ref.program&&row.status==='diagnostic'&&row.prepared===false&&row.matched===true&&row.message===prefix+message
    }
    const named=fixture.captures.find(c=>c.version===ref.version)
    const packed=verified(ref.file,ref.packed_sha256)
    return row.status==='model'&&row.totals?.compared===5100&&row.totals.differences===0&&row.totals.missing===0&&
      JSON.stringify(row.sizes)==='[14,8,10,14,20,36,14,8,10]'&&packed&&sha256(gunzipSync(packed))===ref.csv_sha256&&
      ref.csv_sha256===named.csv_sha256&&ref.image.sha256===named.image.sha256&&verified(ref.image.file,ref.image.sha256)
  })
  return {sizes:fixture.sizes,positions:fixture.positions,controls:report.passed===true&&controls}
}

function taiwanCandlePathEvidence(hash,rendererHash,version) {
  const stockV6=version===6
  const file=new URL(stockV6?'pine-taiwan-candle-paths-v6.json':'pine-taiwan-candle-paths.json',parityDirectory)
  if(!existsSync(file))return
  const r=JSON.parse(readFileSync(file,'utf8')),verified=verifiedTaiwanReplayInput
  if(r.passed!==true||r.geometrySamplesMatched!==true||r.strokeOpacityDifferences?.length!==0||
    ![r.runtime_sha256,r.renderer_sha256].every(h=>/^[a-f0-9]{64}$/.test(h))||
    hash&&r.runtime_sha256!==hash||rendererHash&&r.renderer_sha256!==rendererHash)return
  const pageFile=new URL(stockV6?'pine-taiwan-candle-paths-v6-legend.json':'pine-taiwan-volume-format-legend.json',parityDirectory)
  if(!existsSync(pageFile))return
  const page=JSON.parse(readFileSync(pageFile,'utf8'))
  if(page.runtime_sha256!==r.runtime_sha256||page.renderer_sha256!==r.renderer_sha256||page.cutoff!==r.cutoff)return
  const f=readPinnedReportFixture({...r,fixture:'testdata/'+r.fixture},'testdata/pine-tv-taiwan-candle-paths-20261127.json',
    '4d93f3cf911e52960ff3dc265b83f4f9960aaecfc2b3f1350cff06714f5bf48f')
  const baseline=verified('pine-site-taiwan-candle-paths-20261127-before.json.gz','eb44c17e8bf2aef879aa10626b5ab44d2f1d659b001fbeea646543a481266426')
  if(!f||!baseline||r.cutoff!==f.cutoff||
    r.inputReference?.file!==f.inputReference.file||r.inputReference?.sha256!==f.inputReference.sha256)return
  const captures=f.captures.filter(ref=>!version||ref.version===version)
  const cases=r.cases?.filter(c=>!version||c.version===version)
  if(!captures.length||cases?.length!==captures.length)return
  if(stockV6&&(page.fixture!==r.fixture||page.fixture_sha256!==r.fixture_sha256||page.cases?.length!==captures.length))return
  for(const name of ['src/pine-plot-geometry.ts','pine-vela-build.ts']){
    const source=new URL('../'+name,import.meta.url)
    if(!existsSync(source)||r.renderer?.[name]!==sha256(readFileSync(source,'utf8').replaceAll('\r\n','\n')))return
  }
  const intact=ref=>{
    const packed=verified(ref.file,ref.packed_sha256)
    return packed&&sha256(gunzipSync(packed))===ref.csv_sha256
  }
  const input=verified(f.inputReference.file,f.inputReference.sha256)
  if(!input)return
  const feed=JSON.parse(input),site=verified(feed.site.file,feed.site.sha256)
  if(!site||!intact(feed.clock.capture)||!Object.values(JSON.parse(site).site).every(ref=>verified(ref.file,ref.sha256)))return
  const prior=JSON.parse(gunzipSync(baseline)),covered=new Set()
  let pathSamples=0,markerSamples=0,inkSamples=0,strokeSamples=0
  for(const ref of captures){
    const c=cases.find(c=>c.id===ref.id),before=prior.cases.find(c=>c.id===ref.id)
    if(c?.id!==ref.id||c.version!==ref.version||c.program!==ref.program||!verified(ref.program,ref.source_sha256)||!intact(ref)||
      c.bars!==299||c.first!==ref.first||c.last!==feed.clock.capture.last||c.totals?.differences!==0||
      c.totals.compared!==299*ref.columns.length||c.totals.missing!==64*ref.columns.length||
      JSON.stringify(c.afterCutoff)!==JSON.stringify(before.afterCutoff)||!ref.images.every(im=>verified(im.file,im.sha256)))return
    if(stockV6){
      const ui=page.cases.find(row=>row.id===ref.id)
      if(ui?.version!==6||ui.source_sha256!==ref.source_sha256||ui.csv_sha256!==ref.csv_sha256||ui.time!==c.last)return
      const csv=gunzipSync(verified(ref.file,ref.packed_sha256)).toString('utf8')
      const [header,...bars]=csv.trimEnd().split(/\r?\n/).map(row=>row.split(','))
      const candle=bars.find(row=>Number(row[header.indexOf('time')])*1000===ui.time)
      if(!candle||ui.values?.length!==ref.columns.length||ref.columns.some((name,i)=>{
        const value=candle[header.indexOf(name)]
        return value===undefined||(value===''?null:Number(value))!==ui.values[i]
      }))return
    }
    const images=ref.images.filter(im=>im.view.startsWith('indicator'))
    if(c.images?.length!==images.length)return
    for(const [j,im] of images.entries()){
      const current=c.images[j]
      if(current.file!==im.file||JSON.stringify(current.axes)!==JSON.stringify(im.axes)||current.plots?.length!==ref.columns.length)return
      for(const [k,name] of ref.columns.entries()){
        const p=current.plots[k],prev=before.images[j].plots[k],check=c.checks?.[name]
        if(!check||check.compared!==299||check.missing!==64||check.firstValid!==c.first||check.lastValid!==c.last||check.maxError!==0||
          check.differences!==0||p.name!==name||p.path?.compared!==prev.path.compared||p.markers?.compared!==prev.markers.compared||
          ![p.path,p.markers,p.diamondInk].every(check=>Number.isInteger(check?.compared)&&check.compared>=0&&check.differences===0))return
        if(name.startsWith('diamonds')){
          if(!p.diamondInk.compared||!p.markers.compared)return
        }else{
          const opacity=p.strokeOpacity
          if(opacity?.matched!==true||!Number.isInteger(opacity.samples)||opacity.samples<=0||
            ![opacity.native,opacity.site].every(v=>Number.isFinite(v)&&v>=0&&v<=1)||
            Math.abs(opacity.native-(c.version<=3?0.65:1))>1/255||Math.abs(opacity.native-opacity.site)>1/255)return
          strokeSamples+=opacity.samples
        }
        pathSamples+=p.path.compared
        markerSamples+=p.markers.compared
        inkSamples+=p.diamondInk.compared
        const style=name.startsWith('diamonds')?'stepline_diamond':
          ({'line':'line','broken line':'linebr',step:'stepline','broken step':'steplinebr'})[name]
        covered.add(c.version+'/'+(c.version<=3?'':'plot.style_')+style)
      }
    }
  }
  const counts=version===6?[788,272,363,316]:[1808,452,558,864]
  if([pathSamples,markerSamples,inkSamples,strokeSamples].every((n,i)=>n===counts[i]))return covered
}

function taiwanPlotStyleEvidence(hash) {
  const file=new URL('pine-taiwan-plot-styles.json',parityDirectory)
  if(!existsSync(file))return
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(report.passed!==true||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256)return
  const fixture=readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/pine-tv-taiwan-plot-styles-20261127.json','f331ea62e14c0740085f9bb1a5b2f6a05cdd6defffa4e65fc4e78552ae3bb699')
  const verified=verifiedTaiwanReplayInput
  const before=verified('pine-site-taiwan-plot-styles-20261127-before.json.gz','60627c802e5cf2ba0c588465451a77326a24331377231f714f8105913623027b')
  if(!fixture||!before||report.cutoff!==fixture.cutoff||report.cases?.length!==6||report.diagnostics?.length!==2||
    report.inputReference?.sha256!==fixture.inputReference.sha256||report.inputReference?.file!==fixture.inputReference.file)return
  const previous=JSON.parse(gunzipSync(before))
  const intact=ref=>{
    const packed=verified(ref.file,ref.packed_sha256)
    return packed&&sha256(gunzipSync(packed))===ref.csv_sha256
  }
  const input=verified(fixture.inputReference.file,fixture.inputReference.sha256)
  if(!input)return
  const feed=JSON.parse(input),site=verified(feed.site.file,feed.site.sha256)
  if(!site||!intact(feed.clock.capture)||!Object.values(JSON.parse(site).site).every(ref=>verified(ref.file,ref.sha256))||
    report.inputBars!==feed.clock.capture.rows||report.firstInput!==feed.clock.capture.first||report.lastInput!==feed.clock.capture.last)return
  const kinds={linebr:'line',areabr:'area',stepline:'step',stepline_diamond:'step',steplinebr:'step'}
  const covered=new Set()
  for(const [i,ref] of fixture.captures.entries()){
    const c=report.cases[i],prior=previous.cases[i]
    if(!verified(ref.program,ref.source_sha256)||!intact(ref)||c.status!=='model'||c.program!==ref.program||
      c.version!==ref.version||c.bars!==299||c.first!==ref.first||c.last!==feed.clock.capture.last||
      c.styles?.length!==ref.columns.length||JSON.stringify(c.afterCutoff)!==JSON.stringify(prior.afterCutoff)||
      c.totals?.compared!==c.bars*ref.columns.length||c.totals.missing!==64*ref.columns.length||c.totals.differences!==0)return
    for(const [j,name] of ref.columns.entries()){
      const s=c.styles[j],check=c.checks?.[name]
      if(!s?.matched||s.selected!==ref.selected[j]||s.kind!==(kinds[name]??name)||s.name!==name||s.actual!==name||!check||
        check.compared!==c.bars||check.differences!==0||check.missing!==64||check.maxError!==0||
        check.firstValid!==prior.checks[name].firstValid||check.lastValid!==prior.checks[name].lastValid)return
      covered.add(ref.version+'/'+(ref.version>=4?'plot.style_':'')+name)
    }
  }
  for(const [i,ref] of fixture.diagnostics.entries()){
    const d=report.diagnostics[i]
    if(!verified(ref.program,ref.source_sha256)||d.version!==ref.version||d.program!==ref.program||d.matched!==true||
      d.prepared!==false||d.status!=='diagnostic'||!d.message?.startsWith('第 '+ref.line+' 行，第 '+ref.column+' 欄：')||
      !d.message.endsWith(ref.message))return
  }
  return covered
}

function taiwanTrixEvidence(hash) {
  const file=new URL('pine-taiwan-trix.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(report.passed!==true||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256)return false
  const fixture=readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/pine-tv-taiwan-trix-20261127.json','904b295ab1acef86166e762258b75a26c7ca528f4f21a5c4d855c859d1734f43')
  const verified=verifiedTaiwanReplayInput
  const baseline=verified('pine-site-taiwan-trix-20261127-before.json.gz','801261e477fd2b5c0bbdd234c3f9008920b1959b4fda63bc7a3b0203a5e0d062')
  if(!fixture||!baseline||report.cutoff!==fixture.cutoff||report.firstSource!==fixture.sourceStart)return false
  if(report.inputReference?.file!==fixture.inputReference.file||report.inputReference?.sha256!==fixture.inputReference.sha256)return false
  const before=JSON.parse(gunzipSync(baseline))
  const inputs=verified(fixture.inputReference.file,fixture.inputReference.sha256)
  if(!inputs||before.fixture_sha256!==report.fixture_sha256||report.firstInput!==before.firstInput)return false
  const clock=JSON.parse(inputs),site=verified(clock.site.file,clock.site.sha256)
  if(!site||!Object.values(JSON.parse(site).site).every(ref=>verified(ref.file,ref.sha256))||
    report.inputBars!==clock.warmup.count+clock.clock.capture.rows||report.last!==clock.clock.capture.last)return false
  const intact=ref=>{
    const packed=verified(ref.file,ref.packed_sha256)
    return packed&&sha256(gunzipSync(packed))===ref.csv_sha256
  }
  if(!intact(clock.warmup.capture)||!intact(clock.clock.capture))return false
  for(const [key,refs] of [['cases',fixture.captures],['components',fixture.components]]){
    if(report[key]?.length!==refs.length)return false
    for(const [i,ref] of refs.entries()){
      const c=report[key][i],prior=before[key][i]
      if(!verified(ref.program,ref.source_sha256)||!intact(ref)||c.program!==ref.program||c.version!==ref.version||
        c.bars!==ref.rows-1||c.first!==ref.first||c.afterCutoff?.length!==1||c.afterCutoff[0].bar.time!==ref.last||
        JSON.stringify(c.afterCutoff)!==JSON.stringify(prior.afterCutoff))return false
      for(const lane of ['native','site']){
        const run=c[lane]
        if(run?.status!=='model'||run.totals?.compared!==c.bars*ref.columns.length||run.totals.differences!==0||
          run.totals.missing!==prior[lane].totals.missing||Object.keys(run.checks??{}).length!==ref.columns.length||
          !ref.columns.every(name=>{
            const item=run.checks?.[name],original=prior[lane].checks[name]
            return item?.compared===c.bars&&item.differences===0&&item.maxError===0&&item.missing===original.missing&&
              item.firstValid===original.firstValid&&item.lastValid===original.lastValid
          }))return false
      }
    }
  }
  return report.diagnostics?.length===fixture.diagnostics.length&&fixture.diagnostics.every((ref,i)=>{
    const d=report.diagnostics[i]
    return verified(ref.program,ref.source_sha256)&&d.version===ref.version&&d.program===ref.program&&
      d.status==='diagnostic'&&d.prepared===false&&d.matched===true&&d.message==='第 '+ref.line+' 行，第 '+ref.column+' 欄：'+ref.message
  })
}

function taiwanTwentyWeekEvidence(hash) {
  const file = new URL('pine-taiwan-twenty-week.json',parityDirectory)
  if (!existsSync(file)) return false
  const report = JSON.parse(readFileSync(file,'utf8'))
  const {runtime_sha256,...observations} = report
  if (!report.passed || !/^[a-f0-9]{64}$/.test(runtime_sha256) || hash && hash!==runtime_sha256) return false
  const fixture = readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/pine-tv-taiwan-twenty-week-20261127.json','c8ebbd890c7d7f9ed26842fbbc9dd0dbeaf4759a6070c2c59f8d5ea02cb9f04a')
  if (!fixture) return false
  const verified = ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)
  const chart = verified(fixture.inputReference)
  if (!chart) return false
  const {clock,site} = JSON.parse(chart),data = verified(site)
  if (!data) return false
  const stock = JSON.parse(data)
  if (!Object.values(stock.site).every(verified)) return false
  const receipts = [clock.capture,stock.captures.find(c=>c.symbol===fixture.symbol && c.timeframe===fixture.requestedTimeframe),
    fixture.weeklyInputs,fixture.replayInputs,...fixture.captures.flatMap(ref=>[ref,ref.replay])]
  if (!receipts.every(ref=>{
    if (!ref || ref.program && !verifiedTaiwanReplayInput(ref.program,ref.source_sha256)) return false
    const packed = verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    return packed && sha256(gunzipSync(packed))===ref.csv_sha256
  })) return false
  if (report.cases?.length!==12 || report.cases.some(c=>[c.native,c.site].some(lane=>
    lane?.status!=='model' || lane.totals?.differences!==0 || lane.totals.compared!==7*(c.bars-c.excluded.length)))) return false
  // The first valid bar, the still-open week, and both native captures are part of the evidence.
  return sha256(JSON.stringify(observations))==='807cc665e92e7eb1b8c94c959b60ab7c776eb5df1314366ed18b84e44ed21fbe'
}

function taiwanWeeklyBenchmarkEvidence(hash) {
  const file=new URL('pine-taiwan-weekly-benchmark.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  const fixture=readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/pine-tv-taiwan-weekly-benchmark-20261127.json','35273b35e59abc06a7fb1c239a14e6ad7cd105c191cda1bcd25e6f81c7736e41')
  if(!fixture||report.passed!==true||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256||
     report.cutoff!==fixture.cutoff||report.chartBars!==300||report.warmup!==5||report.peerWeeks!==78||
     report.formingWeeks?.join()!=='1795395600000'||report.cases?.length!==6||
     sha256(JSON.stringify(report.differentWeeks??[]))!=='2db8bfbe2a5461d2a6e60740e80195ceb4a0f3f2e903bd996d66590a891a964f'||
     sha256(JSON.stringify(report.exclusions??{}))!=='024b755757698279e40ccc6f06de9ce5c4a78f4947e0f2e1b7a93fff9361b27c')return false
  const pinned=ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)
  const chartInputs=pinned(fixture.chartInputs)
  if(!chartInputs)return false
  const clock=JSON.parse(chartInputs),site=pinned(clock.site)
  if(!site||!Object.values(JSON.parse(site).site).every(pinned))return false
  for(const ref of [clock.warmup.capture,clock.clock.capture,fixture.weeklyInputs,...fixture.captures]){
    if(ref.program&&!verifiedTaiwanReplayInput(ref.program,ref.source_sha256))return false
    const csv=verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    if(!csv||sha256(gunzipSync(csv))!==ref.csv_sha256)return false
  }
  return fixture.captures.every((ref,i)=>{
    const row=report.cases[i]
    return row?.version===ref.version&&row.program===ref.program&&['native','site'].every(lane=>{
      const bars=ref.rows-report.exclusions[lane].length,run=row[lane]
      const reads=run?.reads
      return run?.status==='model'&&Array.isArray(reads)&&reads.some(([kind])=>kind==='bars')&&
        reads.every(([kind,symbol,frame])=>symbol===fixture.peer&&
          (kind==='bars'&&(frame==='W'||frame==='1W')||kind==='symbol'&&frame===undefined))&&
        run.totals?.compared===bars*ref.columns.length&&run.totals.differences===0&&run.totals.missing===0&&
        ref.columns.every(name=>{
          const check=run.checks?.[name]
          return check?.compared===bars&&check.firstValid===ref.first&&check.differences===0&&check.missing===0
        })
    })
  })
}

function taiwanPriceMathEvidence(hash) {
  const file=new URL('pine-taiwan-price-math.json',parityDirectory)
  if(!existsSync(file))return false
  const r=JSON.parse(readFileSync(file,'utf8'))
  if(r.passed!==true||!/^[a-f0-9]{64}$/.test(r.runtime_sha256)||hash&&r.runtime_sha256!==hash)return false
  const f=readPinnedReportFixture({...r,fixture:'testdata/'+r.fixture},'testdata/pine-tv-taiwan-price-math-20261127.json',
    '27ed070ec0df772be3bb1d161dceffc6a6b1b674027cf2a1e4af40923ad8a334')
  const verify=verifiedTaiwanReplayInput
  if(!f||r.bars!==300||r.siteCutoff!==f.siteCutoff||r.cases?.length!==6||r.diagnostics?.length!==3)return false
  const chart=verify(f.chartFixture.file,f.chartFixture.sha256)
  const before=verify('pine-site-taiwan-price-math-20261127-before.json.gz','0561929f571d7fec962ede76942efacbebeda9a0bb07c548b52ee47e528217f2')
  if(!chart||!before)return false
  const baseline=JSON.parse(gunzipSync(before)),ref=JSON.parse(chart)
  const site=verify(ref.site.file,ref.site.sha256),clock=verify(ref.clock.capture.file,ref.clock.capture.packed_sha256)
  if(!site||!clock||sha256(gunzipSync(clock))!==ref.clock.capture.csv_sha256||
     !Object.values(JSON.parse(site).site).every(input=>verify(input.file,input.sha256))||
     baseline.fixture_sha256!==r.fixture_sha256||JSON.stringify(baseline.cases)!==JSON.stringify(r.cases))return false
  for(const [i,spec] of f.captures.entries()){
    const row=r.cases[i],raw=verify(spec.file,spec.packed_sha256)
    if(row.version!==spec.version||row.program!==spec.program||!verify(spec.program,spec.source_sha256)||!raw||sha256(gunzipSync(raw))!==spec.csv_sha256)return false
    if(![row.site,row.native].every(run=>run.status==='model'&&run.totals?.compared===4500&&run.totals.missing===770&&run.totals.differences===0&&
      spec.columns.slice(2).every(name=>run.checks?.[name]?.compared===300&&run.checks[name].differences===0&&run.checks[name].maxError===0)))return false
  }
  return f.diagnostics.every((spec,i)=>{
    const run=r.diagnostics[i]
    return run.version===spec.version&&run.program===spec.program&&verify(spec.program,spec.source_sha256)&&run.matched===true&&
      run.status==='diagnostic'&&run.prepared===false&&run.reads?.length===0&&run.message?.endsWith(spec.message.replace(/^Error: /,''))
  })
}

function taiwanWeeklyMergeInputEvidence(hash) {
  const file=new URL('pine-taiwan-weekly-merge-inputs.json',parityDirectory)
  if(!existsSync(file))return false
  const r=JSON.parse(readFileSync(file,'utf8'))
  if(r.passed!==true||!/^[a-f0-9]{64}$/.test(r.runtime_sha256)||hash&&hash!==r.runtime_sha256)return false
  const f=readPinnedReportFixture({...r,fixture:'testdata/'+r.fixture},'testdata/pine-tv-taiwan-weekly-merge-inputs-20261127.json',
    'b773282e31b1acbab456b8e44dc51bd56d5cd49ca4497f290bf2119a9906c653')
  const defaults=readPinnedReportFixture({fixture:'testdata/'+r.defaultsFixture,fixture_sha256:r.defaultsFixture_sha256},
    'testdata/pine-tv-taiwan-weekly-merge-inputs-20261127-defaults.json','c25e5ac622fa8ad8dfb89632063944ed49f07e5ddd4fa3fb7cc75ef7dbc21d15')
  const verify=verifiedTaiwanReplayInput
  if(!f||!defaults||defaults.chartFixture?.sha256!==r.fixture_sha256||r.defaults?.length!==2||
     r.siteCutoff!==f.siteCutoff||r.closedChartBars!==300||r.cases?.length!==2||r.comparisons?.length!==2||r.diagnostics?.length!==8||
     !verify(f.siteInputs.file,f.siteInputs.sha256)||!verify('pine-site-taiwan-weekly-merge-inputs-20261127-before.json.gz','3e714408ef5b449800edc5533aeadfa3435c820f7eb3ad9149c18ab627b4560b')||
     !r.excluded||sha256(JSON.stringify(r.excluded))!=='ae1edf8c6d5b7d52da0eb8e3710f811191ef2ee9a8e8d76469bb2ae3666548ca')return false
  const cutoff=Date.parse(f.siteCutoff+'T23:59:59.999+08:00')
  const matchesSource=(row,ref)=>row?.version===ref.version&&row.program===ref.program&&!!verify(ref.program,ref.source_sha256)
  function exported(ref){
    const bytes=verify(ref.file,ref.packed_sha256)
    if(!bytes)return
    const csv=gunzipSync(bytes)
    if(sha256(csv)!==ref.csv_sha256)return
    return csv.toString('utf8').trimEnd().split(/\r?\n/).slice(1).map(l=>l.split(','))
  }
  function matchesPlots(run,ref,rows,offset,skip){
    const closed=rows.filter(c=>Number(c[0])*1000<=cutoff&&!skip.has(Number(c[0])*1000))
    const titles=ref.columns.slice(offset)
    let missing=0
    if(Object.keys(run?.checks??{}).length!==titles.length)return false
    for(const [j,title] of titles.entries()){
      const present=closed.filter(c=>c[5+offset+j]!=='')
      const check=run.checks[title]
      if(check?.compared!==closed.length||check.differences!==0||check.maxError!==0||check.missing!==closed.length-present.length||
         check.firstValid!==Number(present[0][0])*1000||check.lastValid!==Number(present.at(-1)[0])*1000)return false
      missing+=check.missing
    }
    return run.totals?.compared===titles.length*closed.length&&run.totals.differences===0&&run.totals.missing===missing
  }
  function matchesLive(live,rows){
    const raw=rows.at(-1),bar=live?.[0]?.bar
    return live?.length===1&&bar?.time===Number(raw[0])*1000&&bar.time>cutoff&&
      ['open','high','low','close'].every((field,i)=>bar[field]===Number(raw[1+i]))&&
      JSON.stringify(live[0].values)===JSON.stringify(raw.slice(5).map(v=>v===''?null:Number(v)))
  }
  for(const [i,ref] of f.captures.entries()){
    const row=r.cases[i]
    if(!matchesSource(row,ref))return false
    for(const mode of ['default','reverse']){
      const rows=exported(ref[mode])
      if(!rows||!matchesLive(row.liveRows?.[mode],rows))return false
      for(const lane of ['native','site']){
        if(row[lane]?.status!=='model'||!row[lane].reads?.some(([kind,symbol,frame])=>kind==='bars'&&symbol===f.peer&&['W','1W'].includes(frame))||
           !matchesPlots(row[lane][mode],ref[mode],rows,3,new Set(r.excluded[lane].map(([time])=>time))))return false
      }
    }
  }
  for(const [group,refs] of Object.entries({comparisons:f.comparisons,defaults:defaults.captures})){
    for(const [i,ref] of refs.entries()){
      const row=r[group][i],rows=exported(ref)
      if(!matchesSource(row,ref)||!rows||!matchesLive(row.liveRows,rows)||
         ![row.native,row.site].every(run=>matchesPlots(run,ref,rows,2,new Set())))return false
      if(group==='defaults'){
        const changed=exported(ref.changed),controls=Object.entries(ref.checkboxes)
        if(!changed||!matchesLive(row.changedLiveRows,changed))return false
        for(const run of [row.native,row.site]){
          if(run.inputs?.length!==controls.length||!matchesPlots(run.changed,ref.changed,changed,2,new Set())||
             JSON.stringify(run.changedValues)!==JSON.stringify(controls.map(([name])=>ref.changed.checkboxes[name])))return false
          if(!controls.every(([name,value],j)=>run.inputs[j].title===name.toLowerCase()&&run.inputs[j].type==='bool'&&run.inputs[j].defval===value))return false
        }
      }
    }
  }
  return f.diagnostics.every((ref,i)=>{
    const row=r.diagnostics[i]
    return matchesSource(row,ref)&&row.status==='diagnostic'&&row.prepared===false&&row.reads?.length===0&&row.matched===true&&
      row.message?.endsWith(ref.message)
  })
}

function taiwanEtfVolumeEvidence(hash) {
  const file=new URL('pine-taiwan-etf-volume.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  const f=readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/pine-tv-taiwan-etf-volume-20261127.json','3271fae0786ed6c1672bbf5d960156823a25a84ad83e95de26efc5646abe99da')
  if(!f||report.passed!==true||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash||
     report.cutoff!==f.cutoff||report.chartBars!==300||report.peerDays!==354||report.auditedWeeks!==74||
     report.formingWeeks?.join()!=='1795395600000'||report.dailyDifferences?.length!==6||report.weeklyDifferences?.length!==6||
     report.cases?.length!==6||report.benchmark?.length!==6)return false
  const pinned=ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256)
  const api=pinned(f.siteAPI),prices=pinned(f.benchmark)
  if(!api||!prices||!pinned(f.official))return false
  const receipts=JSON.parse(api),benchmark=JSON.parse(prices)
  const sourceURL=new URL('../internal/httpapi/pine_twse_block_history.json',parityDirectory)
  if(!existsSync(sourceURL))return false
  const facts=new Map((JSON.parse(readFileSync(sourceURL,'utf8'))['00981A']??[]).map(r=>[r.date,r]))
  if(receipts.length!==7||!receipts.every(row=>{
    const fact=facts.get(row.date)
    return fact&&row.volume===fact.total&&row.non_block_volume===fact.total-fact.single-fact.basket&&row.volume_basis==='twse_non_block'
  }))return false
  const chart=pinned(benchmark.chartInputs),site=chart&&pinned(JSON.parse(chart).site)
  if(!site)return false
  const siteSpec=JSON.parse(site),daily=siteSpec.captures.find(c=>c.symbol===f.peer&&c.timeframe==='1D')
  if(!Object.values(siteSpec.site).every(pinned)||!daily)return false
  const csvOK=ref=>{
    const bytes=verifiedTaiwanReplayInput(ref.file,ref.packed_sha256)
    return bytes&&sha256(gunzipSync(bytes))===ref.csv_sha256
  }
  if(!csvOK(daily))return false
  const changedDays=new Map(report.dailyDifferences.map(row=>[row.time,row]))
  const changedWeeks=new Map(report.weeklyDifferences.map(row=>[row.time,row]))
  if(changedDays.size!==6||changedWeeks.size!==6||!report.dailyDifferences.every(row=>
     receipts.some(r=>r.date===row.date&&r.non_block_volume===row.site)&&row.native!==row.site))return false
  function consistent(run,ref,count,missing,differences) {
    if(run?.status!=='model'||run.totals?.compared!==count*ref.columns.length||run.totals.missing!==missing||
       run.totals.differences!==differences||!ref.columns.every(c=>run.checks?.[c]?.compared===count))return false
    return ['missing','differences'].every(key=>ref.columns.reduce((n,c)=>n+run.checks[c][key],0)===run.totals[key])
  }
  return f.captures.every((ref,i)=>{
    const c=report.cases[i],b=report.benchmark[i],price=benchmark.captures[i]
    if(!csvOK(ref)||!verifiedTaiwanReplayInput(ref.program,ref.source_sha256))return false
    const legacy=ref.version<3,count=legacy?64:69,seen=new Set()
    return c?.version===ref.version&&c.program===ref.program&&b?.version===price.version&&b.program===price.program&&
      new Set(c.excluded).size===43&&new Set(b.excluded).size===67&&consistent(c.native,ref,300,legacy?0:474,0)&&
      consistent(c.site,ref,257,legacy?0:406,0)&&consistent(c.allInputs,ref,300,legacy?0:474,count)&&
      consistent(b.site,price,233,0,0)&&consistent(b.allInputs,price,300,0,0)&&
      c.inputDifferences?.length===count&&c.inputDifferences.every(d=>{
        const source=(d.field==='Day shares'?changedDays:changedWeeks).get(d.sourceTime)
        const key=d.time+'/'+d.field
        if(seen.has(key)||!c.excluded.includes(d.time)||!source||!d.explained||source.native!==d.native||source.site!==d.site)return false
        seen.add(key)
        return ['Day shares','Week shares','Prior week shares','Closed week shares'].includes(d.field)
      })
  })
}

function taiwanLegacyMergeOptionsEvidence(hash) {
  const file=new URL('pine-taiwan-legacy-merge-options.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!report.passed||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256)return false
  const fixture=readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/pine-tv-taiwan-legacy-merge-options-20261126.json','37906e2e07821373d45a744f2d8265a3b0432d27f48e564c97ff439aeac9bd69')
  if(!fixture||report.diagnostics?.length!==fixture.diagnostics.length)return false
  const verified=verifiedTaiwanReplayInput
  const load=ref=>verified(ref.file,ref.sha256)
  const clocks=load(fixture.clock_fixture),site=load(fixture.site_fixture)
  if(!clocks||!site||!Object.values(JSON.parse(site).site).every(load))return false
  const clock=JSON.parse(clocks).peerCaptures[0]
  if(!verified(clock.file,clock.packed_sha256)||!verified(clock.program,clock.source_sha256))return false
  if(!fixture.diagnostics.every((ref,index)=>{
    const row=report.diagnostics[index]
    return sha256(ref.sourceLines.join('\n'))===ref.source_sha256 && row?.source_sha256===ref.source_sha256 &&
      row.status==='diagnostic'&&row.prepared===false&&row.reads?.length===0&&row.matched===true&&
      row.message==='第 '+ref.line+' 行，第 '+ref.column+' 欄：Pine Script v'+ref.version+' Error at @L'+ref.line+':C'+(ref.column-1)+': '+ref.message
  }))return false
  const ref=fixture.capture,v3=report.v3
  const packed=verified(ref.file,ref.packed_sha256)
  if(!packed||sha256(ref.sourceLines.join('\n'))!==ref.source_sha256||v3?.status!=='model'||v3.closedWeeks!==21||
     v3.firstDay!==1783299600000||v3.lastDay!==1795136400000||v3.unpairedWeeks?.join()!=='1795395600000'||
     v3.reads?.map(item=>item.join('/')).join(',')!=='bars/TWSE_DLY:00981A/1W,symbol/TWSE_DLY:00981A')return false
  const csv=gunzipSync(packed)
  if(sha256(csv)!==ref.csv_sha256)return false
  const [header,...lines]=csv.toString('utf8').trimEnd().split(/\r?\n/)
  if(header!==['time','open','high','low','close',...ref.columns].join(',')||lines.length!==ref.rows)return false
  const bars=lines.map(line=>line.split(',')).filter(c=>+c[0]*1000>=v3.firstDay&&+c[0]*1000<=v3.lastDay)
  return bars.length===94&&v3.eligibleDays===bars.length&&v3.totals?.compared===1222&&v3.totals.missing===444&&v3.totals.differences===0&&
    ref.columns.every((name,j)=>{
      const check=v3.checks?.[name],valid=bars.filter(row=>row[j+5]!=='')
      return check?.compared===bars.length&&check.differences===0&&check.missing===bars.length-valid.length&&
        check.firstValid===(valid.length?+valid[0][0]*1000:null)
    })
}

function taiwanPivotLevelEvidence(hash) {
  const file=new URL('pine-taiwan-pivot-levels.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!report.passed||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256)return false
  const fixture=readPinnedReportFixture({...report,fixture:'testdata/'+report.fixture},
    'testdata/pine-tv-taiwan-pivot-levels-20261126.json','d9b910c2b2ac1c6bbbd09a6a2fbf5d058d9566c1ba1c044bd63f593da9b595a5')
  if(!fixture||report.site_fixture?.file!==fixture.site_fixture.file||report.site_fixture?.sha256!==fixture.site_fixture.sha256)return false
  const verified=verifiedTaiwanReplayInput
  const site=verified(fixture.site_fixture.file,fixture.site_fixture.sha256)
  if(!site||!Object.values(JSON.parse(site).site).every(ref=>verified(ref.file,ref.sha256)))return false
  for(const [specs,results,peer] of [[fixture.captures,report.cases,false],[fixture.peerCaptures,report.peerCases,true]]){
    if(results?.length!==specs.length)return false
    for(const [i,spec] of specs.entries()){
      const row=results[i], packed=verified(spec.file,spec.packed_sha256)
      if(row?.program!==spec.program||row.status!=='model'||!verified(spec.program,spec.source_sha256)||!packed)return false
      const csv=gunzipSync(packed)
      if(sha256(csv)!==spec.csv_sha256)return false
      const [header,...lines]=csv.toString('utf8').trimEnd().split(/\r?\n/)
      if(lines.length!==spec.rows||header!==['time','open','high','low','close',...spec.columns].join(','))return false
      let bars=lines.slice(-(peer?fixture.peer.chartBars:fixture.calc_bars_count)).map(line=>line.split(','))
      if(peer){
        if(row.closedWeeks!==21||row.firstWeek!==1782694800000||row.lastWeek!==1794790800000||
          row.unpairedWeeks?.join()!=='1795395600000'||row.eligibleDays!==70||row.beforeWarmup!==86||row.afterPairedWeeks!==4||
          row.firstDay!==1786323600000||row.lastDay!==1795136400000||
          row.reads?.map(entry=>entry.join('/')).join(',')!=='bars/TWSE_DLY:00981A/1W,symbol/TWSE_DLY:00981A,bars/TWSE_DLY:00981A/1W')return false
        bars=bars.filter(c=>+c[0]*1000>=row.firstDay&&+c[0]*1000<=row.lastDay)
        if(bars.length!==row.eligibleDays)return false
      }else{
        if(row.pairedBars!==bars.length)return false
        const column=spec.columns.indexOf('Anchor')
        if(column>=0&&row.anchors?.join()!==bars.filter(c=>c[column+5]==='1').map(c=>+c[0]*1000).join())return false
      }
      let missing=0
      for(const [j,name] of spec.columns.entries()){
        const valid=bars.filter(c=>c[j+5]!=='')
        const absent=bars.length-valid.length, first=valid.length?+valid[0][0]*1000:null
        const check=row.checks?.[name]
        if(check?.compared!==bars.length||check.differences!==0||check.missing!==absent||check.firstValid!==first)return false
        missing+=absent
      }
      if(row.totals?.compared!==bars.length*spec.columns.length||row.totals.differences!==0||row.totals.missing!==missing)return false
    }
  }
  return report.diagnostics?.length===fixture.diagnostics.length&&fixture.diagnostics.every((spec,i)=>{
    const row=report.diagnostics[i]
    if(row?.program!==spec.program||!verified(spec.program,spec.source_sha256)||!row.matched||row.phase!==spec.phase||row.status!=='diagnostic')return false
    return spec.phase==='runtime'?row.message===spec.code+' · Error on bar '+spec.bar+': '+spec.message+'（第 '+spec.line+' 行）':
      row.message.startsWith('第 '+spec.line+' 行，第 '+spec.column+' 欄：')&&row.message.endsWith(spec.message)
  })
}

function taiwanQuartileEvidence(hash){
  const reportURL=new URL('pine-taiwan-quartiles.json',parityDirectory)
  if(!existsSync(reportURL))return false
  const report=JSON.parse(readFileSync(reportURL,'utf8'))
  const pinned='7a967fcda474eb590d1e36d09d303490d52685cf6a8bafe59ba28a4985ab00b0'
  const bytes=name=>{
    const location=new URL('../testdata/'+name,parityDirectory)
    return existsSync(location)?readFileSync(location):null
  }
  const manifest=bytes('pine-tv-taiwan-quartiles-20261126.json')
  if(!report.passed||!manifest||report.fixture!=='pine-tv-taiwan-quartiles-20261126.json'||
    report.fixture_sha256!==pinned||sha256(manifest)!==pinned||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||
    hash&&hash!==report.runtime_sha256)return false
  const fixture=JSON.parse(manifest)
  const siteManifest=bytes(fixture.site_fixture.file)
  if(!siteManifest||sha256(siteManifest)!==fixture.site_fixture.sha256||
    report.site_fixture?.sha256!==fixture.site_fixture.sha256)return false
  for(const ref of Object.values(JSON.parse(siteManifest).site)){
    const data=bytes(ref.file)
    if(!data||sha256(data)!==ref.sha256)return false
  }
  const specs=[...fixture.captures,...fixture.missingWindows,...fixture.diagnostics,...fixture.namedWindows,...fixture.namedDiagnostics,
    ...fixture.precisionWindows]
  for(const spec of specs){
    const source=bytes(spec.program)
    if(!source||sha256(source)!==spec.source_sha256)return false
    if(spec.file){
      const file=bytes(spec.file)
      if(!file||sha256(file)!==spec.packed_sha256||sha256(gunzipSync(file))!==spec.csv_sha256)return false
    }
  }
  if(report.cases?.length!==6||report.missingWindows?.length!==8||report.diagnostics?.length!==26||
    report.namedWindows?.length!==2||report.namedDiagnostics?.length!==6||report.precisionWindows?.length!==6)return false
  for(const [i,row] of report.cases.entries()){
    if(row.version!==i+1||row.status!=='model'||row.chartBars!==300||row.activeBars!==19||row.precedingBars!==4||
      row.totals?.compared!==506||row.totals.missing!==159||row.totals.differences!==0)return false
    if(!fixture.columns.every(name=>row.checks[name]?.compared===23&&row.checks[name].differences===0))return false
  }
  if(!fixture.missingWindows.every((spec,i)=>{
    const row=report.missingWindows[i], check=row?.checks?.Result
    return row?.program===spec.program&&row.status==='model'&&check?.compared===19&&check.differences===0&&
      check.missing===(spec.kind==='dated'?1:0)
  }))return false
  if(!fixture.namedWindows.every((spec,i)=>{
    const row=report.namedWindows[i]
    return row?.program===spec.program&&row.status==='model'&&row.origin===7554&&row.volumeDifferences?.length===0&&
      spec.columns.every(name=>row.checks?.[name]?.compared===19&&row.checks[name].differences===0&&row.checks[name].nonidentical===0)
  }))return false
  if(!fixture.precisionWindows.every((spec,i)=>{
    const row=report.precisionWindows[i]
    return row?.version===spec.version&&row.status==='model'&&row.totals?.compared===3415&&row.totals.differences===0&&
      spec.columns.every(name=>{
        const length=Number(name.slice(4)), result=row.checks?.[name]
        return result?.compared===spec.rows-length&&result.missing===0&&result.differences===0&&
          row.excluded?.[name]?.warmup===length&&row.excluded[name].differentInput===0
      })
  }))return false
  if(!fixture.namedDiagnostics.every((spec,i)=>{
    const row=report.namedDiagnostics[i]
    return row?.program===spec.program&&row.status==='diagnostic'&&row.prepared&&row.matched&&
      row.time===spec.time&&row.nativeBar===spec.nativeBar&&row.siteBar+7554===row.nativeBar&&
      row.message===spec.code+' · Error on bar '+row.siteBar+': '+spec.message+'（第 4 行） at '+spec.frames.join(' at ')
  }))return false
  return fixture.diagnostics.every((spec,i)=>{
    const row=report.diagnostics[i], line=spec.location?.split(':').at(-1)
    const expected=spec.code+' · '+spec.message+(line?'（第 '+line+' 行）':'')
    return row?.program===spec.program&&row.matched&&row.prepared&&row.status==='diagnostic'&&
      row.message.replace(/^第 \d+ 行，第 \d+ 欄：/,'')===expected
  })
}

function taiwanSeriesWindowEvidence(hash){
  const file=new URL('pine-taiwan-series-windows.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  const manifest='pine-tv-taiwan-series-windows-20261125.json'
  const warmup='pine-tv-taiwan-atr-windows-20261125.json'
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash||
    report.fixture!==manifest||report.cutoff!=='2026-11-24')return false
  const fixture=equityCaptureEvidence({inputs:report.hashes},{
    native:['testdata/'+manifest,'e5438d442187d1e2786c3947c72afa00916cfba13787f46385c3ce0ad79dd288'],
    warmup:['testdata/'+warmup,'6fcf594023bcd60415b6b1f8fa90442faef15b6e9542975d8902bce62d8fa05c'],
    site:['testdata/pine-site-taiwan-price-grid-20261124.json.gz','a83923ab5d85d96b18d7011d92d60b37c4a20f52074f2e843a970885cc413d4d'],
    calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
  },'native',{exactSource:true})
  if(fixture?.captures.length!==19||report.cases?.length!==19)return false
  const {atrCaptures}=JSON.parse(readFileSync(new URL('../testdata/'+warmup,parityDirectory),'utf8'))
  for(const spec of atrCaptures.filter(row=>row.id.startsWith('windows-'))){
    const capture=new URL('../testdata/'+spec.file,parityDirectory)
    if(!existsSync(capture)||sha256(readFileSync(capture))!==spec.sha256)return false
  }
  const batch={native:{compared:0,missing:0},site:{compared:0,missing:0}}
  for(const [i,spec] of fixture.captures.entries()){
    const {version,kind,columns}=fixture.programs[spec.program], row=report.cases[i]
    if(row.id!==spec.id||row.timeframe!==spec.timeframe||row.rows!==spec.rows||row.version!==version||row.kind!==kind)return false
    if(kind==='cross'&&row.reads?.map(entry=>entry.join('/')).join(',')!==
      'bars/TWSE_DLY:00981A/1W,symbol/TWSE_DLY:00981A,bars/TWSE_DLY:00981A/1W')return false
    for(const side of ['native','site']){
      const result=row[side]
      if(side==='site'&&spec.timeframe==='60'){
        if(result?.status!=='not-captured'||result.excluded?.['no-site-hourly-capture']!==spec.rows*columns.length)return false
        continue
      }
      if(result?.status!=='model'||!result.totals?.compared||result.totals.differences!==0)return false
      let compared=0,missing=0
      for(const name of columns){
        const check=result.checks?.[name],count=check?.compared??0,absent=check?.missing??0
        const excluded=Object.values(result.excluded?.[name]??{}).reduce((sum,value)=>sum+value,0)
        if(!Number.isSafeInteger(count)||!Number.isSafeInteger(absent)||absent<0||absent>count||
          count+excluded!==spec.rows||count>0&&check.differences!==0||side==='native'&&count!==spec.rows)return false
        compared+=count
        missing+=absent
      }
      if(compared!==result.totals.compared||missing!==result.totals.missing)return false
      batch[side].compared+=compared
      batch[side].missing+=missing
    }
  }
  const {native,site}=report.summary??{}
  return native?.compared===133428&&native.compared===batch.native.compared&&native.differences===0&&
    native.missing===28662&&native.missing===batch.native.missing&&site?.compared===111224&&
    site.compared===batch.site.compared&&site.differences===0&&site.missing===24267&&site.missing===batch.site.missing
}

function chartWarmupEvidence(proof){
  const index=new URL('../testdata/'+proof.file,parityDirectory)
  if(!existsSync(index))return false
  const bytes=readFileSync(index)
  if(sha256(bytes)!==proof.sha256)return false
  const catalog=JSON.parse(bytes), spec=(catalog.atrCaptures??catalog.captures).find(row=>row.id===proof.id)
  if(!spec)return false
  const capture=new URL('../testdata/'+spec.file,parityDirectory)
  return existsSync(capture)&&sha256(gunzipSync(readFileSync(capture)))===spec.csv_sha256
}

function taiwanHourEvidence(hash){
  const file=new URL('pine-taiwan-hour-data.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  const manifest='pine-tv-taiwan-hour-data-20261125.json'
  if(!report.passed||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash||
    report.fixture!==manifest||report.siteCutoff!=='2026-11-25')return false
  const fixture=equityCaptureEvidence({inputs:report.hashes},{
    native:['testdata/'+manifest,'a55b00d829a7191ae9012aedf04653f50a96ce941f7c12d0a2e15d7b69219036'],
    site:['testdata/pine-site-taiwan-hour-data-20261125.json.gz','3a616697e25c74b856629c706388cd0bf5c0a1b409a390c23d616509eb438224'],
  },'native',{exactSource:true})
  if(fixture?.captures.length!==21||report.charts?.length!==19||report.minutes?.length!==2||report.source?.length!==2)return false
  if(!Object.values(fixture.warmup).every(chartWarmupEvidence))return false
  const byId=new Map([...report.charts,...report.minutes].map(row=>[row.id,row]))
  if(byId.size!==fixture.captures.length)return false
  const totals={native:[0,0],site:[0,0],sourceCheck:[0,0]}
  for(const spec of fixture.captures){
    const row=byId.get(spec.id),columns=fixture.sources[spec.program].columns
    const logs=spec.kind==='logs',request=spec.kind==='chart'&&spec.version>=5
    if(!row||!logs&&(row.version!==spec.version||row.symbol!==spec.symbol||row.rows!==spec.rows||row.kind!==spec.kind||
      row.prefix!==(spec.kind==='correlation'?6:2)))return false
    if(request){
      if(row.sourceCheck?.totals?.compared!==600||row.sourceCheck.totals.differences!==0||row.sourceCheck.totals.missing!==0)return false
      if(!['native','site'].every(side=>row[side]?.reads?.length===1&&row[side].reads[0].join('/')==='bars/'+spec.symbol+'/1'))return false
      totals.sourceCheck[0]+=600
    }
    for(const side of ['native','site']){
      const actual=row[side]
      if(actual?.status!=='model'||!actual.totals?.compared||actual.totals.differences!==0)return false
      const titles=logs&&side==='native'?[...columns,'count','metadata']:columns
      let compared=0,missing=0
      for(const name of titles){
        const check=actual.checks?.[name], count=check?.compared??0, blank=check?.missing??0
        const held=logs?actual.withheld?.[name]??0:Object.values(actual.excluded?.[name]??{}).reduce((a,b)=>a+b,0)
        const expected=['count','metadata'].includes(name)?1:spec.rows
        if(!Number.isSafeInteger(count)||!Number.isSafeInteger(blank)||count<0||blank<0||blank>count||
          count+held!==expected||count>0&&check.differences!==0)return false
        compared+=count
        missing+=blank
      }
      if(compared!==actual.totals.compared||missing!==actual.totals.missing)return false
      totals[side][0]+=compared
      totals[side][1]+=missing
    }
  }
  const etf=report.source.find(row=>row.symbol==='TWSE_DLY:00981A'), stock=report.source.find(row=>row.symbol==='TWSE_DLY:2330')
  if(stock?.hour?.sameQuotes!==53||stock.minute?.sameQuotes!==3558||stock.minute.sourceOnly?.length!==17||
    etf?.hour?.native!==75||etf.hour.site!==74||etf.hour.sameQuotes!==0||etf.hour.columns?.volume?.differences!==74)return false
  return Object.entries({native:[168560,16468],site:[65098,858],sourceCheck:[2400,0]}).every(([side,[count,missing]])=>
    totals[side][0]===count&&totals[side][1]===missing&&report.summary?.[side]?.compared===count&&
    report.summary[side].missing===missing&&report.summary[side].differences===0)
}

function taiwanMissingSeriesEvidence(hash){
  const file=new URL('pine-taiwan-missing-series.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8')), manifest='pine-tv-taiwan-missing-series-20261125.json'
  if(!report.passed||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash||
    report.fixture!==manifest||report.siteCutoffs?.daily!=='2026-11-24'||report.siteCutoffs.hourly!=='2026-11-25')return false
  const fixture=equityCaptureEvidence({inputs:report.hashes},{
    native:['testdata/'+manifest,'45a526f9edd2f592ad081e47d800ed33f18bd494cfe37ae0f024059e4a3f99a3'],
    daily:['testdata/pine-site-taiwan-price-grid-20261124.json.gz','a83923ab5d85d96b18d7011d92d60b37c4a20f52074f2e843a970885cc413d4d'],
    hourly:['testdata/pine-site-taiwan-hour-data-20261125.json.gz','3a616697e25c74b856629c706388cd0bf5c0a1b409a390c23d616509eb438224'],
    calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
  })
  if(fixture?.captures.length!==13||report.cases?.length!==13||
    report.hashes.receipt!==fixture.hourly.receipt_sha256||
    ![fixture.dailyWarmup,fixture.hourlyWarmup].every(chartWarmupEvidence))return false
  const cases=new Map(report.cases.map(row=>[row.id,row])), totals={native:[0,0],site:[0,0]}
  for(const spec of fixture.captures){
    const row=cases.get(spec.id), source=new URL('../testdata/'+spec.source,parityDirectory)
    if(!row||row.kind!==spec.kind||row.symbol!==spec.symbol||row.version!==spec.version||row.rows!==spec.rows||
      !existsSync(source)||sha256(readFileSync(source))!==spec.source_sha256)return false
    for(const side of ['native','site']){
      const result=row[side]
      if(result?.status!=='model'||!result.totals?.compared||result.totals.differences!==0)return false
      if(spec.kind==='cross'&&!result.reads?.some(read=>read.join('/')==='bars/TWSE_DLY:00981A/1D'))return false
      let checked=0, missing=0
      for(const name of spec.columns){
        const proof=result.checks?.[name], count=proof?.compared??0, blank=proof?.missing??0
        const held=Object.values(result.excluded?.[name]??{}).reduce((sum,n)=>sum+n,0)
        if(!Number.isSafeInteger(count)||!Number.isSafeInteger(blank)||count<0||blank<0||blank>count||
          count+held!==spec.rows||side==='native'&&held!==0||count&&proof.differences!==0)return false
        checked+=count
        missing+=blank
      }
      if(checked!==result.totals.compared||missing!==result.totals.missing)return false
      totals[side][0]+=checked
      totals[side][1]+=missing
    }
  }
  return Object.entries({native:[169500,57162],site:[15528,4057]}).every(([side,[count,missing]])=>
    totals[side][0]===count&&totals[side][1]===missing&&report.summary?.[side]?.compared===count&&
    report.summary[side].missing===missing&&report.summary[side].differences===0)
}

function taiwanRiskEvidence(hash){
  const file=new URL('pine-taiwan-risk.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8')), manifest='pine-tv-taiwan-risk-20261125.json'
  if(!report.passed||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash||report.fixture!==manifest)return false
  const fixture=equityCaptureEvidence(report,{
    native:['testdata/'+manifest,'de4a95aec094ba3e1a2ba299e2f1bb854e95b575e58ad52ac626ee5637b2ed60'],
    daily:['testdata/pine-site-taiwan-price-grid-20261124.json.gz','a83923ab5d85d96b18d7011d92d60b37c4a20f52074f2e843a970885cc413d4d'],
    hourly:['testdata/pine-site-taiwan-hour-data-20261125.json.gz','3a616697e25c74b856629c706388cd0bf5c0a1b409a390c23d616509eb438224'],
    calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
    periodDaily:['testdata/pine-site-taiwan-period-volume-20261125.json','a2a8aa9b0d4c270da21719b0c51b621b6cee90f40000454c50137490533c7fd3'],
  },'native',{exactSource:true})
  if(fixture?.captures.length!==22||report.cases?.length!==22||
    report.inputs.receipt!==fixture.receipt_sha256||
    report.inputs.period_daily_api!=='814d88ca5ac0db8eafd5d82d90fe79090b2941be3770f8c145ee11ba30ab427e'||
    JSON.stringify(report.missing)!==JSON.stringify(fixture.pending)||report.diagnostics?.length!==fixture.diagnostics.length)return false
  for(const spec of fixture.diagnostics){
    const result=report.diagnostics.find(item=>item.id===spec.id)
    if(!result?.matched||result.status!=='diagnostic'||result.expected!==spec.message||
      result.nativeLine!==spec.line||result.nativeColumn!==spec.column)return false
  }
  const cases=new Map(report.cases.map(row=>[row.id,row]))
  let compared=0, missing=0, trades=0
  for(const spec of fixture.captures){
    const row=cases.get(spec.id)
    if(row?.status!=='model'||row.kind!==spec.kind||row.version!==spec.version||row.timeframe!==spec.timeframe||
      row.chartBars!==spec.bars||row.totals?.differences!==0||JSON.stringify(row.properties)!==JSON.stringify(spec.properties?.values))return false
    const fields=spec.format==='chart-csv'?spec.columns:[
      ...['present','closeTime','open','high','low','close','volume','mintick','position','average','openTrades','closedTrades','netProfit','equity','confirmed']
        .map(key=>'TWRK.'+key),'plot.Position','plot.Net profit']
    if(fields.some(key=>row.checks?.[key]?.compared!==spec.bars))return false
    if(spec.format!=='chart-csv'){
      if(row.nativeRows!==spec.rows||row.siteRows!==spec.rows||row.source_sha256!==fixture.sources[spec.id].sha256||
        row.csv_sha256!==spec.csv_sha256||row.nativeTrades!==row.siteTrades||row.checks['ledger.count']?.compared!==1||
        row.checks['log.order']?.compared!==1)return false
      if(['id','exitId','entryTime','exitTime','entryPrice','exitPrice','size','profit'].some(key=>
        (row.checks['ledger.'+key]?.compared??0)!==row.nativeTrades))return false
      trades+=row.nativeTrades
    }
    const checks=Object.values(row.checks)
    if(checks.some(check=>check.differences!==0||!Number.isSafeInteger(check.compared)||check.compared<1||
      !Number.isSafeInteger(check.missing)||check.missing<0||check.missing>check.compared))return false
    if(checks.reduce((sum,check)=>sum+check.compared,0)!==row.totals.compared||
      checks.reduce((sum,check)=>sum+check.missing,0)!==row.totals.missing)return false
    compared+=row.totals.compared
    missing+=row.totals.missing
  }
  return compared===10475&&missing===168&&trades===154&&report.summary?.compared===compared&&
    report.summary.missing===missing&&report.summary.nativeTrades===trades&&report.summary.differences===0&&
    report.summary.passed===fixture.captures.length&&report.summary.diagnosed===fixture.diagnostics.length
}

function taiwanLegacyRiskEvidence(hash) {
  const file=new URL('pine-taiwan-legacy-risk.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8')), manifest='pine-tv-taiwan-legacy-risk-20261125.json'
  if(!report.passed||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256||report.fixture!==manifest)return false
  const fixture=equityCaptureEvidence(report,{
    native:['testdata/'+manifest,'a6e7d1408b1beda4ce8503517270c2da53fa90427a8cd23c35ae3ba5555feaec'],
    site:['testdata/pine-site-taiwan-lower-timeframes-20261124.json.gz','bbe6e98fd6486c1d993c61454be31eceb081baa5509de5ccf6df45cb1ab35cd5'],
    daily:['testdata/pine-site-taiwan-self-actions-20261124.json.gz','57dc1f0f0d99172a434c470eeaae566258e07e94173ee77becf26055779f7b81'],
    minutes:['testdata/pine-tv-taiwan-lower-timeframes-20261124.json','8f29a7ad78c7de11098075dbe0dc41fca7ad9423b0cfce1dfd7ed814b4d7ea39'],
    calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
    periodDaily:['testdata/pine-site-taiwan-period-volume-20261125.json','a2a8aa9b0d4c270da21719b0c51b621b6cee90f40000454c50137490533c7fd3'],
  },'native',{exactSource:true})
  if(!fixture||report.inputs.input_chart!==fixture.captures[0].csv_sha256||
    report.inputs.period_daily_api!=='814d88ca5ac0db8eafd5d82d90fe79090b2941be3770f8c145ee11ba30ab427e'||
    report.inputs.minute_api!=='5bbe8f89a1a0ad0092f7b4fe5d99fff4255d7277f4dfccf71c270134a6c8e847')return false
  const groups=[{runs:fixture.runs,trades:fixture.trades.entries},...fixture.groups]
  const cases=new Map(report.cases?.map(row=>[row.id,row]))
  if(cases.size!==20||report.cases?.length!==20)return false
  let compared=0, missing=0, trades=0, open=0
  for(const group of groups){
    const openCount=group.trades.filter(trade=>trade[3].startsWith('Open\n')).length
    const closed=group.trades.length-openCount
    const expected={
      ...Object.fromEntries(fixture.captures[0].columns.map(name=>[name,16])),
      'ledger.count':1,
      ...Object.fromEntries(['side','open','entryDate','entryId','entryPrice','qty','commission'].map(name=>['ledger.'+name,group.trades.length])),
      ...Object.fromEntries(['exitDate','exitId','exitPrice','pnl','duration'].map(name=>['ledger.'+name,closed])),
    }
    for(const spec of group.runs){
      const row=cases.get(spec.id), checks=Object.entries(row?.checks??{})
      if(row?.status!=='model'||row.version!==spec.version||row.rule!==group.rule||
        row.source_sha256!==fixture.sources[spec.id].sha256||row.inputBars!==16||
        row.nativeTrades!==group.trades.length||row.siteTrades!==row.nativeTrades||
        row.nativeOpen!==openCount||row.siteOpen!==openCount||checks.length!==Object.keys(expected).length||
        checks.some(([name,check])=>check.compared!==expected[name]||check.differences!==0||
          !Number.isInteger(check.missing)||check.missing<0||check.missing>check.compared))return false
      if(row.totals?.differences!==0||row.totals.compared!==checks.reduce((sum,[,check])=>sum+check.compared,0)||
        row.totals.missing!==checks.reduce((sum,[,check])=>sum+check.missing,0))return false
      compared+=row.totals.compared
      missing+=row.totals.missing
      trades+=row.nativeTrades
      open+=openCount
    }
  }
  const summary=report.summary
  const expectedPending=report.cases.filter(row=>row.nativeOpen).map(row=>row.id)
  if(report.pending?.length!==expectedPending.length||report.pending.some((row,i)=>row.id!==expectedPending[i]||
    row.trades!==cases.get(row.id).nativeOpen||row.nativeThrough!=='2026-11-25'||row.siteThrough!==fixture.window.at(-1)||
    !row.reason||JSON.stringify(row.fields)!=='["open P&L","open duration"]'))return false
  return compared===3180&&missing===192&&trades===80&&open===8&&summary?.compared===compared&&summary.missing===missing&&
    summary.differences===0&&summary.trades===trades&&summary.open===open&&summary.passed===cases.size
}

function taiwanArrayEvidence(hash) {
  const file=new URL('pine-taiwan-arrays.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8')), manifest='pine-tv-taiwan-arrays-20261125.json'
  if(!report.passed||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256||
    report.fixture!==manifest)return false
  const fixture=equityCaptureEvidence(report,{
    native:['testdata/'+manifest,'9b4e4e26b6714b611fcd03cb5d02b5c1a8dd8690dc09263136f96b4831402e79'],
    site:['testdata/pine-site-taiwan-lower-timeframes-20261124.json.gz','bbe6e98fd6486c1d993c61454be31eceb081baa5509de5ccf6df45cb1ab35cd5'],
    daily:['testdata/pine-site-taiwan-self-actions-20261124.json.gz','57dc1f0f0d99172a434c470eeaae566258e07e94173ee77becf26055779f7b81'],
    minutes:['testdata/pine-tv-taiwan-lower-timeframes-20261124.json','8f29a7ad78c7de11098075dbe0dc41fca7ad9423b0cfce1dfd7ed814b4d7ea39'],
    calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
    periodDaily:['testdata/pine-site-taiwan-period-volume-20261125.json','a2a8aa9b0d4c270da21719b0c51b621b6cee90f40000454c50137490533c7fd3'],
    hour_native:['testdata/pine-tv-taiwan-hour-data-20261125.json','a55b00d829a7191ae9012aedf04653f50a96ce941f7c12d0a2e15d7b69219036'],
    hour_site:['testdata/pine-site-taiwan-hour-data-20261125.json.gz','3a616697e25c74b856629c706388cd0bf5c0a1b409a390c23d616509eb438224'],
  },'native',{exactSource:true})
  if(!fixture || report.inputs.period_daily_api!=='814d88ca5ac0db8eafd5d82d90fe79090b2941be3770f8c145ee11ba30ab427e' ||
    report.inputs.minute_api!=='5bbe8f89a1a0ad0092f7b4fe5d99fff4255d7277f4dfccf71c270134a6c8e847' ||
    report.inputs.hour_api!=='af27725d0d900b898ebcbe39b11f9d0ebe36f6e0333a6de957c35c813532264b' ||
    report.cases?.length!==8 || report.rejections?.length!==4 || JSON.stringify(report.pending)!==JSON.stringify(fixture.pending))return false
  let compared=0, missing=0
  for(const [i,spec] of fixture.captures.entries()){
    const row=report.cases[i], frame=spec.timeframe??fixture.timeframe
    if(row.id!==spec.id||row.version!==spec.version||row.source_sha256!==fixture.sources[spec.id].sha256||
      row.status!=='model'||row.timeframe!==frame||row.comparedBars!==spec.rows||row.nativeBars!==spec.rows)return false
    const excluded=Object.values(row.excluded??{})
    if(frame==='60'){
      if(JSON.stringify(excluded.map(entry=>Object.keys(entry.fields??{}).length))!=='[5,15,15]' ||
        Object.keys(row.childInputs??{}).length!==5)return false
    }else if(excluded.length)return false
    const checks=Object.values(row.checks??{})
    const count=checks.reduce((sum,check)=>sum+check.compared,0)
    const absent=checks.reduce((sum,check)=>sum+check.missing,0)
    const expected=spec.format==='data-window'?spec.fields.length*spec.rows:
      (spec.fields.length+9)*spec.rows-(frame==='60'?35:0)
    if(count!==expected||row.totals?.compared!==count||row.totals.missing!==absent||row.totals.differences!==0||
      checks.some(check=>check.differences!==0||!Number.isInteger(check.missing)||check.missing<0||check.missing>check.compared))return false
    compared+=count
    missing+=absent
  }
  for(const [i,spec] of fixture.diagnostics.entries()){
    const row=report.rejections[i]
    if(row.id!==spec.id||row.version!==spec.version||row.stage!==spec.stage||row.diagnostic!==spec.diagnostic||
      row.location!==spec.location||row.status!=='diagnostic'||row.prepared!==false||row.rendered!==false||row.sameRejection!==true)return false
  }
  const summary=report.summary
  return compared===3448&&missing===615&&summary?.compared===compared&&summary.missing===missing&&summary.differences===0&&
    summary.nativeCaptures===8&&summary.passes===8&&summary.rejections===4
}

function taiwanCollectionEvidence(hash) {
  const file=new URL('pine-taiwan-collections.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8')), manifest='pine-tv-taiwan-collections-20261125.json'
  if(!report.passed||!(/^[a-f0-9]{64}$/.test(report.runtime_sha256))||hash&&hash!==report.runtime_sha256||
    report.fixture!==manifest)return false
  const fixture=equityCaptureEvidence(report,{
    native:['testdata/'+manifest,'eb60a51c53b6b450d6e2c0cab209d1d0d7c907a57d8c331233b4bdecb1893e6e'],
    site:['testdata/pine-site-taiwan-lower-timeframes-20261124.json.gz','bbe6e98fd6486c1d993c61454be31eceb081baa5509de5ccf6df45cb1ab35cd5'],
    daily:['testdata/pine-site-taiwan-self-actions-20261124.json.gz','57dc1f0f0d99172a434c470eeaae566258e07e94173ee77becf26055779f7b81'],
    minutes:['testdata/pine-tv-taiwan-lower-timeframes-20261124.json','8f29a7ad78c7de11098075dbe0dc41fca7ad9423b0cfce1dfd7ed814b4d7ea39'],
    calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
    periodDaily:['testdata/pine-site-taiwan-period-volume-20261125.json','a2a8aa9b0d4c270da21719b0c51b621b6cee90f40000454c50137490533c7fd3'],
  },'native',{exactSource:true})
  if(!fixture||report.cases?.length!==14||report.rejections?.length!==2||
    report.inputs.period_daily_api!=='814d88ca5ac0db8eafd5d82d90fe79090b2941be3770f8c145ee11ba30ab427e' ||
    report.inputs.minute_api!=='5bbe8f89a1a0ad0092f7b4fe5d99fff4255d7277f4dfccf71c270134a6c8e847')return false
  const candles=['time','closeTime','open','high','low','close','volume']
  const secondary=report.secondary
  if(Object.entries(fixture.secondary).some(([key,value])=>secondary?.[key]!==value)||secondary.checkedBars!==4||
    Object.keys(secondary.checks??{}).length!==7||candles.some(field=>{
      const check=secondary.checks?.[field]
      return check?.compared!==4||check.missing!==0||check.differences!==0||check.firstValid!==1793062800000
    }))return false
  const warmup=report.warmup?.[0]
  if(report.warmup?.length!==1||JSON.stringify(candles.map(field=>warmup[field]))!==
    '[1793581200000,1793597100000,2310,2345,2310,2330,39025068]')return false
  let compared=0, missing=0
  for(const [i,spec] of fixture.captures.filter(row=>row.id!=='warmup-v6').entries()){
    const row=report.cases[i], weekly=spec.id.startsWith('weekly-')
    const runtimeBars=weekly?21:spec.id.startsWith('map-')?17:16
    if(row.id!==spec.id||row.version!==spec.version||row.status!=='model'||row.prepared!==true||
      row.source_sha256!==fixture.sources[spec.id].sha256||row.nativeBars!==spec.rows||row.runtimeBars!==runtimeBars)return false
    if(weekly&&JSON.stringify(row.reads)!==
      '[["bars","TWSE_DLY:3321","1W"],["symbol","TWSE_DLY:3321"]]')return false
    const names=['log.present',...candles.map(field=>'log.'+field),...spec.fields.map(field=>'value.'+field),'plot.CM_'+spec.fields[0]]
    if(Object.keys(row.checks??{}).length!==names.length||names.some(name=>{
      const check=row.checks?.[name]
      return check?.compared!==spec.rows||check.differences!==0||!Number.isInteger(check.missing)||
        check.missing<0||check.missing>check.compared
    }))return false
    const count=names.length*spec.rows, absent=names.reduce((sum,name)=>sum+row.checks[name].missing,0)
    if(row.totals?.compared!==count||row.totals.missing!==absent||row.totals.differences!==0)return false
    compared+=count
    missing+=absent
  }
  for(const [i,spec] of fixture.diagnostics.entries()){
    const row=report.rejections[i]
    if(row.id!==spec.id||row.version!==spec.version||row.stage!=='compile'||row.location!==spec.location||
      row.status!=='diagnostic'||row.sameRejection!==true||row.prepared!==false||row.rendered!==false||
      row.message!==spec.diagnostic+' at '+spec.line+':'+spec.column)return false
  }
  const summary=report.summary
  return compared===5138&&missing===96&&summary?.compared===compared&&summary.missing===missing&&summary.differences===0&&
    summary.captures===14&&summary.matched===14&&summary.rejections===2&&summary.secondaryBars===4&&summary.warmupBars===1
}

function taiwanVwapEvidence(hash) {
  const file=new URL('pine-taiwan-vwap.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8')), manifest='pine-tv-taiwan-vwap-20261125.json'
  if(!report.passed||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256||
    report.fixture!==manifest)return false
  const fixture=equityCaptureEvidence(report,{
    native:['testdata/'+manifest,'c4eb187a09764e07b4678e13fd39ce321f9ae5a0ff8c09e443a5f739ebc20eed'],
    minutes:['testdata/pine-tv-taiwan-lower-timeframes-20261124.json','8f29a7ad78c7de11098075dbe0dc41fca7ad9423b0cfce1dfd7ed814b4d7ea39'],
    calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
    periodDaily:['testdata/pine-site-taiwan-period-volume-20261125.json','a2a8aa9b0d4c270da21719b0c51b621b6cee90f40000454c50137490533c7fd3'],
    site:['testdata/pine-site-taiwan-lower-timeframes-20261124.json.gz','bbe6e98fd6486c1d993c61454be31eceb081baa5509de5ccf6df45cb1ab35cd5'],
    daily:['testdata/pine-site-taiwan-self-actions-20261124.json.gz','57dc1f0f0d99172a434c470eeaae566258e07e94173ee77becf26055779f7b81'],
    hour_native:['testdata/pine-tv-taiwan-hour-data-20261125.json','a55b00d829a7191ae9012aedf04653f50a96ce941f7c12d0a2e15d7b69219036'],
    hour_site:['testdata/pine-site-taiwan-hour-data-20261125.json.gz','3a616697e25c74b856629c706388cd0bf5c0a1b409a390c23d616509eb438224'],
    hour_warmup:['testdata/pine-tv-taiwan-hour-data-20261125-2330-60-v6.csv.gz','9d065d836f2e66bf35da9070284c66a3651f0d09940a3fecc841751a5fa5a5ca'],
  },'native',{exactSource:true})
  if(!fixture||report.cases?.length!==15||report.rejections?.length!==9||report.namedCalls?.length!==4||
    report.inputs.period_daily_api!=='814d88ca5ac0db8eafd5d82d90fe79090b2941be3770f8c145ee11ba30ab427e'||
    report.inputs.minute_api!=='5bbe8f89a1a0ad0092f7b4fe5d99fff4255d7277f4dfccf71c270134a6c8e847'||
    report.inputs.hour_api!=='af27725d0d900b898ebcbe39b11f9d0ebe36f6e0333a6de957c35c813532264b')return false
  const barChecks='time closeTime open high low close volume'.split(' ').map(field=>'log.'+field)
  let compared=0,missing=0
  for(const [index,spec] of fixture.captures.entries()){
    const row=report.cases[index], legacy=spec.kind.startsWith('legacy')
    if(row.id!==spec.id||row.version!==spec.version||row.source_sha256!==fixture.sources[spec.id].sha256||
      row.status!=='model'||row.prepared!==true||row.nativeBars!==spec.rows)return false
    const expected=legacy?spec.fields.map(field=>'plot.'+field):
      ['log.present',...barChecks,...spec.fields.map(field=>'value.'+field),spec.kind==='lower'?'plot.hourCount':'plot.vwap']
    const requestFrame={hour:'D',lower:'60','legacy-context':'1D'}[spec.kind]
    if(requestFrame&&JSON.stringify(row.reads)!==JSON.stringify([['bars',fixture.symbol,requestFrame]]))return false
    if(Object.keys(row.checks??{}).length!==expected.length||expected.some(field=>{
      const check=row.checks[field], count=field==='plot.hourCount'?3:spec.rows
      return check?.compared!==count||check.differences!==0||
        !Number.isInteger(check.missing)||check.missing<0||check.missing>check.compared
    }))return false
    const values=Object.values(row.checks)
    const count=values.reduce((sum,check)=>sum+check.compared,0), absent=values.reduce((sum,check)=>sum+check.missing,0)
    if(row.totals?.compared!==count||row.totals.missing!==absent||row.totals.differences!==0)return false
    compared+=count
    missing+=absent
  }
  for(const [index,spec] of fixture.diagnostics.entries()){
    const row=report.rejections[index], program=fixture.sources[spec.id]
    if(row.id!==spec.id||row.version!==program.version||row.source_sha256!==program.sha256||
      row.diagnostic!==spec.diagnostic||row.line!==spec.line||row.column!==spec.column||row.code!==spec.code||
      row.status!=='diagnostic'||!row.sameRejection||row.rendered!==false||row.prepared!==false)return false
  }
  for(const [index,spec] of fixture.named.entries()){
    const row=report.namedCalls[index]
    if(row.id!==spec.id||row.version!==spec.version||row.source_sha256!==fixture.sources[spec.id].sha256||
      row.status!=='model'||row.prepared!==true)return false
  }
  const summary=report.summary
  return compared===2593&&missing===344&&summary?.compared===compared&&summary.missing===missing&&summary.differences===0&&
    summary.captures===15&&summary.matched===15&&summary.rejected===9&&summary.named===4&&
    summary.dailyBars===16&&summary.hourBars===15&&summary.warmupHours===5&&report.warmup?.length===5
}

const taiwanInputHistory={
  site:['testdata/pine-site-taiwan-volume-periods-20261125.json.gz','1d38204c405f66584e5f47e5a303df352c5503669f8ff565504e39bcf4dcdff6'],
  daily:['testdata/pine-tv-taiwan-halts-20261124.json','44a3a3df804137e07fcbdf0a89a787ebe1ff7f8210a54aea1d3888ab9b64f81d'],
  higher:['testdata/pine-tv-taiwan-weekly-monthly-20261124.json','8dde313d4415bd7d573c0e5e28714383dbf04b035e192085a2c968822dab22fa'],
}
const taiwanSecondaryDailyInputs={
  foreignManifest:['testdata/pine-tv-taiwan-calculated-bars-20261124.json','27c34d4e9efb20114495092283005b06eb68f155a36f713f6715f1ba54660529'],
  foreign:['testdata/pine-tv-taiwan-calculated-bars-20261124-raw-6488-1d.csv.gz','d3ce76b4910e63281bd01d1ea891e7810eef608aac7d3ab0027eddeaa18d20f7'],
}

function taiwanInputHistoryEvidence(report,fixture) {
  const readFixture=key=>JSON.parse(readFileSync(new URL('../'+taiwanInputHistory[key][0],parityDirectory),'utf8'))
  const daily=readFixture('daily'), higher=readFixture('higher')
  const marketInputs=[['TWSE_DLY:2330','1D',180],['TPEX:6488','1M',59],['TWSE_DLY:2330','1W',259],['TWSE_DLY:2330','1M',59]]
  return marketInputs.every(([symbol,frame,count])=>{
    const spec=frame==='1D'?daily.captures.find(c=>c.id===fixture.dailyHistory.capture):
      higher.captures.find(c=>c.symbol===symbol&&c.timeframe===frame&&c.version===6)
    if(!spec||report.summary?.inputs?.[symbol+'/'+frame]!==count)return false
    const capture=new URL('../testdata/'+spec.file,parityDirectory)
    return existsSync(capture)&&sha256(gunzipSync(readFileSync(capture)))===spec.csv_sha256
  })
}

function taiwanInputEvidence(hash) {
  const name='pine-taiwan-inputs.json', file=new URL(name,parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8')), manifest='pine-tv-taiwan-inputs-20261125.json'
  if(!report.passed||report.fixture!==manifest||report.method!=='static-parameter-updates'||report.referenceDecimals!==10||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256)return false
  const inputs={
    native:['testdata/'+manifest,'2f1125b63d79f1b89453d57146c167cff00a88e91bd53d930ba5ad0064494bc9'],
    ...taiwanInputHistory,
  }
  const fixture=equityCaptureEvidence(report,inputs,'native',{exactSource:true})
  if(!fixture||fixture.captures.length!==5||report.cases?.length!==5||!taiwanInputHistoryEvidence(report,fixture))return false
  const same=(left,right)=>JSON.stringify(left)===JSON.stringify(right)
  const expectedTypes='int float bool price time source timeframe symbol session string text_area color string int'.split(' ')
  if(![5,6].every(v=>same(report.inputSchemas?.['v'+v]?.map(c=>c.type),expectedTypes)))return false
  const checkNames=Object.entries(fixture.fields).flatMap(([group,fields])=>fields.map(f=>group+'.'+f)).concat('plot.Signal')
  let missing=0
  for(const spec of fixture.captures){
    const row=report.cases.find(c=>c.id===spec.id)
    if(!row||row.rows!==12||row.version!==spec.version||!same(row.settings,spec.values)||
      row.source_sha256!==fixture.sources[spec.program].sha256||Object.keys(row.checks??{}).length!==39||
      !row.reads?.some(([kind,symbol,frame])=>kind==='bars'&&symbol===spec.requested&&('1'+frame===spec.requestedTimeframe||frame===spec.requestedTimeframe)))return false
    let rowMissing=0
    for(const key of checkNames){
      const cell=row.checks[key]
      if(cell?.compared!==12||cell.differences!==0||!Number.isInteger(cell.missing)||cell.missing<0||cell.missing>12||
        !Number.isFinite(cell.maxError)||cell.maxError>(key==='plot.Signal'?5e-11:0))return false
      rowMissing+=cell.missing
    }
    if(!same(row.totals,{compared:468,missing:rowMissing,differences:0}))return false
    missing+=rowMissing
  }
  return missing===92&&report.summary?.compared===2340&&report.summary.missing===92&&report.summary.differences===0&&
    report.summary.cases===5&&Number.isFinite(report.summary.maxError)&&report.summary.maxError<=5e-11
}

function taiwanLegacyInputEvidence(hash) {
  const file=new URL('pine-taiwan-legacy-params.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8')), stem='pine-tv-taiwan-legacy-params-20261125'
  const manifest=stem+'.json'
  if(!report.passed||report.fixture!==manifest||report.method!=='static-legacy-parameter-updates'||report.referenceDecimals!==10||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256||
    report.schemaDifferences?.length!==0||report.diagnostics?.length!==0)return false
  const inputs={
    native:['testdata/'+manifest,'9561881f8ac6ee1636e1521ef01eaec2f840d163ec77d9a5be92a029dbba064a'],
    tape:['testdata/'+stem+'-data-window.json.gz','9324b003ad49a96d691ebd1c5f30e26444ae349df214a0fece51aaf83df16496'],
    ...taiwanInputHistory,
  }
  const fixture=equityCaptureEvidence(report,inputs,'native',{exactSource:true,sharedCapture:true})
  if(!fixture||!taiwanInputHistoryEvidence(report,fixture))return false
  const captures=fixture.captures.filter(spec=>!spec.transient)
  const expectedTypes=['int','float','bool','source','timeframe','symbol','session','string']
  for(const program of Object.keys(fixture.sources)){
    const defaults=captures.find(c=>c.program===program&&c.id.endsWith('-default'))?.settings
    const schema=report.inputSchemas?.[program]
    if(!defaults||schema?.length!==expectedTypes.length||Object.entries(defaults).some(([title,value],i)=>
      schema[i].title!==title||schema[i].defval!==value||schema[i].type!==expectedTypes[i]))return false
  }
  const keys=['Window','Gain','Enable','Volume','Source','Average','Session','Interval','Symbol',
    'Remote Time','Remote Close','Remote Volume','Remote Source','Remote Average','Signal']
  for(const spec of captures){
    const row=report.cases?.find(c=>c.id===spec.id)
    const skipped=spec.unmatchedRemote?.rows??0
    if(!row||row.rows!==spec.rows-skipped||row.excluded?.length!==skipped||row.settingsDifferences?.length!==0||
      row.version!==Number(spec.program.slice(1))||row.source_sha256!==fixture.sources[spec.program].sha256||
      JSON.stringify(row.settings)!==JSON.stringify(spec.settings)||
      !row.reads?.some(([kind,symbol,frame])=>kind==='bars'&&symbol===spec.requested&&frame===spec.requestedTimeframe))return false
    for(const key of keys){
      const cell=row.checks?.[key]
      if(cell?.compared!==row.rows||cell.differences!==0||!Number.isFinite(cell.maxError)||cell.maxError>5e-11||
        cell.missing!==(key==='Session'&&spec.settings.Session==='1000-1300'||key==='Signal'&&!spec.settings.Enable?row.rows:0))return false
    }
  }
  const {summary}=report
  return captures.length===11&&report.cases?.length===11&&summary?.rows===114&&summary.unmatched===16&&
    summary.transient===4&&report.excluded?.length===1&&report.excluded[0].id==='v4-startup'&&
    report.excluded[0].excluded?.length===4&&summary.compared===1710&&summary.missing===72&&summary.differences===0&&
    summary.settingsDifferences===0&&summary.schemaDifferences===0&&Number.isFinite(summary.maxError)&&summary.maxError<=5e-11
}

function taiwanRequestExpressionEvidence(hash) {
  const file=new URL('pine-taiwan-request-expressions.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8')), stem='pine-tv-taiwan-request-expressions-20261125'
  const manifest=stem+'.json'
  if(!report.passed||report.fixture!==manifest||report.method!=='static-request-expression-replay'||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256)return false
  const inputs={
    native:['testdata/'+manifest,'d606ec76c8b227532af8417ecea99b2aabab389d07f03e0c10509d75800b3213'],
    tape:['testdata/'+stem+'-data-window.json.gz','41b5f1e78d25e2e4ceba8b1d32ce9830a6e038842de096f4c48d6cf756f9e80a'],
    ...taiwanInputHistory,
  }
  const fixture=equityCaptureEvidence(report,inputs,'native',{exactSource:true,sharedCapture:true})
  if(!fixture||!taiwanInputHistoryEvidence(report,fixture)||fixture.captures.length!==7||report.cases?.length!==7||
    fixture.diagnostics.length!==3||report.diagnostics?.length!==3)return false
  const keys='CV B A P F MT MC MV MS MB MA MP MI MF WT WC WV WS WF DA'.split(' ')
  for(const spec of fixture.captures){
    const row=report.cases.find(item=>item.id===spec.id)
    if(!row||row.version!==spec.version||row.rows!==11||row.status!=='model'||!row.settingsMatch||
      JSON.stringify(row.settings)!==JSON.stringify(fixture.settings)||row.source_sha256!==fixture.sources[spec.id].sha256||
      !fixture.reference.every(({symbol,timeframe})=>row.reads?.some(([kind,ticker,frame])=>
        kind==='bars'&&ticker===symbol&&(frame===timeframe||'1'+frame===timeframe))))return false
    for(const key of keys){
      const plot=row.checks?.[key]
      if(plot?.compared!==11||plot.missing!==0||plot.differences!==0||plot.firstValid!==1791334800000||
        !Number.isFinite(plot.maxError)||plot.maxError>1.1e-10)return false
    }
  }
  for(const spec of fixture.diagnostics){
    const row=report.diagnostics.find(item=>item.id===spec.id)
    const expected='第 '+spec.line+' 行，第 '+spec.column+' 欄：Pine Script v'+spec.version+
      ' Error at @L'+spec.line+':C'+(spec.column-1)+': '+spec.message
    if(!row?.matched||row.version!==spec.version||row.status!=='diagnostic'||row.native!==spec.message||
      row.line!==spec.line||row.column!==spec.column||row.source_sha256!==spec.program.sha256||row.actual!==expected)return false
  }
  const {summary}=report
  return summary?.compared===1540&&summary.missing===0&&summary.differences===0&&summary.rows===77&&summary.cases===7&&
    summary.diagnostics?.compared===3&&summary.diagnostics.matched===3&&Number.isFinite(summary.maxError)&&summary.maxError<=1.1e-10
}

function taiwanNestedExpressionEvidence(hash) {
  const file=new URL('pine-taiwan-nested-expressions.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8')), stem='pine-tv-taiwan-nested-expressions-20261125'
  if(!report.passed||report.fixture!==stem+'.json'||report.method!=='nested-request-expression-replay'||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256)return false
  const inputs={
    native:['testdata/'+stem+'.json','d65075b7902cd5d879e5218d3d3faa47fb10b8d43108ea8fa8987a70799431a1'],
    tape:['testdata/'+stem+'-data-window.json.gz','babf1c28b4f9c7032bfa699ee0182709d6adb076c999ff379ef638d02739a035'],
    bound:['testdata/'+stem+'-bound-data-window.json.gz','7b4d47c3ea4d98afe3ce72eed0c57b7dd8c9351f597c26f52b13fe84f8f17b3c'],
    ...taiwanInputHistory,
  }
  const fixture=equityCaptureEvidence(report,inputs,'native',{exactSource:true,sharedCapture:true})
  if(!fixture||!taiwanInputHistoryEvidence(report,fixture)||fixture.captures.length!==13||report.cases?.length!==13||
    sha256(gunzipSync(readFileSync(new URL('../'+inputs.bound[0],parityDirectory))))!==fixture.bound.raw_sha256)return false
  const fields='HX BA MC MO NI NB ND NP NF NU NW NE'.split(' ')
  for(const spec of fixture.captures){
    const row=report.cases.find(c=>c.id===spec.id)
    if(!row||row.status!=='model'||row.version!==spec.version||row.mode!==spec.mode||row.rows!==12||
      row.source_sha256!==fixture.sources[spec.id].sha256||Object.keys(row.checks??{}).length!==fields.length||
      row.totals?.compared!==144||row.totals.missing!==0||row.totals.differences!==0)return false
    const required=spec.id.startsWith('bound-')?fixture.reference.slice(0,1):fixture.reference
    if(!required.every(({symbol,timeframe})=>row.reads?.some(([kind,ticker,frame])=>
      kind==='bars'&&ticker===symbol&&(frame===timeframe||'1'+frame===timeframe))))return false
    if(!fields.every(name=>{
      const check=row.checks[name]
      return check?.compared===12&&check.firstValid===1791853200000&&check.differences===0&&check.missing===0&&check.maxError===0
    }))return false
  }
  const result=report.summary
  return result?.cases===13&&result.rows===156&&result.compared===1872&&result.missing===0&&result.differences===0
}

function taiwanNestedLowerTimeframeEvidence(hash) {
  const file=new URL('pine-taiwan-nested-ltf.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8')), manifest='pine-tv-taiwan-nested-ltf-20261125.json'
  if(!report.passed||report.fixture!==manifest||report.method!=='nested-lower-timeframe-array-replay'||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256)return false
  const inputs={
    native:['testdata/'+manifest,'ab607a9eac7cf1291d6740dff9697a4fb419c517459cd942b3bd8baa0eb231b4'],
    ...taiwanInputHistory,...taiwanSecondaryDailyInputs,
  }
  const fixture=equityCaptureEvidence(report,inputs)
  if(!fixture||!taiwanInputHistoryEvidence(report,fixture)||fixture.captures.length!==4||report.cases?.length!==4||
    report.summary?.inputs?.['TPEX:6488/1D']!==180)return false
  const scalarFields='time time_close open high low close volume bTime bClose bCount bSum bPrev xTime xClose xCount xSum xPrev aCount aSum pCount pSum inlineSum aheadSum rCount rOpen'.split(' ')
  const plotFields=['blank sum','explicit sum','prior month sum','reverse open'].map(name=>'plot.'+name)
  const arrayFields=['blank','explicit'].flatMap(group=>['time','close','previous'].map(name=>group+'.'+name))
  const counts={
    ...Object.fromEntries([...scalarFields,...plotFields].map(name=>[name,12])),
    ...Object.fromEntries(arrayFields.flatMap(name=>[[name,39],[name+'.length',2]])),
  }
  for(const spec of fixture.captures){
    const source=new URL('../testdata/'+spec.program.file,parityDirectory)
    if(!existsSync(source)||sha256(readFileSync(source))!==spec.program.sha256)return false
    const row=report.cases.find(c=>c.id===spec.id)
    if(!row||row.status!=='model'||row.version!==spec.version||row.mode!==spec.mode||row.source_sha256!==spec.program.sha256||
      row.rows!==12||row.arrayRows!==2||row.replayedRows!==12||row.replayedArrays!==2||
      row.totals?.compared!==594||row.totals.missing!==0||row.totals.differences!==0)return false
    const reads=['TPEX:6488/M','TPEX:6488/D','TWSE_DLY:2330/D']
    if(!spec.dynamic)reads.push('TWSE_DLY:2330/M')
    const markets=new Set(row.reads?.filter(([kind])=>kind==='bars').map(([,symbol,frame])=>symbol+'/'+frame))
    if(markets.size!==reads.length||!reads.every(market=>markets.has(market)))return false
    if(Object.keys(row.checks??{}).length!==Object.keys(counts).length||!Object.entries(counts).every(([name,count])=>{
      const check=row.checks[name]
      return check?.compared===count&&check.firstValid===1791853200000&&check.missing===0&&check.differences===0&&check.maxError===0
    }))return false
  }
  const result=report.summary
  return result.cases===4&&result.rows===48&&result.arrayRows===8&&result.compared===2376&&result.missing===0&&result.differences===0
}

function taiwanNestedArgumentEvidence(hash) {
  const file=new URL('pine-taiwan-nested-arguments.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8')),stem='pine-tv-taiwan-nested-arguments-20261126'
  if(!report.passed||report.fixture!==stem+'.json'||report.method!=='nested-symbol-timeframe-function-replay'||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256)return false
  const inputs={
    native:['testdata/'+stem+'.json','a643f42cab18ffdc8c9224322a7659d72ba6283135f1e19962743253f05063f7'],
    tape:['testdata/'+stem+'-data-window.json.gz','a4070f3954322d1968384a59bf28beefc2a1a7bf6a494a278e3f05c0a35f60b9'],
    ...taiwanInputHistory,...taiwanSecondaryDailyInputs,
  }
  const fixture=equityCaptureEvidence(report,inputs,'native',{exactSource:true,sharedCapture:true})
  if(!fixture||!taiwanInputHistoryEvidence(report,fixture)||fixture.captures.length!==9||report.cases?.length!==9||
    report.summary?.inputs?.['TPEX:6488/1D']!==180)return false
  const standard='AT AO AH AL AC AM AR AI AF AP AB AY AW AX'.split(' ')
  for(const spec of fixture.captures){
    const row=report.cases.find(row=>row.id===spec.id)
    const lexical=spec.observations==='lexical',dynamic=spec.observations==='dynamic'
    const fields=lexical?'AT AC A1 A2 A3 A4 A5 A6 A7'.split(' '):dynamic?[...standard,'AS','AD']:standard
    if(row?.status!=='model'||row.version!==spec.version||row.mode!==spec.mode||row.observations!==spec.observations||
      row.source_sha256!==fixture.sources[spec.id].sha256||row.rows!==12||row.totals?.compared!==12*fields.length||
      row.totals.missing!==0||row.totals.differences!==0||Object.keys(row.checks??{}).length!==fields.length)return false
    const reads=['TPEX:6488/1M']
    if(!lexical)reads.push('TWSE_DLY:2330/1M')
    if(dynamic)reads.push('TPEX:6488/1D','TWSE_DLY:2330/1D')
    const markets=new Set(row.reads?.filter(([kind])=>kind==='bars').map(([,symbol,frame])=>symbol+'/'+frame.replace(/^[DWM]$/,'1$&')))
    if(!reads.every(market=>markets.has(market)))return false
    if(!fields.every(name=>{
      const check=row.checks[name]
      return check?.compared===12&&check.firstValid===1791853200000&&check.missing===0&&check.differences===0&&check.maxError===0
    }))return false
  }
  const counts=report.summary
  return counts.cases===9&&counts.rows===108&&counts.compared===1500&&counts.missing===0&&counts.differences===0
}

const taiwanDailyWeeklyInputs={
  halts:['testdata/pine-tv-taiwan-halts-20261124.json','44a3a3df804137e07fcbdf0a89a787ebe1ff7f8210a54aea1d3888ab9b64f81d'],
  etf:['testdata/pine-site-taiwan-halts-20261124.json.gz','c1b5f25dfa631791e3632905453bf6676e225c1cfc466c4616cf2210d69f05c7'],
  stock:['testdata/pine-site-taiwan-corporate-calendar-20261124.json.gz','413f3e7193fd7fdfb24072b5247852a79c7e12844afa30a6b6da5c35fa998316'],
  calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
  splits:['internal/httpapi/pine_split_notices.json','621f8c258271502baaf1242e31162d514f82f1500f3c1c736e59fd6f88995f0e'],
}

function checkedTaiwanDailyWeeklyMarkets(markets) {
  const history=JSON.parse(readFileSync(new URL('../'+taiwanDailyWeeklyInputs.halts[0],parityDirectory),'utf8'))
  for(const [symbol,frame,rows] of [['2330','1D',454],['2330','1W',96],['00662','1D',450],['00662','1W',96]]){
    const stock='TWSE_DLY:'+symbol
    const spec=history.captures.find(sample=>sample.version===6&&sample.symbol===stock&&sample.timeframe===frame)
    const market=markets?.[stock+'/'+frame]
    if(!spec||market?.rows!==rows||market.file!==spec.file||market.csv_sha256!==spec.csv_sha256)return false
    const source=new URL('../testdata/'+spec.file,parityDirectory)
    if(!existsSync(source)||sha256(gunzipSync(readFileSync(source)))!==spec.csv_sha256)return false
  }
  return true
}

function taiwanNestedMergeEvidence(hash) {
  const file=new URL('pine-taiwan-nested-merges.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8')), stem='pine-tv-taiwan-nested-merges-20261126'
  if(!report.passed||report.fixture!==stem+'.json'||report.method!=='nested-stock-bar-merge-replay'||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256)return false
  const inputs={
    native:['testdata/'+stem+'.json','b35d837bbab9ee2d74e753748a52c1ae9cbc127f3c0da6d6a42807cd24e7a7c4'],
    ...taiwanDailyWeeklyInputs,
  }
  const fixture=equityCaptureEvidence(report,inputs,'native',{exactSource:true})
  if(!fixture||fixture.captures.length!==8||report.cases?.length!==8||!checkedTaiwanDailyWeeklyMarkets(report.markets))return false
  for(const spec of fixture.captures){
    const row=report.cases.find(sample=>sample.id===spec.id), program=fixture.sources[spec.id]
    if(row?.status!=='model'||row.version!==spec.version||row.mode!==spec.mode||row.series!==spec.series||
      row.source_sha256!==program.sha256||row.rows!==297||row.excludedTail?.join()!=='1795395600000,1795482000000,1795568400000')return false
    const reads=new Set(row.reads?.filter(([kind])=>kind==='bars').map(([,symbol,frame])=>symbol+'/'+frame.replace(/^[DW]$/,'1$&')))
    if(!['TWSE_DLY:2330/1W','TWSE_DLY:00662/1D','TWSE_DLY:00662/1W'].every(market=>reads.has(market)))return false
    if(Object.keys(row.checks??{}).length!==program.columns.length||!program.columns.every(name=>{
      const check=row.checks[name]
      if(check?.compared!==297||check.differences!==0||check.maxError!==0||!Number.isInteger(check.missing))return false
      return name.startsWith('NM') ? check.missing===0&&check.firstValid===1756429200000&&check.lastValid===1795136400000 : true
    }))return false
    const missing=Object.values(row.checks).reduce((count,check)=>count+check.missing,0)
    if(row.totals?.compared!==297*program.columns.length||row.totals.differences!==0||
      row.totals.missing!==missing||missing!==(spec.version<=2?940:3752))return false
  }
  const counts=report.summary
  return counts?.cases===8&&counts.rows===2376&&counts.inputBars===1096&&counts.compared===76032&&counts.missing===24392&&counts.differences===0
}

function taiwanDeclarationEvidence(hash) {
  const file=new URL('pine-taiwan-declaration.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8')), stem='pine-tv-taiwan-declaration-20261126'
  if(!report.passed||report.fixture!==stem+'.json'||report.method!=='declared-timeframe-stock-replay'||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256)return false
  const inputs={
    native:['testdata/'+stem+'.json','89fc7624165061e596eab5039cc13f52a732db7802a793d39a549dd70c917945'],
    halts:['testdata/pine-tv-taiwan-halts-20261124.json','44a3a3df804137e07fcbdf0a89a787ebe1ff7f8210a54aea1d3888ab9b64f81d'],
    stock:['testdata/pine-site-taiwan-corporate-calendar-20261124.json.gz','413f3e7193fd7fdfb24072b5247852a79c7e12844afa30a6b6da5c35fa998316'],
    calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
  }
  const fixture=equityCaptureEvidence(report,inputs,'native',{exactSource:true})
  if(!fixture||fixture.captures.length!==15||report.cases?.length!==15||fixture.diagnostics.length!==3||report.diagnostics?.length!==3)return false
  const history=JSON.parse(readFileSync(new URL('../'+inputs.halts[0],parityDirectory),'utf8'))
  for(const [frame,rows] of [['1D',454],['1W',96]]){
    const spec=history.captures.find(sample=>sample.version===6&&sample.symbol===fixture.symbol&&sample.timeframe===frame)
    const market=report.markets?.[frame]
    if(!spec||market?.rows!==rows||market.file!==spec.file||market.csv_sha256!==spec.csv_sha256)return false
    const capture=new URL('../testdata/'+spec.file,parityDirectory)
    if(!existsSync(capture)||sha256(gunzipSync(readFileSync(capture)))!==spec.csv_sha256)return false
  }
  for(const spec of fixture.captures){
    const row=report.cases.find(sample=>sample.id===spec.id), program=fixture.sources[spec.id]
    const daily=spec.chart==='1D', rows=daily?297:96, first=daily?1756429200000:1736125200000, last=daily?1795136400000:1794790800000
    if(row?.status!=='model'||row.version!==spec.version||row.chart!==spec.chart||row.declared!==spec.declared||row.gaps!==spec.gaps||
      row.source_sha256!==program.sha256||row.rows!==rows||row.first!==first||row.last!==last||row.unpairedRows!==300-rows)return false
    if(row.reads?.length!==1||row.reads[0].join()!==['bars',fixture.symbol,spec.declared].join()||
      row.inputs?.[0]?.key!=='@pine/timeframe'||row.inputs[0].defval!==spec.declared)return false
    const gaps=row.inputs[1]
    if(spec.gaps==='default'?row.inputs.length!==1:row.inputs.length!==2||gaps?.key!=='@pine/timeframe_gaps'||gaps.defval!==spec.gaps)return false
    const front=row.excludedOffsets?.DTForward, back=row.excludedOffsets?.DTBackward
    if(front?.length!==1||front[0].time!==first||front[0].inputTime!==(daily?null:1735520400000)||
      back?.length!==1||back[0].time!==last||back[0].inputTime!==1795395600000)return false
    if(Object.keys(row.checks??{}).length!==program.columns.length||!program.columns.every(name=>{
      const check=row.checks[name], compared=rows-Number(name==='DTForward'||name==='DTBackward')
      return check?.compared===compared&&check.differences===0&&check.maxError===0&&Number.isInteger(check.missing)
    }))return false
    const missing=Object.values(row.checks).reduce((count,check)=>count+check.missing,0)
    if(row.totals?.compared!==rows*12-2||row.totals.differences!==0||row.totals.missing!==missing||missing!==(daily&&spec.gaps!==false?2796:0))return false
  }
  for(const spec of fixture.diagnostics){
    const row=report.diagnostics.find(sample=>sample.id===spec.id)
    if(!row?.matched||row.version!==spec.version||row.phase!=='compile'||row.status!=='diagnostic'||
      row.source_sha256!==fixture.sources[spec.id].sha256||row.line!==spec.line||row.column!==spec.column||
      !row.message?.endsWith(spec.message)||row.native?.message!==spec.message||row.native.line!==spec.line||row.native.column!==spec.column)return false
  }
  const counts=report.summary
  return counts?.cases===15&&counts.rows===3249&&counts.inputBars===550&&counts.compared===38958&&counts.missing===16776&&
    counts.differences===0&&counts.diagnostics===3
}

function taiwanBarStateEvidence(hash) {
  const file=new URL('pine-taiwan-bar-states.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8')), manifest='pine-tv-taiwan-bar-states-20261126.json'
  if(!report.passed||report.fixture!==manifest||report.method!=='weekly-stock-bar-state-replay'||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256)return false
  const inputs={
    native:['testdata/'+manifest,'a50eb6998c6d5f08802477694ddc0a6b9308a1078acfd200d4292948772a6735'],
    site:['testdata/pine-site-taiwan-price-grid-20261124.json.gz','a83923ab5d85d96b18d7011d92d60b37c4a20f52074f2e843a970885cc413d4d'],
    calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
    parameterHalts:['testdata/pine-tv-taiwan-halts-20261124.json','44a3a3df804137e07fcbdf0a89a787ebe1ff7f8210a54aea1d3888ab9b64f81d'],
    parameterStock:['testdata/pine-site-taiwan-corporate-calendar-20261124.json.gz','413f3e7193fd7fdfb24072b5247852a79c7e12844afa30a6b6da5c35fa998316'],
  }
  const fixture=equityCaptureEvidence(report,inputs,'native',{exactSource:true})
  if(!fixture||report.cases?.length!==11||report.parameterCases?.length!==2||report.diagnostics?.length!==6)return false
  const {chart,replay}=report.inputAudit??{}
  if(chart?.rows!==78||replay?.rows!==77||chart.matched!==71||replay.matched!==71||
    chart.differences?.length!==7||replay.differences?.length!==6||
    replay.differences.some(row=>Object.keys(row.fields).join()!=='volume')||
    JSON.stringify(chart.differences.slice(0,6))!==JSON.stringify(replay.differences)||
    chart.differences[6].time!==fixture.normal.formingOpenTime||Object.keys(chart.differences[6].fields).join()!=='close,volume'||
    report.replayDays?.map(day=>day[0]).join()!=='2026-11-16,2026-11-17,2026-11-18,2026-11-19')return false
  const {parameterChart}=fixture, observed=report.parameterInputs
  if(observed?.symbol!==parameterChart.symbol||observed.timeframe!==parameterChart.timeframe||
    observed.range?.join()!==parameterChart.inputRange.join()||observed.matched!==454)return false
  const history=JSON.parse(readFileSync(new URL('../'+inputs.parameterHalts[0],parityDirectory),'utf8'))
  const quotes=history.captures.find(sample=>sample.version===6&&sample.symbol===observed.symbol&&sample.timeframe===observed.timeframe)
  if(!quotes||quotes.file!==observed.file)return false
  const archive=new URL('../testdata/'+quotes.file,parityDirectory)
  if(!existsSync(archive)||sha256(gunzipSync(readFileSync(archive)))!==quotes.csv_sha256)return false
  const clean=(totals,compared,missing)=>totals?.compared===compared&&totals.differences===0&&totals.missing===missing
  function cleanSeries(row,columns,rows,missing){
    if(row?.status!=='model'||row.rows!==rows||!clean(row.totals,rows*columns.length,missing)||
      Object.keys(row.checks??{}).length!==columns.length)return false
    return columns.every(name=>row.checks[name]?.maxError===0&&row.checks[name].compared===rows&&
      row.checks[name].differences===0&&Number.isInteger(row.checks[name].missing))&&
      Object.values(row.checks).reduce((total,check)=>total+check.missing,0)===missing
  }
  for(const spec of fixture.captures){
    const row=report.cases.find(sample=>sample.id===spec.id), program=fixture.programs[spec.program]
    if(row?.version!==spec.version||row.mode!==spec.mode||row.source_sha256!==program.sha256||
      !cleanSeries(row.native,program.columns,spec.rows,58)||!cleanSeries(row.site,program.columns,71,48))return false
  }
  for(const spec of fixture.parameterCaptures){
    const row=report.parameterCases.find(sample=>sample.id===spec.id), program=fixture.programs[spec.program]
    if(row?.version!==spec.version||row.source_sha256!==program.sha256||
      row.unpaired?.join()!=='1795395600000,1795482000000,1795568400000'||
      !cleanSeries(row,program.columns,297,spec.version===1?1475:1477))return false
  }
  for(const spec of fixture.diagnostics){
    const row=report.diagnostics.find(sample=>sample.id===spec.id)
    if(!row?.matched||row.version!==spec.version||row.status!=='diagnostic'||row.phase!==spec.phase||
      row.source_sha256!==fixture.programs[spec.program].sha256||!row.message?.includes(spec.name)||
      !/undeclared|not available|has no member|未宣告/i.test(row.message)||
      row.native?.message!==spec.message||row.native.line!==spec.line||row.native.column!==spec.column)return false
  }
  const {summary}=report
  return summary?.cases===11&&summary.parameterCases===2&&summary.diagnostics===6&&
    clean(summary.native,13308,638)&&clean(summary.site,12212,528)&&clean(summary.parameters,2970,2952)
}

function taiwanFunctionHistoryEvidence(hash) {
  const file=new URL('pine-taiwan-function-history.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8')), manifest='pine-tv-taiwan-function-history-20261126.json'
  if(!report.passed||report.fixture!==manifest||report.method!=='stock-function-history-replay'||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash)return false
  const inputs={
    native:['testdata/'+manifest,'c089959c7dbccd5fdf8f4ca28c12f8c181eb36585324d703a9900077092566d5'],
    halts:['testdata/pine-tv-taiwan-halts-20261124.json','44a3a3df804137e07fcbdf0a89a787ebe1ff7f8210a54aea1d3888ab9b64f81d'],
    stock:['testdata/pine-site-taiwan-corporate-calendar-20261124.json.gz','413f3e7193fd7fdfb24072b5247852a79c7e12844afa30a6b6da5c35fa998316'],
    calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
  }
  const fixture=equityCaptureEvidence(report,inputs,'native',{exactSource:true})
  if(!fixture||report.cases?.length!==17||report.diagnostics?.length!==2)return false
  const market=report.market, observed=market?.history
  if(market?.symbol!==fixture.symbol||market.timeframe!==fixture.timeframe||market.range?.join()!==fixture.inputRange.join()||
    observed?.rows!==454)return false
  const quotes=JSON.parse(readFileSync(new URL('../'+inputs.halts[0],parityDirectory),'utf8')).captures
    .find(row=>row.version===6&&row.symbol===fixture.symbol&&row.timeframe===fixture.timeframe)
  if(!quotes||quotes.file!==observed.file||quotes.csv_sha256!==observed.csv_sha256)return false
  const archive=new URL('../testdata/'+quotes.file,parityDirectory)
  if(!existsSync(archive)||sha256(gunzipSync(readFileSync(archive)))!==quotes.csv_sha256)return false
  const clean=(totals,compared,missing)=>totals?.compared===compared&&totals.differences===0&&totals.missing===missing
  for(const spec of fixture.captures){
    const row=report.cases.find(item=>item.id===spec.id), program=fixture.programs[spec.program], {group,version}=spec
    const missing=group==='loop'?98:group==='history'?(version<=3?1225:1238):version===1?588:version<=3?594:605
    if(row?.status!=='model'||row.version!==version||row.group!==group||row.source_sha256!==program.sha256||
      row.rows!==297||row.unpaired?.join()!=='1795395600000,1795482000000,1795568400000'||
      !clean(row.totals,297*program.columns.length,missing)||Object.keys(row.checks??{}).length!==program.columns.length)return false
    if(!program.columns.every(name=>{
      const check=row.checks[name]
      return check?.compared===297&&check.differences===0&&check.maxError===0&&Number.isInteger(check.missing)
    })||Object.values(row.checks).reduce((total,check)=>total+check.missing,0)!==missing)return false
  }
  for(const spec of fixture.diagnostics){
    const row=report.diagnostics.find(item=>item.id===spec.id)
    if(!row?.matched||row.status!=='diagnostic'||row.phase!==spec.phase||row.version!==1||
      row.source_sha256!==fixture.programs[spec.program].sha256||row.message!=='for requires Pine Script v2 or later'||
      row.native?.message!==spec.message||row.native.line!==spec.line||row.native.column!==spec.column)return false
  }
  const counts=report.summary
  return counts?.cases===17&&counts.inputBars===454&&counts.diagnostics===2&&
    clean(counts.history,21384,7389)&&clean(counts.loop,8910,490)&&clean(counts.offsets,15147,3591)
}

function taiwanScopeHistoryEvidence(hash) {
  const file=new URL('pine-taiwan-scope-history.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8')), manifest='pine-tv-taiwan-scope-history-20261126.json'
  if(!report.passed||report.fixture!==manifest||report.method!=='stock-function-scope-and-dataset-replay'||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash)return false
  const inputs={native:['testdata/'+manifest,'e17785fd2ce94aa7502831067aca1491176ea94c74519572eabdb1c042f7cdf3'],
    ...taiwanDailyWeeklyInputs}
  const fixture=equityCaptureEvidence(report,inputs,'native',{exactSource:true})
  if(!fixture||report.cases?.length!==12||!checkedTaiwanDailyWeeklyMarkets(report.markets))return false
  const clean=(totals,compared,missing)=>totals?.compared===compared&&totals.differences===0&&totals.missing===missing
  for(const spec of fixture.captures){
    const row=report.cases.find(item=>item.id===spec.id), program=fixture.programs[spec.program], {group,version}=spec
    const missing=group==='datasets'?(version<=2?1445:1720):version===1?686:version<=3?689:808
    if(row?.status!=='model'||row.version!==version||row.group!==group||row.source_sha256!==program.sha256||
      row.rows!==297||row.unpaired?.join()!=='1795395600000,1795482000000,1795568400000'||
      !clean(row.totals,297*program.columns.length,missing)||Object.keys(row.checks??{}).length!==program.columns.length)return false
    const requests=new Set(row.reads?.filter(([kind])=>kind==='bars').map(([,symbol,frame])=>symbol+'/'+frame.replace(/^[DW]$/,'1$&')))
    if(group==='alias'?row.reads?.length!==0:requests.size!==3||
      !['TWSE_DLY:2330/1W','TWSE_DLY:00662/1D','TWSE_DLY:00662/1W'].every(key=>requests.has(key)))return false
    if(!program.columns.every(name=>{
      const check=row.checks[name]
      return check?.compared===297&&check.differences===0&&check.maxError===0&&Number.isInteger(check.missing)
    })||Object.values(row.checks).reduce((total,check)=>total+check.missing,0)!==missing)return false
  }
  const summary=report.summary
  return summary?.cases===12&&summary.inputBars===1096&&clean(summary.alias,14850,4488)&&clean(summary.datasets,43956,9770)
}

function taiwanWeightedIndicatorsEvidence(hash) {
  const file=new URL('pine-taiwan-weighted-indicators.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8')), manifest='pine-tv-taiwan-weighted-indicators-20261126.json'
  if(!report.passed||report.fixture!==manifest||report.method!=='stock-weighted-indicators-and-dataset-replay'||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash)return false
  const inputs={native:['testdata/'+manifest,'f015ba842b29eb8ea9fcf5514b27d21277e9cecfce426eecf914079530a8c7e6'],
    ...taiwanDailyWeeklyInputs}
  const fixture=equityCaptureEvidence(report,inputs,'native',{exactSource:true})
  if(!fixture||fixture.captures.length!==8||report.cases?.length!==8||!checkedTaiwanDailyWeeklyMarkets(report.markets))return false
  const expected={'daily-v1':[25,2375],'daily-v2':[25,2375],'daily-v3':[25,2375],'daily-v4':[33,2882],
    'daily-v5':[33,2882],'daily-v6':[39,3440],'request-v4':[36,4128],'request-v6':[39,4419]}
  const clean=(totals,compared,missing)=>totals?.compared===compared&&totals.differences===0&&totals.missing===missing
  for(const spec of fixture.captures){
    const counts=expected[spec.id], sample=report.cases.find(row=>row.id===spec.id), program=fixture.programs[spec.program]
    if(!counts)return false
    const [columns,missing]=counts
    if(sample?.status!=='model'||sample.version!==spec.version||sample.group!==spec.group||sample.source_sha256!==program.sha256||
      sample.bars!==297||sample.unpaired?.join()!=='1795395600000,1795482000000,1795568400000'||
      program.columns.length!==columns||Object.keys(sample.checks??{}).length!==columns||!clean(sample.totals,columns*297,missing))return false
    const reads=new Set(sample.reads?.map(([,ticker,period])=>ticker+'/'+period.replace(/^[DW]$/,'1$&')))
    if(spec.group==='daily'?sample.reads?.length!==0:
      reads.size!==2||!reads.has('TWSE_DLY:00662/1W')||!reads.has('TWSE_DLY:00662/1D'))return false
    if(!program.columns.every(name=>{
      const check=sample.checks[name]
      return check?.compared===297&&check.differences===0&&Number.isInteger(check.missing)&&
        Number.isFinite(check.maxError)&&check.maxError>=0&&check.maxError<=(name.includes('Cog')?0:1e-8)
    })||Object.values(sample.checks).reduce((sum,check)=>sum+check.missing,0)!==missing)return false
  }
  if(fixture.diagnostics?.length!==6||report.diagnostics?.length!==6)return false
  for(const spec of fixture.diagnostics){
    const program=fixture.programs[spec.program], row=report.diagnostics.find(item=>item.id===spec.id)
    if(!row?.matched||row.version!==spec.version||row.source_sha256!==program.sha256||row.status!=='diagnostic'||
      row.phase!==spec.phase||row.line!==spec.line||row.column!==spec.column||row.code!==spec.code||
      row.native?.message!==spec.message||row.native.line!==spec.line||row.native.column!==spec.column||
      row.native.code!==spec.code||!row.message?.includes(spec.message))return false
  }
  const summary=report.summary
  return summary?.cases===8&&summary.inputBars===1096&&summary.diagnostics===6&&
    clean(summary.daily,53460,16329)&&clean(summary.request,22275,8547)
}

function taiwanDrawingCoordinatesEvidence(hash) {
  const file=new URL('pine-taiwan-drawings.json',parityDirectory)
  const manifest='pine-tv-taiwan-drawings-20261126.json'
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!report.passed||report.fixture!==manifest||report.method!=='stock-drawing-geometry-and-diagnostic-replay'||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash)return false
  const inputs={
    native:['testdata/'+manifest,'de5b087105d98b06b1cbfc783ae9a3b398ce3778661a2d6e701768ad590b77df'],
    halts:taiwanDailyWeeklyInputs.halts,stock:taiwanDailyWeeklyInputs.stock,calendar:taiwanDailyWeeklyInputs.calendar,
  }
  const fixture=equityCaptureEvidence(report,inputs,'native',{exactSource:true})
  if(!fixture||fixture.captures.length!==8||report.cases?.length!==8||
    fixture.diagnostics.length!==5||report.diagnostics?.length!==5)return false
  const market=report.market, history=market?.history
  if(market?.symbol!==fixture.symbol||market.timeframe!==fixture.timeframe||market.range?.join()!==fixture.inputRange.join()||
    history?.file!=='pine-tv-taiwan-halts-20261124-2330-1D-v6.csv.gz'||
    history.csv_sha256!=='94899e45ab06fff5030fbe4c0a300b7631d416f35fdbbb7867437ca0eb06fb4f'||history.rows!==454)return false
  const quotes=new URL('../testdata/'+history.file,parityDirectory)
  if(!existsSync(quotes)||sha256(gunzipSync(readFileSync(quotes)))!==history.csv_sha256)return false
  const expected={'line-v4':[18,1266,13],'line-v5':[20,1316,13],'line-v6':[20,1316,13],
    'box-label-v4':[16,672,21],'box-label-v5':[18,722,21],'box-label-v6':[18,722,21],
    'point-v5':[22,1094,21],'point-v6':[22,1094,21]}
  for(const spec of fixture.captures){
    const counts=expected[spec.id], row=report.cases.find(item=>item.id===spec.id), program=fixture.programs[spec.program]
    if(!counts)return false
    const [columns,missing,geometry]=counts
    if(row?.status!=='model'||row.version!==spec.version||row.group!==spec.group||row.source_sha256!==program.sha256||
      row.bars!==297||row.unpaired?.join()!=='1795395600000,1795482000000,1795568400000'||
      program.columns.length!==columns||Object.keys(row.checks??{}).length!==columns||
      row.totals?.compared!==columns*297||row.totals.missing!==missing||row.totals.differences!==0)return false
    if(!program.columns.every(name=>{
      const check=row.checks[name]
      return check?.compared===297&&check.differences===0&&Number.isInteger(check.missing)&&
        Number.isFinite(check.maxError)&&check.maxError>=0&&check.maxError<=1e-8
    })||Object.values(row.checks).reduce((sum,check)=>sum+check.missing,0)!==missing)return false
    if(row.geometry?.time!==fixture.renderedAt||row.geometry.index!==453||
      row.geometry.compared!==geometry||row.geometry.differences!==0||
      Object.values(row.geometry.checks).length!==geometry||
      !Object.values(row.geometry.checks).every(check=>check.matched&&check.actual===check.expected))return false
  }
  for(const spec of fixture.diagnostics){
    const program=fixture.programs[spec.program], row=report.diagnostics.find(item=>item.id===spec.id)
    if(!row?.matched||row.version!==spec.version||row.source_sha256!==program.sha256||row.status!=='diagnostic'||
      row.phase!==spec.phase||row.line!==spec.line||row.column!==spec.column||row.bar!==spec.bar||row.code!==spec.code||
      row.native?.message!==spec.message||row.native.line!==spec.line||row.native.column!==spec.column||
      row.native.bar!==spec.bar||row.native.code!==spec.code||!row.message?.includes(spec.message))return false
  }
  const summary=report.summary
  return summary?.cases===8&&summary.inputBars===454&&summary.values?.compared===45738&&
    summary.values.missing===8202&&summary.values.differences===0&&summary.geometry?.compared===144&&
    summary.geometry.differences===0&&summary.diagnostics===5
}

function taiwanLinePriceRuntimeEvidence(hash) {
  const file=new URL('pine-taiwan-runtime-locations.json',parityDirectory)
  const manifest='pine-tv-taiwan-runtime-locations-20261126.json'
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!report.passed||report.fixture!==manifest||report.method!=='stock-line-price-runtime-site-replay'||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash)return false
  const inputs={
    native:['testdata/'+manifest,'0a4dbf93af3ea8f5b891a6681e857c6a4d371a5a24a6e7be94febf2460a52083'],
    halts:taiwanDailyWeeklyInputs.halts,stock:taiwanDailyWeeklyInputs.stock,calendar:taiwanDailyWeeklyInputs.calendar,
  }
  const fixture=equityCaptureEvidence(report,inputs,'native',{exactSource:true})
  if(!fixture||fixture.captures.length!==2||report.cases?.length!==2||
    fixture.diagnostics.length!==7||report.diagnostics?.length!==7)return false
  const market=report.market, history=market?.history
  if(market?.symbol!==fixture.symbol||market.timeframe!==fixture.timeframe||market.range?.join()!==fixture.inputRange.join()||
    history?.file!=='pine-tv-taiwan-halts-20261124-2330-1D-v6.csv.gz'||
    history.csv_sha256!=='94899e45ab06fff5030fbe4c0a300b7631d416f35fdbbb7867437ca0eb06fb4f'||history.rows!==454)return false
  const quotes=new URL('../testdata/'+history.file,parityDirectory)
  if(!existsSync(quotes)||sha256(gunzipSync(readFileSync(quotes)))!==history.csv_sha256)return false
  const origin=7396
  for(const spec of fixture.captures){
    const row=report.cases.find(item=>item.id===spec.id), program=fixture.programs[spec.program], names=program.columns
    if(row?.version!==spec.version||row.source_sha256!==program.sha256||row.status!=='model'||
      row.bars!==297||row.origin!==origin||row.unpaired?.join()!=='1795395600000,1795482000000,1795568400000'||
      Object.keys(row.checks??{}).length!==names.length||row.totals?.compared!==names.length*297||
      row.totals.missing!==0||row.totals.differences!==0)return false
    if(!names.every(name=>{const check=row.checks[name];return check?.compared===297&&
      check.missing===0&&check.differences===0&&check.maxError===0}))return false
  }
  for(const spec of fixture.diagnostics){
    const row=report.diagnostics.find(item=>item.id===spec.id)
    const frames=[...spec.dialogBody.matchAll(/ at\s+([#\w]+)\s*\(\s*\)\s*:\s*(\d+)/g)]
      .map(([,name,line])=>({name,line:Number(line)}))
    const body=spec.dialogBody.split(/ at\s+/)[0].replace(/^Error on bar \d+: /,'')
    if(!row?.matched||row.status!=='diagnostic'||row.phase!=='runtime'||row.version!==spec.version||
      row.source_sha256!==fixture.programs[spec.program].sha256||row.native?.code!=='RE10119'||row.actual?.code!=='RE10119'||
      row.native.bar!==spec.nativeBar||row.actual.bar!==spec.nativeBar-origin||row.native.time!==spec.time||
      row.actual.time!==spec.time||row.native.message!==body||row.actual.message!==body||
      row.actual.line!==(frames[0]?.line??null)||
      JSON.stringify(row.native.frames)!==JSON.stringify(frames)||JSON.stringify(row.actual.frames)!==JSON.stringify(frames))return false
  }
  const summary=report.summary
  return summary?.cases===2&&summary.inputBars===454&&summary.diagnostics===7&&
    summary.values?.compared===3267&&summary.values.missing===0&&summary.values.differences===0
}

function taiwanTableEvidence(hash) {
  const file=new URL('pine-taiwan-tables.json',parityDirectory)
  const manifest='pine-tv-taiwan-tables-20261126.json'
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!report.passed||report.fixture!==manifest||report.method!=='stock-table-drawing-and-diagnostic-replay'||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash)return false
  const fixture=equityCaptureEvidence(report,{
    native:['testdata/'+manifest,'a354cc132e8652c8d2406bc507b9ab22ac90f3a18dd1301c69e2fa086322ad39'],
    halts:taiwanDailyWeeklyInputs.halts,stock:taiwanDailyWeeklyInputs.stock,calendar:taiwanDailyWeeklyInputs.calendar,
  },'native',{exactSource:true})
  if(!fixture||fixture.captures.length!==6||report.cases?.length!==6||
    fixture.diagnostics.length!==5||report.diagnostics?.length!==5||
    report.targetTime!==fixture.targetTime||report.nativeIndexOffset!==7396)return false
  const market=report.market, history=market?.history
  if(market?.symbol!==fixture.symbol||market.timeframe!==fixture.timeframe||market.range?.join()!==fixture.inputRange.join()||
    history?.file!=='pine-tv-taiwan-halts-20261124-2330-1D-v6.csv.gz'||
    history.csv_sha256!=='94899e45ab06fff5030fbe4c0a300b7631d416f35fdbbb7867437ca0eb06fb4f'||history.rows!==454)return false
  const quotes=new URL('../testdata/'+history.file,parityDirectory)
  if(!existsSync(quotes)||sha256(gunzipSync(readFileSync(quotes)))!==history.csv_sha256)return false
  const layoutCounts={'v4-clear':16,v5:16,v6:16,'v6-lifecycle':1,'v6-merge-overlap':3,'v4-style-single':6}
  for(const spec of fixture.captures){
    const image=new URL('../testdata/'+spec.image.file,parityDirectory)
    if(!existsSync(image)||sha256(readFileSync(image))!==spec.image.sha256)return false
    const row=report.cases.find(item=>item.id===spec.id), program=fixture.programs[spec.program]
    const columns=program.columns, visible=layoutCounts[spec.id], missing=spec.id==='v6-lifecycle'?592:0
    if(row?.version!==spec.version||row.source_sha256!==program.sha256||row.status!=='model'||
      row.bars!==297||row.unpaired?.join()!=='1795395600000,1795482000000,1795568400000'||
      Object.keys(row.checks??{}).length!==columns.length||row.totals?.compared!==columns.length*297||
      row.totals?.differences!==0||row.totals.missing!==missing||
      row.layout?.nativeImage!==spec.image.file||row.layout?.compared!==visible||row.layout.differences!==0||
      Object.keys(row.layout.checks??{}).length!==visible)return false
    if(!columns.every(name=>{const check=row.checks[name];return check?.compared===297&&
      check.differences===0&&check.maxError===0})||Object.values(row.checks).reduce((sum,check)=>sum+check.missing,0)!==missing||
      !Object.values(row.layout.checks).every(check=>check.matched&&JSON.stringify(check.actual)===JSON.stringify(check.expected)))return false
  }
  for(const spec of fixture.diagnostics){
    const row=report.diagnostics.find(item=>item.id===spec.id), code=spec.code??null, time=spec.time??null
    if(!row?.matched||row.status!=='diagnostic'||row.phase!==spec.phase||row.version!==spec.version||
      row.source_sha256!==fixture.programs[spec.program].sha256||row.native?.bar!==(spec.nativeBar??null)||
      row.actual?.bar!==(spec.nativeBar===undefined?null:spec.nativeBar-report.nativeIndexOffset))return false
    if(![row.native,row.actual].every(result=>result.code===code&&result.time===time&&result.message===spec.message&&
      result.line===spec.line&&result.column===spec.column))return false
  }
  const summary=report.summary
  return summary?.cases===6&&summary.inputBars===454&&summary.diagnostics===5&&summary.layout?.compared===58&&
    summary.layout.differences===0&&summary.values?.compared===8019&&summary.values.missing===592&&summary.values.differences===0
}

function taiwanVisualReplay(hash,name,method,fixtureHash,version) {
  const file=new URL(`pine-taiwan-${name}.json`,parityDirectory)
  const manifest=`pine-tv-taiwan-${name}-20261126.json`
  if(!existsSync(file))return
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!version&&!report.verifiedSubset||report.fixture!==manifest||report.method!==method||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash)return
  const inputs={native:['testdata/'+manifest,fixtureHash],
    halts:taiwanDailyWeeklyInputs.halts,stock:taiwanDailyWeeklyInputs.stock,calendar:taiwanDailyWeeklyInputs.calendar}
  for(const [key,[path,digest]] of Object.entries(inputs)){
    const source=new URL('../'+path,parityDirectory)
    if(report.inputs?.[key]!==digest||!existsSync(source)||sha256(readFileSync(source))!==digest)return
  }
  const fixture=JSON.parse(readFileSync(new URL('../testdata/'+manifest,parityDirectory),'utf8'))
  if(report.market?.symbol!==fixture.symbol||report.market.timeframe!==fixture.timeframe||report.market.first!==1756429200000||
    report.market.last!==1795395600000)return
  const history=report.market.history
  if(history?.file!=='pine-tv-taiwan-halts-20261124-2330-1D-v6.csv.gz'||
    history.csv_sha256!=='94899e45ab06fff5030fbe4c0a300b7631d416f35fdbbb7867437ca0eb06fb4f')return
  const quotes=new URL('../testdata/'+history.file,parityDirectory)
  if(!existsSync(quotes)||sha256(gunzipSync(readFileSync(quotes)))!==history.csv_sha256)return
  for(const spec of [...fixture.cases,...(fixture.editor_observations??[])]){
    if(version&&spec.version!==version)continue
    const source=new URL('../testdata/'+spec.source,parityDirectory)
    if(!existsSync(source)||sha256(readFileSync(source))!==spec.source_sha256)return
    if(spec.capture){
      const capture=new URL('../testdata/'+spec.capture.file,parityDirectory)
      if(!existsSync(capture)||sha256(gunzipSync(readFileSync(capture)))!==spec.capture.csv_sha256)return
    }
  }
  return {report,fixture}
}

function verifiedTaiwanPlotValues(row,columns) {
  return row.status==='model'&&row.prepared&&row.rendered&&row.bars===298&&
    row.exclusions?.map(item=>item.time).join()==='1795482000000,1795568400000'&&
    row.checks?.length===columns.length&&row.totals?.compared===298*columns.length&&row.totals.differences===0&&
    row.totals.missing===0&&columns.every((name,index)=>{
      const check=row.checks[index]
      return check.column===name&&check.compared===298&&check.differences===0&&check.missing===0&&check.maxError===0
    })
}

function taiwanPlotBudgetEvidence(hash,{complete=false,version}={}) {
  const receipt=taiwanVisualReplay(hash,'plot-budget','stock-plot-limit-and-chart-replay',
    '9e325b068b5f6cf0244b259db2c230e12b0debeb380122e2fd263e2d6c0aa0af',version)
  if(!receipt)return false
  const {report,fixture}=receipt
  const selected=rows=>(rows??[]).filter(row=>!version||row.version===version)
  const expected=selected(fixture.cases), observations=selected(fixture.editor_observations)
  if(!expected.length||fixture.columns.length!==64||selected(report.cases).length!==expected.filter(s=>!s.diagnostic).length||
    selected(report.diagnostics).length!==expected.filter(s=>s.diagnostic).length||
    JSON.stringify(selected(report.editorObservations))!==JSON.stringify(observations)||
    selected(report.compilationObservations).length!==observations.length)return false
  let compileMatches=0
  for(const spec of observations){
    const row=report.compilationObservations.find(item=>item.id===spec.id)
    const native=spec.chart_diagnostic
    if(!row||row.source_sha256!==spec.source_sha256||row.version!==spec.version||row.declaration!==spec.declaration||
      JSON.stringify(row.native)!==JSON.stringify(native))return false
    const matched=row.status==='diagnostic'&&!row.prepared&&!row.rendered&&row.phase===native.phase&&
      Boolean(row.message?.endsWith(native.message))&&row.reads?.length===0
    if(row.matched!==matched)return false
    compileMatches+=Number(matched)
  }
  const compiled=compileMatches===observations.length
  if(!version&&report.passed!==compiled||complete&&!compiled)return false
  for(const spec of expected){
    const row=(spec.diagnostic?report.diagnostics:report.cases).find(item=>item.id===spec.id)
    if(!row?.prepared||row.source_sha256!==spec.source_sha256||row.version!==spec.version||row.declaration!==spec.declaration||
      row.reads?.length!==0)return false
    if(spec.diagnostic){
      const {code,message,phase}=spec.diagnostic
      if(row.status!=='diagnostic'||row.rendered||!row.matched||row.phase!==phase||row.message!==code+' · '+message||
        row.native?.code!==code||row.native.count!==spec.plotCount||row.native.message!==message)return false
      continue
    }
    if(!verifiedTaiwanPlotValues(row,fixture.columns))return false
  }
  if(version)return true
  const {bars,cases,diagnostics,matchedDiagnostics,values}=report.summary??{}
  return bars===298&&cases===16&&diagnostics===27&&matchedDiagnostics===27&&values?.compared===305152&&
    report.summary.compilationObservations===2&&report.summary.matchedCompilationObservations===compileMatches&&
    values.differences===0&&values.missing===0
}

function taiwanStringEvidence(hash) {
  const file=new URL('pine-taiwan-strings.json',parityDirectory)
  const name='pine-tv-taiwan-strings-20261126.json'
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash||report.fixture!==name||report.passed!==true)return false
  const fixture=taiwanSiteReplayFixture(report,'pine-tv-taiwan-zigzag-20261125.json','c63d65f68ca4ea663d026ab1f42254d491117feaf54f428cfc5ddbe0cd5fa94b',{
    strings:['testdata/'+name,'02034902669226310daaec9a0a68f9882113c192798641fe14498064b6924387'],
  },'strings')
  if(fixture?.captures.length!==10||fixture.diagnostics.length!==7||report.cases?.length!==10||
     report.diagnostics?.length!==7||report.symbol!==fixture.symbol||
     report.inputs.period_daily_api!=='814d88ca5ac0db8eafd5d82d90fe79090b2941be3770f8c145ee11ba30ab427e'||
     report.inputs.minute_api!=='5bbe8f89a1a0ad0092f7b4fe5d99fff4255d7277f4dfccf71c270134a6c8e847')return false
  for(const [i,spec] of fixture.captures.entries()){
    const row=report.cases[i], fields=spec.mode==='logs'?spec.fields:spec.plots
    if(['id','version','timeframe','mode','first','last','bars','csv_sha256'].some(key=>row[key]!==spec[key])||
       row.source_sha256!==fixture.sources[spec.id].sha256||row.status!=='model'||row.prepared!==true||row.rendered!==true||
       row.inputs?.length!==0||row.compared!==spec.bars*fields.length||row.differences!==0||
       Object.keys(row.checks??{}).length!==fields.length||
       fields.some(field=>row.checks[field]?.compared!==spec.bars||row.checks[field].differences!==0))return false
    if(spec.mode==='logs'&&(row.logInputDifferences?.length!==0||row.extraLogTimes?.length!==0))return false
  }
  for(const [i,spec] of fixture.diagnostics.entries()){
    const row=report.diagnostics[i]
    if(row.id!==spec.id||row.version!==spec.version||row.source_sha256!==fixture.sources[spec.id].sha256||
       row.status!=='diagnostic'||row.matched!==true||
       ['phase','code','line','column','message'].some(key=>row.native?.[key]!==spec[key]||row.actual?.[key]!==spec[key])||
       (spec.phase==='runtime'&&(row.actual.time!==spec.time||row.native.nativeBar!==spec.nativeBar||
         row.native.stack?.join()!==spec.stack?.join())))return false
  }
  const {totals,baseline}=report
  return totals?.cases===10&&totals.bars===140&&totals.strings===1960&&totals.plots===602&&totals.inputDifferences===0&&
    totals.differences===0&&totals.diagnostics===7&&totals.matchedDiagnostics===7&&baseline?.totals?.differences===266&&
    baseline.totals.strings===1960&&baseline.totals.plots===252&&baseline.totals.matchedDiagnostics===0
}

function taiwanLegacyColorEvidence(hash) {
  const receipt=taiwanVisualReplay(hash,'legacy-colors','stock-legacy-plot-color-compilation-and-chart-replay',
    '7b499030d07c1b8b064a8f6ffa8e4621949ef22dff41a8b405f50b34befa335e')
  if(!receipt)return false
  const {report,fixture}=receipt
  if(!report.passed||fixture.cases.length!==70||report.cases?.length!==20||report.diagnostics?.length!==50)return false
  for(const spec of fixture.cases){
    const row=(spec.capture?report.cases:report.diagnostics).find(item=>item.id===spec.id)
    if(!row||row.source_sha256!==spec.source_sha256||row.version!==spec.version||row.declaration!==spec.declaration||
      row.reads?.length!==0)return false
    if(spec.capture){
      if(!verifiedTaiwanPlotValues(row,spec.columns))return false
    }else{
      const diagnostic=spec.diagnostic?{...spec.diagnostic,count:spec.plotCount}:spec.chart_diagnostic
      if(!row.matched||row.status!=='diagnostic'||row.rendered||row.phase!==diagnostic.phase||
        row.prepared!==(diagnostic.phase==='runtime')||JSON.stringify(row.native)!==JSON.stringify(diagnostic))return false
      if(diagnostic.code?row.message!==diagnostic.code+' · '+diagnostic.message:!row.message?.endsWith(diagnostic.message))return false
    }
  }
  const {bars,cases,values,diagnostics,matched,matchedPlotDiagnostics}=report.summary??{}
  return bars===298&&cases===20&&values?.compared===6854&&values.differences===0&&values.missing===0&&
    diagnostics===50&&matched===50&&matchedPlotDiagnostics===25
}

const colorValuesCompared = (value,count) => value?.compared===count && value.missing===0 && value.differences===0

function verifiedTaiwanColorReplay(hash,name,fixtureHash,baselineHash,cases,values) {
  const file = new URL('pine-taiwan-'+name+'.json',parityDirectory)
  if (!existsSync(file)) return
  const report = JSON.parse(readFileSync(file,'utf8'))
  const manifest = 'pine-tv-taiwan-'+name+'-20261126.json'
  if (!/^[a-f0-9]{64}$/.test(report.runtime_sha256) || hash&&hash!==report.runtime_sha256 || report.fixture!==manifest) return
  const fixture = equityCaptureEvidence(report,{
    fixture:['testdata/'+manifest,fixtureHash],
    halts:['testdata/pine-tv-taiwan-halts-20261124.json','44a3a3df804137e07fcbdf0a89a787ebe1ff7f8210a54aea1d3888ab9b64f81d'],
    stock:['testdata/pine-site-taiwan-corporate-calendar-20261124.json.gz','413f3e7193fd7fdfb24072b5247852a79c7e12844afa30a6b6da5c35fa998316'],
    calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
  },'fixture',{exactSource:true})
  if (!fixture || report.symbol!==fixture.symbol || report.timeframe!==fixture.timeframe || fixture.captures.length!==cases ||
      report.cases?.length!==cases || !colorValuesCompared(report.summary?.nativeAndSite,values)) return
  const baselineFile = new URL('../testdata/pine-site-taiwan-'+name+'-20261126-before.json',parityDirectory)
  if (!existsSync(baselineFile)) return
  const bytes = readFileSync(baselineFile)
  if (sha256(bytes)!==baselineHash || report.baseline?.sha256!==baselineHash) return
  const before = JSON.parse(bytes)
  if (report.baseline.runtime_sha256!==before.runtime_sha256 || JSON.stringify(report.inputs)!==JSON.stringify(before.inputs) ||
      JSON.stringify(report.baseline.summary)!==JSON.stringify(before.summary)) return
  for (const spec of fixture.captures) {
    const row = report.cases.find(row=>row.id===spec.id)
    if (row?.version!==spec.version || row.status!=='model' || row.bars!==297 || row.excluded?.length!==3 ||
        row.source_sha256!==fixture.sources[spec.source].sha256 || row.csv_sha256!==spec.csv_sha256 ||
        !colorValuesCompared(row.totals,spec.columns.length*297) ||
        !spec.columns.every(name=>colorValuesCompared(row.checks?.[name],297))) return
  }
  return {fixture,report}
}

function taiwanColorSeriesEvidence(hash) {
  const replay = verifiedTaiwanColorReplay(hash,'color-series','0ac1cad034f17887c6ee78b8a701a8fe79c54f1435714b8bf264e402d03663fb',
    '5de7c42d793921257ac591c7af47b8126b06b336b573086093ab657c1985da4e',19,90288)
  if (!replay) return false
  const {fixture,report} = replay
  if (!report.cases.filter(row=>/^v[456]$/.test(row.id)).every(row=>colorValuesCompared(row.color,297))) return false
  const display = report.cases.find(row=>row.id==='v4-display')?.display
  if (!display?.TWCD_all?.matched || !display?.TWCD_none?.matched) return false
  const {diagnostics,summary} = report, diagnostic = diagnostics?.[0], native = fixture.diagnostics[0]
  return diagnostics?.length===1 && diagnostic?.matched===true && diagnostic.status==='diagnostic' &&
    diagnostic.source_sha256===fixture.sources[native.source].sha256 && JSON.stringify(diagnostic.native)===JSON.stringify(native) &&
    diagnostic.message?.startsWith('第 24 行，第 1 欄：') && diagnostic.message.includes(native.message) &&
    colorValuesCompared(summary?.plotColors,891) && summary.display===2 && summary.diagnostics===1
}

function taiwanColorCallEvidence(hash) {
  const replay = verifiedTaiwanColorReplay(hash,'color-calls','233d8d9dc1ff17bf755bcb88b8550de01b19dc4520344a7accfcbfc3f9d26f22',
    '821e1c58ffa086691102946e0d69aec6eb2bd819879037669216b9ee39e79ff1',6,51678)
  if (!replay) return false
  const {fixture,report} = replay
  const native = fixture.diagnostics[0], diagnostic = report.diagnostics?.[0]
  return report.baseline.summary.nativeAndSite.differences===27321 && report.diagnostics?.length===1 &&
    report.summary.diagnostics===1 && diagnostic?.matched===true && diagnostic.status==='diagnostic' &&
    diagnostic.source_sha256===fixture.sources[native.source].sha256 && JSON.stringify(diagnostic.native)===JSON.stringify(native)
}

function taiwanLogEvidence(hash,{kind,manifestHash,baselineHash,baselineDifferences}) {
  const file=new URL(`pine-taiwan-${kind}.json`,parityDirectory)
  const baselineFile=new URL(`../testdata/pine-site-taiwan-${kind}-20261126-before.json`,parityDirectory)
  const manifest=`pine-tv-taiwan-${kind}-20261126.json`
  if(!existsSync(file)||!existsSync(baselineFile))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!report.passed||report.fixture!==manifest||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||
    hash&&hash!==report.runtime_sha256||report.symbol!=='TWSE_DLY:2330'||report.timeframe!=='1D')return false
  const fixture=equityCaptureEvidence(report,{
    fixture:['testdata/'+manifest,manifestHash],
    halts:['testdata/pine-tv-taiwan-halts-20261124.json','44a3a3df804137e07fcbdf0a89a787ebe1ff7f8210a54aea1d3888ab9b64f81d'],
    stock:['testdata/pine-site-taiwan-corporate-calendar-20261124.json.gz','413f3e7193fd7fdfb24072b5247852a79c7e12844afa30a6b6da5c35fa998316'],
    calendar:['testdata/pine-site-calendar-multiples-20261124.json','2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
  },'fixture',{exactSource:true})
  if(!fixture||report.cases?.length!==fixture.captures.length||report.diagnostics?.length!==fixture.diagnostics.length)return false
  const bytes=readFileSync(baselineFile), before=JSON.parse(bytes)
  if(sha256(bytes)!==baselineHash||report.baseline?.sha256!==baselineHash||report.baseline.runtime_sha256!==before.runtime_sha256||
    JSON.stringify(report.inputs)!==JSON.stringify(before.inputs)||JSON.stringify(report.baseline.summary)!==JSON.stringify(before.summary)||
    before.summary.differences!==baselineDifferences||before.summary.matched!==0)return false
  for(const spec of fixture.captures){
    const row=report.cases.find(entry=>entry.id===spec.id), values=spec.fields.length*spec.bars
    if(!row||row.version!==spec.version||row.status!=='model'||!row.prepared||!row.rendered||!row.quoteMatch||
      row.source_sha256!==fixture.sources[spec.source].sha256||row.csv_sha256!==spec.csv_sha256||row.bars!==spec.bars||
      row.compared!==values||row.valueCount!==values||row.extraValues!==0||row.differences!==0||
      !spec.fields.every(field=>row.fields[field]?.compared===spec.bars&&row.fields[field].differences===0))return false
  }
  for(const spec of fixture.diagnostics){
    const row=report.diagnostics.find(entry=>entry.id===spec.id)
    if(!row?.matched||row.status!=='diagnostic'||row.phase!=='compile'||row.source_sha256!==fixture.sources[spec.source].sha256||
      JSON.stringify(row.native)!==JSON.stringify(spec)||JSON.stringify(row.actual)!==JSON.stringify(spec.entries))return false
  }
  const bars=fixture.captures.reduce((sum,spec)=>sum+spec.bars,0)
  const compared=fixture.captures.reduce((sum,spec)=>sum+spec.fields.length*spec.bars,0)
  const entries=fixture.diagnostics.reduce((sum,spec)=>sum+spec.entries.length,0)
  return report.summary?.bars===bars&&report.summary.compared===compared&&report.summary.differences===0&&
    report.summary.quotes===fixture.captures.length&&report.summary.diagnostics===fixture.diagnostics.length&&
    report.summary.entries===entries&&report.summary.matchedEntries===entries&&report.summary.matched===fixture.diagnostics.length
}

function taiwanLoopDataEvidence(hash) {
  const file = new URL('pine-taiwan-loop-data.json', parityDirectory)
  if (!existsSync(file)) return false
  const report = JSON.parse(readFileSync(file, 'utf8'))
  const manifest = 'pine-tv-taiwan-loop-data-20261126.json'
  if (report.fixture !== manifest || report.symbol !== 'TWSE_DLY:2330' || report.timeframe !== '1D' ||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256) || hash && hash !== report.runtime_sha256) return false
  const fixture = equityCaptureEvidence(report, {
    fixture: ['testdata/' + manifest, '8bb3640edd9ec5dd37dccafc24c33a32a2e25b7bc8a8efd678ea98343316bdb7'],
    calendar: ['testdata/pine-site-calendar-multiples-20261124.json', '2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
    minuteFixture: ['testdata/pine-tv-taiwan-lower-timeframes-20261124.json', '8f29a7ad78c7de11098075dbe0dc41fca7ad9423b0cfce1dfd7ed814b4d7ea39'],
    periodDaily: ['testdata/pine-site-taiwan-period-volume-20261125.json', 'a2a8aa9b0d4c270da21719b0c51b621b6cee90f40000454c50137490533c7fd3'],
    site: ['testdata/pine-site-taiwan-lower-timeframes-20261124.json.gz', 'bbe6e98fd6486c1d993c61454be31eceb081baa5509de5ccf6df45cb1ab35cd5'],
    daily: ['testdata/pine-site-taiwan-self-actions-20261124.json.gz', '57dc1f0f0d99172a434c470eeaae566258e07e94173ee77becf26055779f7b81'],
  }, 'fixture', { exactSource: true })
  if (!fixture || report.cases?.length !== 8 || fixture.captures.length !== 8 ||
    report.inputs.period_daily_api !== '814d88ca5ac0db8eafd5d82d90fe79090b2941be3770f8c145ee11ba30ab427e' ||
    report.inputs.minute_api !== '5bbe8f89a1a0ad0092f7b4fe5d99fff4255d7277f4dfccf71c270134a6c8e847') return false
  const compared = (check, count, differences = 0) => check?.compared === count && check.differences === differences
  for (const spec of fixture.captures) {
    const row = report.cases.find(entry => entry.id === spec.id)
    if (row?.version !== spec.version || row.bars !== spec.bars || row.csv_sha256 !== spec.csv_sha256 ||
      row.source_sha256 !== fixture.sources[spec.source].sha256 ||
      row.exportedLogs !== spec.logs || row.nativeLogs !== spec.unique) return false
    const fields = spec.fields.filter(field => !Object.hasOwn(fixture.sourcesOfQuotes, field))
    const count = fields.length * spec.bars
    for (const lane of [row.native, row.site]) {
      if (lane?.status !== 'model' || !lane.prepared || !lane.rendered || lane.parseError ||
        lane.logCount !== spec.unique || !compared(lane.plots, spec.bars) ||
        !compared(lane.alignment?.order, spec.unique) || !compared(lane.alignment?.['chart.time'], spec.bars)) return false
    }
    if (!compared(row.native.totals, count) || !fields.every(field => compared(row.native.values[field], spec.bars))) return false
    if (/^v[56]-intrabars$/.test(spec.id)) {
      if (!compared(row.site.sameInput, 0) || !compared(row.site.totals, count, 13) ||
        row.differentQuotes?.filter(bar => bar.site === null && bar.source === 'peer-intrabar-input').length !== 1 ||
        row.sources?.differences !== 114) return false
      continue
    }
    if (row.sources?.differences !== 0 || row.differentQuotes?.length !== 0 || !compared(row.site.sameInput, count) ||
      !compared(row.site.totals, count) || !Object.values(row.site.alignment).every(field => field.differences === 0) ||
      !fields.every(field => row.site.values[field]?.sameInput && compared(row.site.values[field], spec.bars))) return false
  }
  return report.passed === false && report.summary?.bars === 64 && compared(report.summary.native, 228) &&
    compared(report.summary.sameInput, 174) && report.summary.sameInput.missing === 4 && compared(report.summary.site, 228, 26)
}

function taiwanSourceLinesEvidence(hash) {
  const file = new URL('pine-taiwan-source-lines.json', parityDirectory)
  const baseline = new URL('../testdata/pine-site-taiwan-source-lines-20261126-before.json', parityDirectory)
  if (!existsSync(file) || !existsSync(baseline)) return false
  const report = JSON.parse(readFileSync(file, 'utf8'))
  const manifest = 'pine-tv-taiwan-source-lines-20261126.json'
  if (!report.verifiedSubset || report.fixture !== manifest || report.symbol !== 'TWSE_DLY:2330' || report.timeframe !== '1D' ||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256) || hash && hash !== report.runtime_sha256) return false
  const fixture = equityCaptureEvidence(report, {
    native: ['testdata/' + manifest, '9e848551212f1bd14c46bc966dc5dd5bf774640923959c1de97d7e1e2b6c2a37'],
    calendar: ['testdata/pine-site-calendar-multiples-20261124.json', '2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
    minutes: ['testdata/pine-tv-taiwan-lower-timeframes-20261124.json', '8f29a7ad78c7de11098075dbe0dc41fca7ad9423b0cfce1dfd7ed814b4d7ea39'],
    periodDaily: ['testdata/pine-site-taiwan-period-volume-20261125.json', 'a2a8aa9b0d4c270da21719b0c51b621b6cee90f40000454c50137490533c7fd3'],
    site: ['testdata/pine-site-taiwan-lower-timeframes-20261124.json.gz', 'bbe6e98fd6486c1d993c61454be31eceb081baa5509de5ccf6df45cb1ab35cd5'],
    daily: ['testdata/pine-site-taiwan-self-actions-20261124.json.gz', '57dc1f0f0d99172a434c470eeaae566258e07e94173ee77becf26055779f7b81'],
    reference: ['testdata/pine-tv-taiwan-collections-20261125.json', 'eb60a51c53b6b450d6e2c0cab209d1d0d7c907a57d8c331233b4bdecb1893e6e'],
    hourReference: ['testdata/pine-tv-taiwan-loop-data-20261126.json', '8bb3640edd9ec5dd37dccafc24c33a32a2e25b7bc8a8efd678ea98343316bdb7'],
  }, 'native', { exactSource: true })
  if (!fixture || report.cases?.length !== 4 || report.diagnostics?.length !== 5 ||
    report.inputs.period_daily_api !== '814d88ca5ac0db8eafd5d82d90fe79090b2941be3770f8c145ee11ba30ab427e' ||
    report.inputs.minute_api !== '5bbe8f89a1a0ad0092f7b4fe5d99fff4255d7277f4dfccf71c270134a6c8e847') return false
  const hour = new URL('../testdata/pine-tv-taiwan-loop-data-20261126-v6-self-intrabars.csv.gz', parityDirectory)
  if (!existsSync(hour) || report.inputs.hourQuotes !== 'a181008423a80f5b3f2352671a15452cbb8bf92cbc06ba54020ba92b4716319c' ||
    sha256(gunzipSync(readFileSync(hour))) !== report.inputs.hourQuotes) return false
  const archived = readFileSync(baseline), before = JSON.parse(archived)
  const baselineDigest = '6746d012952e682339d09269dc9c9b2a418a90199949d14092b7f5c5351e054b'
  if (sha256(archived) !== baselineDigest || report.baseline?.sha256 !== baselineDigest ||
    report.baseline.runtime_sha256 !== before.runtime_sha256 || JSON.stringify(report.inputs) !== JSON.stringify(before.inputs) ||
    JSON.stringify(report.baseline.summary) !== JSON.stringify(before.summary) || before.summary.values.differences !== 55) return false
  const passed = (check, count) => check?.compared === count && check.differences === 0
  for (const spec of fixture.captures) {
    const row = report.cases.find(capture => capture.id === spec.id)
    if (row?.status !== 'model' || !row.prepared || !row.rendered || row.version !== spec.version || row.bars !== spec.bars ||
      row.warmup !== spec.warmup || row.logs !== spec.logs || row.csv_sha256 !== spec.csv_sha256 ||
      row.source_sha256 !== fixture.sources[spec.source].sha256 || !passed(row.totals?.quotes, spec.bars * 7) ||
      !passed(row.totals?.values, spec.bars * spec.fields.length) || !passed(row.totals?.plots, spec.bars) ||
      !passed(row.totals?.order, spec.bars)) return false
    if (spec.tag === 'SLA' && (!row.reads?.some(([type, symbol, interval]) => type === 'bars' &&
      symbol.includes('TWSE:3321') && interval === '1W') || row.checks.values.dailySide?.missing !== spec.bars ||
      row.checks.values.weeklySide?.missing !== spec.bars)) return false
    if (spec.tag === 'SLM' && (!row.reads?.some(([type, symbol, interval]) => type === 'bars' &&
      symbol.includes('TWSE:2330') && interval === '60') || !passed(row.checks.values.missingSides, spec.bars))) return false
  }
  for (const spec of fixture.diagnostics) {
    const row = report.diagnostics.find(diagnostic => diagnostic.id === spec.id)
    if (row?.status !== 'diagnostic' || !row.rejected || row.source_sha256 !== fixture.sources[spec.source].sha256 ||
      JSON.stringify(spec) !== JSON.stringify(row.native)) return false
    if (spec.version === 5 && (!row.matched || JSON.stringify(row.actual) !== JSON.stringify(spec.entries))) return false
  }
  return report.summary?.bars === 38 && report.summary.secondaryBars === 3 && report.secondary?.length === 3 &&
    report.summary.hourlyBars === 25 && report.hourly?.length === 25 &&
    passed(report.summary.values, 156) && report.summary.values.missing === 22 && passed(report.summary.plots, 38)
}

const legacyValueWhenCaptures = {
  'legacy-type-checks': {
    manifestHash: '52a75eaf98f5a18d26799ec6e3e3cdfb45f1b17bab73c3309f009f205076758f',
    baselineHash: '4b79ecee65a7f7f6db3ab878d39f62356b0a39aefb4b0443220b767fe511d9b7',
    baselineDiagnostics: 0, values: 224, missing: 77, diagnostics: 9,
  },
  'legacy-ranks': {
    manifestHash: 'fb9980cb438b4bfa25858c76171554b8a9f6f6a216b7efda3909fc5ca3cce31e',
    baselineHash: 'ea065e62d41892df4098f7af67007e93269011444d22bbb3fe5e58519e983c8d',
    baselineDiagnostics: 1, values: 126, missing: 42, diagnostics: 11,
  },
}

function taiwanLegacyValueWhenEvidence(hash, name) {
  const reference = legacyValueWhenCaptures[name]
  const file = new URL('pine-taiwan-' + name + '.json', parityDirectory)
  const baseline = new URL('../testdata/pine-site-taiwan-' + name + '-20261126-before.json', parityDirectory)
  if (!existsSync(file) || !existsSync(baseline)) return false
  const report = JSON.parse(readFileSync(file, 'utf8'))
  const manifest = 'pine-tv-taiwan-' + name + '-20261126.json'
  if (!report.observedPassed || report.fixture !== manifest || report.symbol !== 'TWSE_DLY:2330' || report.timeframe !== '1D' ||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256) || hash && hash !== report.runtime_sha256) return false
  const fixture = equityCaptureEvidence(report, {
    native: ['testdata/' + manifest, reference.manifestHash],
    calendar: ['testdata/pine-site-calendar-multiples-20261124.json', '2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5'],
    periodDaily: ['testdata/pine-site-taiwan-period-volume-20261125.json', 'a2a8aa9b0d4c270da21719b0c51b621b6cee90f40000454c50137490533c7fd3'],
  }, 'native', { exactSource: true })
  if (!fixture || report.cases?.length !== fixture.captures.length || report.diagnostics?.length !== fixture.diagnostics.length ||
    report.unavailable?.length !== fixture.unavailable.length ||
    report.inputs.period_daily_api !== '814d88ca5ac0db8eafd5d82d90fe79090b2941be3770f8c145ee11ba30ab427e') return false
  const archived = readFileSync(baseline), before = JSON.parse(archived)
  const { baselineHash } = reference
  if (sha256(archived) !== baselineHash || report.baseline?.sha256 !== baselineHash ||
    report.baseline.runtime_sha256 !== before.runtime_sha256 || JSON.stringify(report.inputs) !== JSON.stringify(before.inputs) ||
    JSON.stringify(report.baseline.summary) !== JSON.stringify(before.summary) || before.summary.matched !== reference.baselineDiagnostics) return false
  const same = (entry, count) => entry?.compared === count && entry.differences === 0
  for (const [i, spec] of fixture.captures.entries()) {
    const row = report.cases[i]
    if (row.id !== spec.id || row.version !== spec.version || row.bars !== 14 || row.status !== 'model' || !row.prepared || !row.rendered ||
      row.source_sha256 !== fixture.sources[spec.id].sha256 || row.csv_sha256 !== spec.csv_sha256 ||
      !same(row.totals, row.bars * spec.names.length) || !spec.names.every(name => same(row.plots?.[name], row.bars)) ||
      !fixture.candle_fields.every(name => same(row.quotes?.[name], row.bars))) return false
    if (spec.parameters && (!row.parameters?.matched || JSON.stringify(row.parameters.expected) !== JSON.stringify(spec.parameters) ||
      JSON.stringify(row.parameters.actual) !== JSON.stringify(spec.parameters))) return false
  }
  for (const [i, spec] of fixture.diagnostics.entries()) {
    const row = report.diagnostics[i], first = row.actual?.[0]
    if (row.id !== spec.id || row.phase !== spec.phase || row.status !== 'diagnostic' || !row.matched ||
      row.source_sha256 !== fixture.sources[spec.id].sha256 || first?.message !== spec.message ||
      spec.phase === 'compile' && (first.line !== spec.line || first.column !== spec.column)) return false
  }
  for (const [i, spec] of fixture.unavailable.entries()) {
    const row = report.unavailable[i]
    if (row.id !== spec.id || row.status !== 'pending' || row.native_status !== spec.native_status || row.message !== spec.message ||
      row.source_sha256 !== fixture.sources[spec.id].sha256) return false
    if (spec.file) {
      const data = new URL('../testdata/' + spec.file, parityDirectory)
      if (!existsSync(data) || sha256(gunzipSync(readFileSync(data))) !== spec.csv_sha256) return false
    }
  }
  const { bars, plots, samples, matched, diagnostics, pending } = report.summary ?? {}
  return bars === 14 && samples === 5 && same(plots, reference.values) && plots.missing === reference.missing &&
    matched === reference.diagnostics && diagnostics === reference.diagnostics && pending === 4
}

const tsmcVerifiedFiscalPeriods=new Set(['TOTAL_REVENUE','PRETAX_INCOME','NET_INCOME'].flatMap(field=>
  ['FY','TTM'].map(period=>field+'/'+period)))
const tsmcFiscalAmountDifferences=new Set(['GROSS_PROFIT/FY','GROSS_PROFIT/TTM','OPER_INCOME/FY','OPER_INCOME/TTM','RETAINED_EARNINGS/FY'])

function tsmcFiscalPeriodsEvidence(hash) {
  const file=new URL('pine-tsmc-fiscal-periods.json',parityDirectory)
  const manifest='pine-tv-tsmc-fiscal-periods-20261126.json'
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8'))
  if(!report.verifiedSubset||report.method!=='stock-fiscal-period-api-and-chart-replay'||report.fixture!==manifest||
    report.cutoff!=='2026-11-24'||report.symbol!=='TWSE_DLY:2330'||report.session!=='regular'||
    !/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&report.runtime_sha256!==hash)return false
  const fixture=equityCaptureEvidence(report,{
    native:['testdata/'+manifest,'708289e88cdc9d25fd5b4fdeb1ce05943bde3bd871e9a2215ad30b6849d1541d'],
    site:['testdata/pine-site-tsmc-fiscal-periods-20261126.json','20e03645a02d1c41e56d0b3f0072988420279019d349f176a378a0650e0dd1e0'],
    filings:['internal/httpapi/pine_tsmc_filings.json','0ea73aeba56d4bc2e60aa9d042b98b8a60208039b3dbeea981a7f0817037a137'],
    eps:['internal/httpapi/pine_tsmc_financial_eps.json','2cc61356b2a487b1ab63e200d5e1b0cd21174031c97d7f2f58f05a0e47bbd944'],
    history:taiwanDailyWeeklyInputs.halts,stock:taiwanDailyWeeklyInputs.stock,calendar:taiwanDailyWeeklyInputs.calendar,
  },'native',{exactSource:true})
  if(!fixture||report.cases?.length!==4||fixture.captures.length!==4||fixture.series.length!==34||
    report.matchedPeriods?.join()!==[...tsmcVerifiedFiscalPeriods].join()||
    report.unresolvedAmounts?.join()!==[...tsmcFiscalAmountDifferences].join())return false
  for(const capture of [fixture.first_bar_capture,fixture.preliminary_capture]){
    const raw=new URL('../testdata/'+capture.file,parityDirectory)
    if(!existsSync(raw)||sha256(gunzipSync(readFileSync(raw)))!==capture.csv_sha256)return false
  }
  const firstBar=report.firstBar, firstSpec=fixture.first_bar_capture
  if(firstBar?.id!==firstSpec.id||firstBar.source_sha256!==fixture.programs[firstSpec.program].sha256||
    firstBar.status!=='model'||firstBar.bars!==58||firstBar.time!==firstSpec.firstCalculatedTime||
    firstBar.first?.FFB_rev_on!==4944817395000||firstBar.first?.FFB_pretax_on!==2036166246000||
    firstBar.first?.FFB_index!==0||firstBar.first?.FFB_first!==1||
    firstBar.second?.FFB_rev_on!==null||firstBar.second?.FFB_pretax_on!==null||
    firstBar.checks?.length!==7||!firstBar.checks.every(check=>check.compared===58&&check.differences===0))return false
  const quarterIndex='pine-tv-tsmc-fiscal-statements-20261124.json', quarterLog='pine-tv-tsmc-fiscal-statements-20261124-hour-v6.csv'
  const quarterManifest=new URL('../testdata/'+quarterIndex,parityDirectory)
  const quarterFile=new URL('../testdata/'+quarterLog,parityDirectory)
  if(report.quarters?.manifest!==quarterIndex||report.quarters.file!==quarterLog||
    !existsSync(quarterManifest)||!existsSync(quarterFile)||
    sha256(readFileSync(quarterManifest))!==report.quarters.manifest_sha256||
    sha256(readFileSync(quarterFile))!==report.quarters.sha256||report.quarters.rows?.length!==11||
    !report.quarters.rows.every(row=>row.matched&&Number.isSafeInteger(row.time)&&Number.isSafeInteger(row.site)))return false
  for(const spec of fixture.captures){
    const row=report.cases.find(item=>item.id===spec.id), bars=spec.timeframe==='1D'?298:57
    if(row?.status!=='model'||row.source_sha256!==fixture.programs[spec.program].sha256||
      row.version!==spec.version||row.timeframe!==spec.timeframe||row.bars!==bars||row.checks?.length!==36||
      row.exclusions?.length!==spec.rows-bars||row.reads?.length!==17||
      !row.reads.every(read=>read.join('|')==='events|financial|'+fixture.symbol))return false
    for(const [index,{column,field,period}] of fixture.series.entries()){
      const check=row.checks[index], verified=period==='FH'||tsmcVerifiedFiscalPeriods.has(field+'/'+period)
      if(check.column!==column||check.replayDifferences!==0||check.unavailable!==0||check.extraSiteValue!==0||
        check.matched+check.differentAmount!==bars||verified&&check.matched!==bars||period==='FH'&&check.missing!==bars)return false
    }
    if(!row.checks.slice(34).every(check=>check.matched===bars&&check.replayDifferences===0))return false
  }
  return report.totals?.matched===29442&&report.totals.differentAmount===4794&&report.totals.replayDifferences===0&&
    report.updates?.['1D']?.length===31&&report.updates['1D'].filter(row=>row.sameAmount).length===18&&
    report.missingIntradayCandleAtUpdates?.length===5&&report.missingIntradayCandleAtUpdates.every(row=>row.bar===1790740800000)
}

function taiwanVolumePeriodsEvidence(hash) {
  const file=new URL('pine-taiwan-volume-periods.json',parityDirectory)
  if(!existsSync(file))return false
  const report=JSON.parse(readFileSync(file,'utf8')), manifest='pine-tv-taiwan-volume-periods-20261125.json'
  if(!report.passed||!/^[a-f0-9]{64}$/.test(report.runtime_sha256)||hash&&hash!==report.runtime_sha256||
    report.fixture!==manifest)return false
  const inputs={
    native:['testdata/'+manifest,'f87e611efb3238c8656a11044d5415e185cd997a86295f0d16955d4bd0256a54'],
    site:['testdata/pine-site-taiwan-volume-periods-20261125.json.gz','1d38204c405f66584e5f47e5a303df352c5503669f8ff565504e39bcf4dcdff6'],
    nativeHistory:['testdata/pine-tv-taiwan-weekly-monthly-20261124.json','8dde313d4415bd7d573c0e5e28714383dbf04b035e192085a2c968822dab22fa'],
  }
  const fixture=equityCaptureEvidence(report,inputs,'native',{exactSource:true})
  if(!fixture||report.cases?.length!==8||report.rejections?.length!==3)return false
  const prior=JSON.parse(readFileSync(new URL('../'+inputs.nativeHistory[0],parityDirectory),'utf8'))
  for(const [symbol,frame] of [[fixture.symbol,'1W'],[fixture.symbol,'1M'],[fixture.requestedSymbol,'1M']]){
    const history=prior.captures.find(row=>row.symbol===symbol&&row.timeframe===frame&&row.version===6)
    const capture=new URL('../testdata/'+history.file,parityDirectory)
    if(!existsSync(capture)||sha256(gunzipSync(readFileSync(capture)))!==history.csv_sha256)return false
  }
  const chartChecks='time closeTime open high low close volume'.split(' ').map(field=>'log.'+field)
  let compared=0
  for(const [i,spec] of fixture.captures.entries()){
    const row=report.cases[i], legacy=spec.format==='data-window'
    if(row.id!==spec.id||row.version!==spec.version||row.source_sha256!==fixture.sources[spec.program].sha256||
      row.timeframe!==spec.timeframe||row.status!=='model'||row.prepared!==true||row.comparedBars!==spec.rows||
      row.historyBars!==(spec.timeframe==='1W'?259:59))return false
    if(!legacy&&!(row.reads??[]).some(([kind,symbol,frame])=>kind==='bars'&&symbol===fixture.requestedSymbol&&frame==='1M'))
      return false
    const names=legacy?spec.fields.map(field=>'plot.'+field):
      ['log.present',...chartChecks,...spec.fields.map(field=>'value.'+field),...spec.requested.map(field=>'request.'+field),'plot.fixed']
    if(Object.keys(row.checks??{}).length!==names.length||names.some(name=>{
      const check=row.checks[name]
      return check?.compared!==spec.rows||check.missing!==0||check.differences!==0
    }))return false
    const count=spec.rows*names.length
    if(row.totals?.compared!==count||row.totals.missing!==0||row.totals.differences!==0)return false
    compared+=count
  }
  for(const [i,spec] of fixture.diagnostics.entries()){
    const row=report.rejections[i]
    if(row.id!==spec.id||row.version!==spec.version||row.message!==spec.message||row.line!==spec.line||row.column!==spec.column||
      row.source_sha256!==fixture.sources[spec.id].sha256||row.status!=='diagnostic'||
      row.rendered!==false||row.prepared!==false||row.sameRejection!==true)return false
  }
  const summary=report.summary
  return compared===2008&&summary?.compared===compared&&summary.missing===0&&summary.differences===0&&
    summary.captures===8&&summary.matched===8&&summary.rejected===3&&
    JSON.stringify(summary.inputs)==='{"TWSE_DLY:2330/1W":259,"TWSE_DLY:2330/1M":59,"TPEX:6488/1M":59}'
}

export function coverageRows(hash,{taiwanStocks=false,rendererHash=undefined,allVersions=false,
  version:requestedVersion=taiwanStocks&&!allVersions?taiwanPineReleaseScope.version:undefined}={}) {
  const taiwanV6=taiwanStocks && requestedVersion===6
  const file=new URL('pine-language-parity.json',parityDirectory)
  const logs=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):undefined
  const language=languageCapture(logs,6,hash)
  const matrixDefaultsMatched=matrixDefaultsEvidence(logs,hash)
  const unusedArrayReadMatched=unusedArrayReadEvidence(logs,hash)
  const taFile=new URL('pine-ta-parity.json',parityDirectory)
  const ta=existsSync(taFile)?JSON.parse(readFileSync(taFile,'utf8')):undefined
  const drawingFile=new URL('pine-drawing-limits.json',parityDirectory)
  const drawing=!taiwanV6&&existsSync(drawingFile)?JSON.parse(readFileSync(drawingFile,'utf8')):undefined
  let drawingMatched=false
  if(drawing?.passed && (!hash||drawing.runtime_sha256===hash)){
    assertParityReport('drawing-limits',drawing,hash??drawing.runtime_sha256)
    drawingMatched=true
  }
  const taScripts=new Map()
  if(ta?.runtime_sha256 && (!hash || ta.runtime_sha256===hash)){
    for(const c of ta.captures??[]){
      const fields=Object.values(c.checks??{})
      if(c.status!=='model'||!fields.length || fields.some(f=>!f.compared||f.differences!==0))continue
      for(const fn of c.functions??[]){
        if(!taScripts.has(fn))taScripts.set(fn,[])
        taScripts.get(fn).push(c.script)
      }
    }
  }
  const rows = []
  const examples=new Map()
  const corpusFile=new URL('pine-corpus.json',parityDirectory)
  if(existsSync(corpusFile)){
    const corpus=JSON.parse(readFileSync(corpusFile,'utf8'))
    if(corpus.runtime_sha256 && (!hash||corpus.runtime_sha256===hash)){
      for(const sample of corpus.results??[]){
        if(sample.status!=='model' || !/^[a-f0-9]{64}$/.test(sample.source_sha256??''))continue
        for(const spelling of sample.spellings??[]){
          const key=sample.version+'/'+spelling
          if(!examples.has(key))examples.set(key,[])
          examples.get(key).push(sample.file)
        }
      }
    }
  }
  function matchedReport(kind){
    const file=new URL('pine-'+kind+'-parity.json',parityDirectory)
    if(!existsSync(file))return false
    try{
      const report=JSON.parse(readFileSync(file,'utf8'))
      assertParityReport(kind,report,hash??report.runtime_sha256)
      return report
    }catch{return false}
  }
  const securityMatched=matchedReport('security'), strategyMatched=matchedReport('strategy')
  const seriesMatched=matchedReport('series')
  const depthMatched=!taiwanV6&&matchedReport('request-depth')
  const volumeMatched=matchedReport('volume'), sessionMatched=matchedReport('session'), legacyMatched=!taiwanV6&&matchedReport('legacy')
  const marginMatched=matchedReport('margin')
  const syntaxFile=new URL('pine-dataset-syntax.json',parityDirectory)
  const storedSyntax=existsSync(syntaxFile)?JSON.parse(readFileSync(syntaxFile,'utf8')):undefined
  let datasetSyntax=storedSyntax && (!hash||storedSyntax.runtime_sha256===hash)?storedSyntax:undefined
  if(datasetSyntax){
    try { assertParityReport('dataset-syntax',datasetSyntax,hash??datasetSyntax.runtime_sha256,{taiwanStocks}) }
    catch(error){
      if(!taiwanV6)throw error
      // An archived mixed-version report can supply evidence, but an invalid
      // archive cannot certify a v6 row or prevent the pending list from opening.
      datasetSyntax=undefined
    }
  }
  const nativeSession=sessionMatched?.nativePaletteMerge
  const nativeRealtime=sessionMatched?.nativeRealtime
  const nativeSessionClocks=sessionMatched?.nativeSessionClocks
  const nativeLiveBroker=strategyMatched?.nativeLiveBroker
  const nativeFillRecalc=strategyMatched?.nativeFillRecalc
  const nativeConditionalOrders=strategyMatched?.nativeConditionalOrders
  const nativeHistoricalFills=strategyMatched?.nativeHistoricalFills
  const nativeCompanyEvents=datasetSyntax?.nativeCompanyEvents
  const nativeActualEarnings=datasetSyntax?.nativeActualEarnings
  const nativeFiscalStatements=datasetSyntax?.nativeFiscalStatements
  const nativeCurrencyRates=datasetSyntax?.nativeCurrencyRates
  const nativeEconomic=taiwanStocks?undefined:datasetSyntax?.nativeEconomic
  const nativePriceCurrency=securityMatched?.nativePriceCurrency
  const nativeCalendarMerge=securityMatched?.nativeCalendarMerge
  const weeklyMonthlyFile=new URL('pine-taiwan-weekly-monthly.json',parityDirectory)
  const weeklyMonthly=existsSync(weeklyMonthlyFile)?JSON.parse(readFileSync(weeklyMonthlyFile,'utf8')):undefined
  const weeklyMonthlyMatched=weeklyMonthly?.fixture_sha256==='8dde313d4415bd7d573c0e5e28714383dbf04b035e192085a2c968822dab22fa' &&
    /^[a-f0-9]{64}$/.test(weeklyMonthly.runtime_sha256) && (!hash||hash===weeklyMonthly.runtime_sha256) &&
    Object.entries({native:96384,clipped:96072,site:75192}).every(([lane,compared])=>
      weeklyMonthly.summary?.[lane]?.compared===compared && weeklyMonthly.summary[lane].differences===0)
  const calculatedBarsFile=new URL('pine-taiwan-calculated-bars.json',parityDirectory)
  const calculatedBars=existsSync(calculatedBarsFile)?JSON.parse(readFileSync(calculatedBarsFile,'utf8')):undefined
  const calculatedBarsMatched=calculatedBars?.fixture_sha256==='27c34d4e9efb20114495092283005b06eb68f155a36f713f6715f1ba54660529' &&
    /^[a-f0-9]{64}$/.test(calculatedBars.runtime_sha256) && (!hash||hash===calculatedBars.runtime_sha256) &&
    calculatedBars.cases?.length===29 && calculatedBars.errors?.length===13 &&
    calculatedBars.errors.every(row=>row.matched===true && row.phase===row.stage) &&
    Object.entries({native:67725,site:5841}).every(([lane,compared])=>
      calculatedBars.summary?.[lane]?.compared===compared && calculatedBars.summary[lane].differences===0)
  const requestCountMatched=taiwanRequestCountEvidence(hash)
  const taiwanEarningsFile=new URL('pine-taiwan-earnings.json',parityDirectory)
  const taiwanEarnings=existsSync(taiwanEarningsFile)?JSON.parse(readFileSync(taiwanEarningsFile,'utf8')):undefined
  const taiwanEarningsMatched=taiwanEarnings?.fixture_sha256==='776f753a1c8a1981b0f6bf10b5297108ecc172fbd65f70be6c3856bb81301abc' &&
    /^[a-f0-9]{64}$/.test(taiwanEarnings.runtime_sha256) && (!hash||hash===taiwanEarnings.runtime_sha256) &&
    taiwanEarnings.cases?.length===15 &&
    taiwanEarnings.cases.every(row=>row.native.status==='model' && (!row.site || row.site.status==='model')) &&
    Object.entries({native:370284,site:27948}).every(([lane,compared])=>
      taiwanEarnings.summary?.[lane]?.compared===compared && taiwanEarnings.summary[lane].differences===0)
  const taiwanEPSFieldsFile=new URL('pine-taiwan-eps-fields.json',parityDirectory)
  const taiwanEPSFields=existsSync(taiwanEPSFieldsFile)?JSON.parse(readFileSync(taiwanEPSFieldsFile,'utf8')):undefined
  const taiwanEPSFieldsMatched=taiwanEPSFields?.fixture_sha256==='298d049f92a7f48b190be20ab3803756471eea3a5c5a0b960d5cb5a67a3f9d3e' &&
    /^[a-f0-9]{64}$/.test(taiwanEPSFields.runtime_sha256) && (!hash||hash===taiwanEPSFields.runtime_sha256) &&
    taiwanEPSFields.cases?.length===4 && taiwanEPSFields.standardizedSource?.inputs?.length===3 &&
    taiwanEPSFields.cases.every(row=>row.native.status==='model' && row.site.status==='model') &&
    Object.entries({native:404400,site:9320}).every(([lane,compared])=>
      taiwanEPSFields.summary?.[lane]?.compared===compared && taiwanEPSFields.summary[lane].differences===0)
  const financialEPSFile=new URL('pine-taiwan-financial-eps.json',parityDirectory)
  const financialEPS=existsSync(financialEPSFile)?JSON.parse(readFileSync(financialEPSFile,'utf8')):undefined
  const tsmcFinancialSnapshot='12e1f6e0b70aa1fed5dd4a0ec8c6d2d7fb23936744ea432ce2270af638c4ac85'
  const financialEPSMatched=financialEPS?.fixture_sha256==='01ab5508e78a2dc13d048975e237dc60c3eba379440a6ebd1fff6a61a572f37c' &&
    financialEPS.siteEvidence?.site_sha256===tsmcFinancialSnapshot &&
    /^[a-f0-9]{64}$/.test(financialEPS.runtime_sha256) && (!hash||hash===financialEPS.runtime_sha256) &&
    financialEPS.cases?.length===11 && financialEPS.sourceChecks?.length===30 &&
    financialEPS.sourceChecks.every(row=>row.sameSourceValue===true) &&
    financialEPS.cases.every(row=>row.filed.status==='model' && row.site.status==='model' &&
      (row.archived?.status==='model'||row.id==='60-v6')) &&
    Object.entries({archived:880612,filed:235032,site:55632}).every(([lane,compared])=>
      financialEPS.summary?.[lane]?.compared===compared && financialEPS.summary[lane].differences===0)
  const taiwanTTMFile=new URL('pine-taiwan-ttm.json',parityDirectory)
  const taiwanTTM=existsSync(taiwanTTMFile)?JSON.parse(readFileSync(taiwanTTMFile,'utf8')):undefined
  const trailingSourceChecks=taiwanTTM?.componentChecks?.filter(row=>row.name.endsWith('TTM'))
  const taiwanTTMCompared=taiwanTTM?.fixture_sha256==='904eb8eeebe1ba2433b2dcc2872d0f3bee28999d00289544c24c7c93ee0838ec' &&
    taiwanTTM.components_sha256==='d701eafca93a519300e8ba9df4067af9c6669302260abbc23a5cfcbbd99e869f' &&
    taiwanTTM.site_sha256===tsmcFinancialSnapshot &&
    /^[a-f0-9]{64}$/.test(taiwanTTM.runtime_sha256) && (!hash||hash===taiwanTTM.runtime_sha256) &&
    taiwanTTM.cases?.length===4 && taiwanTTM.cases.every(row=>row.archiveReplay.status==='model' && row.siteReplay.status==='model') &&
    taiwanTTM.componentCases?.length===4 && taiwanTTM.componentCases.every(row=>row.status==='model') &&
    trailingSourceChecks?.length===45 && trailingSourceChecks.every(row=>row.sameAmount===true) &&
    Object.entries({native:25467,clockReplay:101181,site:8784,siteTiming:4670,siteComponents:1192,siteAmountDifferences:0}).every(([lane,compared])=>
      taiwanTTM.summary?.[lane]?.compared===compared && taiwanTTM.summary[lane].differences===0)
  const financialFilingsFile=new URL('pine-taiwan-financial-filings.json',parityDirectory)
  const financialFilings=existsSync(financialFilingsFile)?JSON.parse(readFileSync(financialFilingsFile,'utf8')):undefined
  const issuerFinancialSnapshot='0c32c69632d630fef62b762c6eacfcbb70d8b672685fce804e9415b237821132'
  const issuerEPSFacts='9844f0d4438a1917d3aaa003fbeeaa13930e873dc7556450a736de715fa6abab'
  const issuerShareFacts='f4bad5943641072a643f31d88533e86372dfb380b6ced78384f9c0ed939b607f'
  const issuerShareSite='9ffc3ac654e85045e605fa56906159ca7055b86c25ed8e88cff3d28ade24b3bc'
  const gwcCostFacts='06d9856dcff6a0bb9f72487ee14ac86da0d2a83a1c89fa550083b7a75037c243'
  const gwcCostSite='475a4a8b1ca6ae10559d1bdfab3911babcbdd6e0666272660c0aa3ce64f98cc6'
  const financialFilingsCompared=financialFilings?.fixture_sha256==='5b1a41c0a437b024c1fb401ea717b0c90139fc6ef9248ad23bd5fb42a1178be6' &&
    financialFilings.site_sha256===issuerFinancialSnapshot && financialFilings.eps_sha256===issuerEPSFacts &&
    financialFilings.shares_sha256===issuerShareFacts && financialFilings.shareSite_sha256===issuerShareSite &&
    financialFilings.gwc_sha256===gwcCostFacts && financialFilings.gwcSite_sha256===gwcCostSite &&
    financialFilings.filings_sha256==='7b7c2a5341d4056a634fcd22979f398ee37d50f5821b7512233d1940182dd3dd' &&
    financialFilings.notes_sha256==='039c77a0c9a4d33d08d1d0dee2830d755bf55865ceb358300717f718c2201679' &&
    /^[a-f0-9]{64}$/.test(financialFilings.runtime_sha256) && (!hash||hash===financialFilings.runtime_sha256) &&
    financialFilings.cases?.length===7 && financialFilings.cases.every(row=>row.nativeReplay.status==='model' && row.siteReplay.status==='model') &&
    financialFilings.publications?.count===531 && financialFilings.publications.differences?.length===0 &&
    financialFilings.normalized?.length===45 && financialFilings.normalized.every(row=>row.matched===true) &&
    financialFilings.sourceChecks?.length===492 &&
    Object.entries({matched:491,differentAmount:1,unavailable:0}).every(([key,count])=>financialFilings.summary?.source?.[key]===count) &&
    Object.entries({native:127232,clock:177838,site:129459}).every(([lane,compared])=>
      financialFilings.summary?.[lane]?.compared===compared && financialFilings.summary[lane].differences===0)
  const financialFilingsByField=financialFilingsCompared
    ? Object.groupBy(financialFilings.sourceChecks,row=>row.field+'/'+row.period) : {}
  const issuerEPSFile=new URL('pine-taiwan-issuer-eps.json',parityDirectory)
  const issuerEPS=existsSync(issuerEPSFile)?JSON.parse(readFileSync(issuerEPSFile,'utf8')):undefined
  const issuerEPSCompared=issuerEPS?.fixture_sha256==='d944f7b9eaec86aa005877f93b292f6e21a80a77e2e4b093dedb5c78a4fbcee0' &&
    issuerEPS.site_sha256===issuerFinancialSnapshot && issuerEPS.eps_sha256===issuerEPSFacts &&
    issuerEPS.shares_sha256===issuerShareFacts && issuerEPS.shareSite_sha256===issuerShareSite &&
    /^[a-f0-9]{64}$/.test(issuerEPS.runtime_sha256) && (!hash||hash===issuerEPS.runtime_sha256) &&
    issuerEPS.clocks?.length===2 && issuerEPS.cases?.length===8 &&
    issuerEPS.emptyPeriods?.length===8 && issuerEPS.emptyPeriods.every(row=>row.period==='FH' && row.siteEvents===0) &&
    issuerEPS.sourceChecks?.length===270 &&
    issuerEPS.cases.every(row=>row.nativeReplay.status==='model' && row.siteReplay.status==='model') &&
    Object.entries({matched:256,differentAmount:14,unavailable:0}).every(([key,count])=>issuerEPS.summary?.source?.[key]===count) &&
    Object.entries({native:481506,site:102789}).every(([lane,compared])=>
      issuerEPS.summary?.[lane]?.compared===compared && issuerEPS.summary[lane].differences===0)
  const issuerEPSByField=issuerEPSCompared ? Object.groupBy(issuerEPS.sourceChecks,row=>row.field+'/'+row.period) : {}
  const emptyIssuerEPS=new Set(issuerEPSCompared ? issuerEPS.emptyPeriods.map(row=>row.field+'/'+row.period) : [])
  const shareBasisFile=new URL('pine-taiwan-share-basis.json',parityDirectory)
  const shareBasis=existsSync(shareBasisFile)?JSON.parse(readFileSync(shareBasisFile,'utf8')):undefined
  const shareBasisCompared=shareBasis?.fixture_sha256==='37b9bd4191a31ddae785cc5d5ef463bce8d93e7ab922a4c23e884df039ae122b' &&
    shareBasis.prior_sha256===issuerEPS?.fixture_sha256 && shareBasis.site_sha256===issuerFinancialSnapshot &&
    shareBasis.eps_sha256===issuerEPSFacts && shareBasis.facts_sha256===issuerShareFacts && shareBasis.supplement_sha256===issuerShareSite &&
    /^[a-f0-9]{64}$/.test(shareBasis.runtime_sha256) && (!hash||hash===shareBasis.runtime_sha256) &&
    shareBasis.clocks?.length===4 && shareBasis.cases?.length===14 &&
    shareBasis.cases.every(row=>row.nativeReplay.status==='model' && row.siteReplay.status==='model') &&
    shareBasis.shareInputs?.length===2 && shareBasis.shareInputs.every(row=>row.verified===19) &&
    shareBasis.emptyPeriods?.length===8 && shareBasis.emptyPeriods.every(row=>row.period==='FH' && row.captures===14 && row.siteEvents===0) &&
    shareBasis.repeat?.length===8 && shareBasis.repeat.every(row=>row.differences.length===0 && row.differentInputs.length===0) &&
    shareBasis.repeat.reduce((total,row)=>total+row.values,0)===484614 &&
    shareBasis.sourceChecks?.length===382 &&
    shareBasis.sourceChecks.filter(row=>row.field==='TOTAL_SHARES_OUTSTANDING' && row.period==='FQ' && row.status==='matched').length===38 &&
    shareBasis.sourceChecks.every(row=>row.status==='matched'||row.reason) &&
    Object.entries({matched:353,differentAmount:17,unavailable:12}).every(([key,count])=>shareBasis.summary?.source?.[key]===count) &&
    Object.entries({native:1591836,site:452082}).every(([lane,compared])=>
      shareBasis.summary?.[lane]?.compared===compared && shareBasis.summary[lane].differences===0)
  const shareBasisByField=shareBasisCompared ? Object.groupBy(shareBasis.sourceChecks,row=>row.field+'/'+row.period) : {}
  const emptyShareBasis=new Set(shareBasisCompared ? shareBasis.emptyPeriods.map(row=>row.field+'/'+row.period) : [])
  const gwcCostsFile=new URL('pine-taiwan-gwc-costs.json',parityDirectory)
  const gwcCosts=existsSync(gwcCostsFile)?JSON.parse(readFileSync(gwcCostsFile,'utf8')):undefined
  const gwcCostsCompared=gwcCosts?.fixture_sha256==='5faeebd7f652778c4b63dd02ce459f6686f4be499ba3b7520fdc570e5731ff5d' &&
    gwcCosts.site_sha256===issuerFinancialSnapshot && gwcCosts.supplement_sha256===gwcCostSite && gwcCosts.facts_sha256===gwcCostFacts &&
    /^[a-f0-9]{64}$/.test(gwcCosts.runtime_sha256) && (!hash||hash===gwcCosts.runtime_sha256) &&
    gwcCosts.clocks?.length===4 && gwcCosts.cases?.length===13 &&
    gwcCosts.cases.every(row=>row.nativeReplay.status==='model' && row.siteReplay.status==='model') &&
    gwcCosts.filingInputs?.reports===21 && gwcCosts.filingInputs.statementAmounts===105 && gwcCosts.filingInputs.cashYtdAmounts===42 &&
    gwcCosts.emptyPeriods?.length===2 && gwcCosts.emptyPeriods.every(row=>row.period==='FH' && row.captures===13 && row.siteEvents===0) &&
    gwcCosts.sourceChecks?.length===564 && gwcCosts.sourceChecks.filter(row=>row.status==='unavailable' && row.reason).length===8 &&
    Object.entries({matched:556,differentAmount:0,unavailable:8}).every(([key,count])=>gwcCosts.summary?.source?.[key]===count) &&
    Object.entries({native:1509694,site:371084}).every(([lane,compared])=>
      gwcCosts.summary?.[lane]?.compared===compared && gwcCosts.summary[lane].differences===0)
  const gwcCostsByField=gwcCostsCompared
    ? Object.groupBy(gwcCosts.sourceChecks.filter(row=>row.ticker==='TPEX:6488'),row=>row.field+'/'+row.period) : {}
  const emptyGWCCosts=new Set(gwcCostsCompared ? gwcCosts.emptyPeriods.map(row=>row.field+'/'+row.period) : [])
  const multiplesFile=new URL('pine-taiwan-calendar-multiples.json',parityDirectory)
  const multiples=existsSync(multiplesFile)?JSON.parse(readFileSync(multiplesFile,'utf8')):undefined
  const multiplesCompared=multiples?.fixture_sha256==='2e33870588d6a98578fa6ad09286230092948c0f69e4aad0edd103f7d8088cad' &&
    multiples.calendar_sha256==='2f99a55f5bdbb092869fa898f0fe03744fc674f3a77c8fc6238ce0c2fb0ff6b5' &&
    /^[a-f0-9]{64}$/.test(multiples.runtime_sha256) && (!hash||hash===multiples.runtime_sha256) &&
    multiples.cases?.length===8 && multiples.cases.every(row=>row.status==='model' && Object.keys(row.checks).length===9) &&
    multiples.summary?.projectedCloses?.compared===491 && multiples.summary.projectedCloses.differences===0 &&
    Object.entries({replay:1003288,computed:33831,site:24752}).every(([lane,compared])=>
      multiples.summary?.[lane]?.compared===compared && multiples.summary[lane].differences===0)
  const tickerContextCompared=taiwanTickerContextEvidence(hash)
  const clockCompared=taiwanClockEvidence(hash)
  const clockCompositionCompared=taiwanClockCompositionEvidence(hash)
  const priceSourcesCompared=taiwanPriceSourceEvidence(hash,requestedVersion)
  const weekdaysCompared=taiwanWeekdayEvidence(hash)
  const legacyCurrencies=new Set(taiwanCurrencyEvidence(hash,'currency-literals')?.codes.map(code=>'currency.'+code))
  const taiwanDollar=taiwanCurrencyEvidence(hash,'dollar')
  const peerPricesCompared=priceSourcesCompared&&taiwanPeerPriceEvidence(hash)
  const volumeHistoryCompared=peerPricesCompared&&taiwanVolumeHistoryEvidence(hash)
  const timeframeFlagsCompared=taiwanTimeframeFlagEvidence(hash)
  const trueRangeCompared=taiwanTrueRangeEvidence(hash)
  const namedPalette=taiwanNamedPaletteEvidence(hash)
  const peerCalendarCompared=weekdaysCompared&&peerPricesCompared&&taiwanWeekdayEvidence(hash,true)
  const tickerInheritCompared=taiwanTickerEvidence(hash,'inherit')
  const tickerStockOptionsCompared=taiwanTickerEvidence(hash,'stock-options')
  const corporateCalendarCompared=taiwanCorporateCalendarEvidence(hash)
  const haltsCompared=taiwanHaltEvidence(hash)
  const priceGridCompared=taiwanPriceGridEvidence(hash)
  const hourGridCompared=taiwanHourGridEvidence(hash)
  const assignmentCompared=taiwanAssignmentEvidence(hash)
  const typedAssignmentCompared=taiwanAssignmentEvidence(hash,true)
  const strategyAccountCompared=taiwanStrategyAccountEvidence(hash)
  const strategyFeesCompared=taiwanStrategyAccountEvidence(hash,'fees')
  const strategyPositionsCompared=taiwanStrategyAccountEvidence(hash,'positions')
  const strategySizingCompared=taiwanStrategyAccountEvidence(hash,'sizing')
  const volumePressureCompared=taiwanVolumePressureEvidence(hash)
  const windowMomentumCompared=taiwanWindowMomentumEvidence(hash)
  const stochasticCompared=taiwanWindowMomentumEvidence(hash,'stochastic')
  const trixCompared=taiwanTrixEvidence(hash)
  const plotStyles=taiwanPlotStyleEvidence(hash)
  const candlePaths=taiwanCandlePathEvidence(hash,rendererHash,requestedVersion)
  const signalMarkersCompared=taiwanSignalMarkerEvidence(hash)
  const markerGlyphs=taiwanMarkerGlyphEvidence(hash,false,requestedVersion)
  const stockSizes=taiwanMarkerGlyphEvidence(hash,true,requestedVersion)
  const drawingConstants=taiwanDrawingConstantEvidence(hash)
  const fieldSelectors=taiwanFieldSelectorEvidence(hash)
  const strategyConstants=taiwanFieldSelectorEvidence(hash,'strategy-constants')
  const mixedOca=taiwanFieldSelectorEvidence(hash,'mixed-oca')
  const volumeFormat=taiwanFieldSelectorEvidence(hash,'volume-format',rendererHash)
  const formatConstants=taiwanFieldSelectorEvidence(hash,'format-constants')
  const quoteStrings=taiwanFieldSelectorEvidence(hash,'quote-strings')
  const symbolsCompared=taiwanSymbolEvidence(hash)
  const issuerProfilesCompared=taiwanIssuerProfileEvidence(hash)
  const shareActionsCompared=taiwanShareActionEvidence(hash)
  const rightsTermsCompared=taiwanRightsTermEvidence(hash)
  const selfActionsCompared=taiwanSelfActionEvidence(hash)
  const capital3321Compared=taiwan3321CapitalEvidence(hash)
  const lowerTimeframesCompared=taiwanLowerTimeframeEvidence(hash)
  const intrabarObjectsCompared=taiwanIntrabarObjectEvidence(hash)
  const liveIntrabarsCompared=taiwanLiveIntrabarEvidence(hash)
  const periodIntrabarsCompared=taiwanPeriodIntrabarEvidence(hash)
  const conditionalLimitsCompared=taiwanConditionalLimitsEvidence(hash)
  const closeOcaCompared=taiwanCloseOcaEvidence(hash)
  const stopLimitCompared=taiwanStopLimitEvidence(hash)
  const legacyStopLimitCompared=taiwanLegacyStopLimitEvidence(hash)
  const librariesCompared=taiwanLibraryEvidence(hash)
  const timeframeSecondsCompared=taiwanTimeframeReplayEvidence(hash)
  const calendarTransitionsCompared=taiwanTimeframeReplayEvidence(hash,'calendar-transitions')
  const legacyCalendarDeltasCompared=taiwanLegacyCalendarDeltaEvidence(hash)
  const declaredMainPeriodCompared=taiwanDeclaredMainPeriodEvidence(hash)
  const nestedTickerCompared=taiwanNestedTickerEvidence(hash)
  const exchangeVolumeCompared=taiwanExchangeVolumeEvidence(hash)
  const priceArrowsCompared=taiwanPriceArrowEvidence(hash)
  const tsmcFilingShares=tsmcFilingShareEvidence(hash)
  const tradeRecords=taiwanTradeRecordEvidence(hash)
  const tradeValues=taiwanTradeValueEvidence(hash,requestedVersion)
  const timeframeArgumentsCompared=taiwanTimeframeArgumentEvidence(hash)
  const chartTypesCompared=taiwanChartTypeEvidence(hash)
  const relativeV3Compared=taiwanRelativeV3Evidence(hash)
  const libraryLegendCompared=taiwanLibraryLegendEvidence(hash,rendererHash)
  const zigzagCompared=taiwanZigZagEvidence(hash)
  const zigzagPeriodsCompared=taiwanZigZagPeriodEvidence(hash)
  const zigzagInputAudit=taiwanZigZagInputEvidence(hash)
  const projectionCompared=taiwanZigZagProjectionEvidence(hash)
  const zigzagUpdatesCompared=taiwanZigZagUpdateEvidence(hash)
  const numericForCompared=taiwanForEvidence(hash)
  const booleanCompared=taiwanBooleanEvidence(hash)
  const trendEventCompared=taiwanTrendEventEvidence(hash)
  const plotOffsetCompared=taiwanPlotOffsetEvidence(hash)
  const oscillatorsCompared=taiwanOscillatorEvidence(hash)
  const bandsCompared=taiwanBandEvidence(hash)
  const directionCompared=taiwanDirectionEvidence(hash)
  const seriesWindowsCompared=taiwanSeriesWindowEvidence(hash)
  const quartilesCompared=taiwanQuartileEvidence(hash)
  const pivotLevelsCompared=taiwanPivotLevelEvidence(hash)
  const panelConstants=taiwanPanelEvidence(hash)
  const crossRanges=taiwanCrossRangeEvidence(hash)
  const sessionFlags=taiwanSessionFlagEvidence(hash)
  const legacyMergeOptions=taiwanLegacyMergeOptionsEvidence(hash)
  const weeklyBenchmark=taiwanWeeklyBenchmarkEvidence(hash)
  const twentyWeek=taiwanTwentyWeekEvidence(hash)
  const etfVolume=weeklyBenchmark&&taiwanEtfVolumeEvidence(hash)
  const weeklyMergeInputs=etfVolume&&taiwanWeeklyMergeInputEvidence(hash)
  const priceMath=taiwanPriceMathEvidence(hash)
  const stockMathNames=new Set(['abs','sign','round','floor','ceil','min','max','avg'])
  const hourlyCompared=taiwanHourEvidence(hash)
  const missingSeriesCompared=taiwanMissingSeriesEvidence(hash)
  const riskCompared=taiwanRiskEvidence(hash)
  const legacyRiskCompared=taiwanLegacyRiskEvidence(hash)
  const arraysCompared=taiwanArrayEvidence(hash)
  const dailyArrayStats=new Set(['avg','min','max','sum','median','mode','range','stdev','variance','covariance','standardize'])
  const dailyArrayChanges=new Set(['new_float','new_int','new_bool','new_string','from','copy','slice','get','set','push','remove',
    'unshift','size','reverse','concat','fill','insert','shift','pop','clear','includes','indexof','lastindexof','join'])
  const modernArrayStats=new Set(['percentile_linear_interpolation','percentile_nearest_rank','percentrank'])
  const modernArrayChanges=new Set(['sort','sort_indices','abs','first','last','some','every'])
  const collectionsCompared=taiwanCollectionEvidence(hash)
  const vwapCompared=taiwanVwapEvidence(hash)
  const volumePeriodsCompared=taiwanVolumePeriodsEvidence(hash)
  const inputSettingsCompared=taiwanInputEvidence(hash)
  const legacyInputSettingsCompared=taiwanLegacyInputEvidence(hash)
  const requestExpressionsCompared=taiwanRequestExpressionEvidence(hash)
  const nestedExpressionsCompared=taiwanNestedExpressionEvidence(hash)
  const nestedLowerTimeframeCompared=taiwanNestedLowerTimeframeEvidence(hash)
  const nestedArgumentsCompared=taiwanNestedArgumentEvidence(hash)
  const nestedMergesCompared=taiwanNestedMergeEvidence(hash)
  const declarationCompared=taiwanDeclarationEvidence(hash)
  const barStatesCompared=taiwanBarStateEvidence(hash)
  const functionHistoryCompared=taiwanFunctionHistoryEvidence(hash)
  const scopeHistoryCompared=taiwanScopeHistoryEvidence(hash)
  const weightedIndicatorsCompared=taiwanWeightedIndicatorsEvidence(hash)
  const drawingCoordinatesCompared=taiwanDrawingCoordinatesEvidence(hash)
  const linePriceRuntimeCompared=taiwanLinePriceRuntimeEvidence(hash)
  const tableCompared=taiwanTableEvidence(hash)
  const plotBudgetCompared=taiwanPlotBudgetEvidence(hash,{version:requestedVersion})
  const legacyColorsCompared=taiwanLegacyColorEvidence(hash)
  const colorSeriesCompared=taiwanColorSeriesEvidence(hash)
  const colorCallsCompared=taiwanColorCallEvidence(hash)
  const formatTypesCompared=taiwanLogEvidence(hash,{kind:'format-types',
    manifestHash:'067f590cfde06e6aa86cfc9a60822f3a60f062f424f85842b971761e9e1ccd61',
    baselineHash:'0926e3bfbc2f647fe36b0f1aa6557578dea87c9fda616b530b30e752ee42b9b4',baselineDifferences:84})
  const iterationCompared=taiwanLogEvidence(hash,{kind:'iteration',
    manifestHash:'91dd59510afc0bd6a6bca8ad2813f314bc58020f3672638bbe97ce85bc65eb28',
    baselineHash:'24efa9c3515510457cfbd63bd33e843e0fac9de587e6e572ea1e016d8378b355',baselineDifferences:293})
  const loopDataCompared=taiwanLoopDataEvidence(hash)
  const sourceLinesCompared=taiwanSourceLinesEvidence(hash)
  const legacyTypeChecksCompared=taiwanLegacyValueWhenEvidence(hash,'legacy-type-checks')
  const legacyRanksCompared=taiwanLegacyValueWhenEvidence(hash,'legacy-ranks')
  const stringsCompared=taiwanStringEvidence(hash)
  const tsmcFiscalPeriodsCompared=tsmcFiscalPeriodsEvidence(hash)
  const checkedDrawingMembers=new Set((
    'line.new line.set_xy1 line.set_xy2 line.set_xloc line.set_y1 line.set_y2 line.get_x1 line.get_x2 line.get_y1 line.get_y2 line.get_price line.delete '+
    'box.new box.set_left box.set_right box.set_top box.set_bottom box.get_left box.get_right box.get_top box.get_bottom '+
    'label.new label.set_xy label.set_xloc label.set_y label.set_text label.get_x label.get_y label.get_text label.delete'
  ).split(' '))
  const drawingVersionMembers=new Set(['line.copy','line.all','box.copy','box.all'])
  const modernDrawingMembers=new Set((
    'label.copy label.all chart.point chart.point.new chart.point.now chart.point.copy chart.point.from_index chart.point.from_time '+
    'line.set_first_point line.set_second_point box.set_top_left_point box.set_bottom_right_point label.set_point'
  ).split(' '))
  const matrixShape=new Set(['new','new<type>','add_col','add_row','rows','columns','elements_count','get','set','copy','concat','fill',
    'submatrix','reshape','reverse','swap_rows','swap_columns','sort','transpose','row','col','remove_col','remove_row'])
  const matrixAlgebra=new Set(['avg','min','max','median','mode','det','trace','inv','eigenvalues','eigenvectors','pow','mult','sum','diff',
    'rank','pinv','kron','is_diagonal','is_identity','is_triangular','is_binary','is_antidiagonal','is_antisymmetric',
    'is_stochastic','is_symmetric','is_square','is_zero'])
  const mapOperations=new Set(['new','new<type,type>','clear','contains','copy','get','keys','put','put_all','remove','size','values'])
  const exitsCompared=taiwanExitEvidence(hash)
  const minuteExitsCompared=taiwanMinuteExitEvidence(hash)
  const requestBudgetCompared=taiwanRequestBudgetEvidence(hash)
  const nestedRequestsCompared=taiwanRequestBudgetEvidence(hash,true)
  const trendEventDetails={rising:'連續上升、缺值及條件分支呼叫',falling:'連續下降及缺值',
    pivothigh:'高點確認位置、同值極值及缺值',pivotlow:'低點確認位置、同值極值及缺值',
    barssince:'首次事件、無事件及條件分支的計數',valuewhen:'事件次序、缺值來源與條件分支呼叫'}
  const symbolFields=['ticker','tickerid','prefix','root','type','currency','timezone','description','basecurrency','session']
  const modernSymbolFields=['country','volumetype','sector','industry']
  const v6SymbolFields=['isin','current_contract','main_tickerid']
  const nativeLegacyCalendar=securityMatched?.nativeLegacyCalendar
  const nativeLegacyRequestBudget=securityMatched?.nativeLegacyRequestBudget
  const nativeLegacyRequestScopes=nativeLegacyRequestBudget?.scopes
  const nativeLegacyLoopTransfers=nativeLegacyRequestBudget?.transfers
  const nativeLegacyRequestExtraction=nativeLegacyRequestBudget?.extraction
  const nativeRequestTuples=nativeLegacyRequestBudget?.tuples
  const nativeLegacy=legacyMatched?.nativeLegacy
  const nativeMonthly=legacyMatched?.nativeMonthly
  const nativeNumeric=matchedReport('language')?.nativeNumeric
  const mathChecks={abs:'abs',acos:'acos',asin:'asin',atan:'atan',avg:'avg2',ceil:'ceil',cos:'cos',exp:'exp',
    floor:'floor',log:'log',log10:'log10',max:'max2',min:'min2',pow:'pow',round:'round',round_to_mintick:'round_tick',
    sign:'sign',sin:'sin',sqrt:'sqrt',tan:'tan',todegrees:'todeg',toradians:'torad',random:'seed42'}
  const legacyPlots={na:['is_na'],nz:['nz_zero','nz_alt'],fixnan:['fixnan'],iff:['sma_iff','ema_iff'],
    sma:['sma1','sma4'],ema:['ema4'],wma:['wma4'],rma:['rma4'],vwma:['vwma4'],sum:['sum4'],
    stdev:['stdev4'],variance:['variance4'],highest:['high4'],lowest:['low4'],highestbars:['highbars4'],lowestbars:['lowbars4'],
    change:['change2'],mom:['mom2'],offset:['shift2'],cum:['cum'],cross:['cross'],crossover:['over'],crossunder:['under'],
    barssince:['since'],valuewhen:['when0','when2','whenNA']}
  const monthlyPlots={
    highest:['dense_high','sparse_high','single_high','changing_high','default_high'],
    lowest:['dense_low','sparse_low','changing_low','default_low'],
    highestbars:['dense_highbars','sparse_highbars','changing_highbars','default_highbars'],
    lowestbars:['dense_lowbars','sparse_lowbars','single_lowbars','changing_lowbars','default_lowbars'],
    sma:['sma'],ema:['ema'],wma:['wma'],rma:['rma'],sum:['window_sum'],variance:['variance'],stdev:['stdev'],
    cum:['count','cumulative'],barssince:['since'],valuewhen:['when','prior_when'],
    change:['change'],mom:['momentum'],roc:['rate'],linreg:['regression'],offset:['offset_close'],
  }
  const historicalColumns=legacyColumns(legacyMatched)
  for (const version of requestedVersion===undefined?[1,2,3,4,5,6]:[requestedVersion]) {
    const nativeCapture=nativeSession?.captures.find(c=>c.version===version)
    const realtimeCapture=nativeRealtime?.captures.find(c=>c.version===version)
    const liveBrokerCapture=nativeLiveBroker?.captures.find(c=>c.version===version)
    const legacyCapture=nativeLegacy?.captures.find(c=>c.version===version && c.explicitVersion)
    const monthlyCapture=nativeMonthly?.captures.find(c=>c.version===version)
    const numericCapture=nativeNumeric?.monthly.captures.find(c=>c.version===version&&c.category==='numeric')
    const cashFlowCapture=datasetSyntax?.nativeCashFlows.captures.find(c=>c.version===version)
    const currencyConstants=nativeCurrencyRates?.constants.find(c=>c.version===version)?.values
    const { builtins, keywords } = languageSpec(version)
    const entries = new Map()
    for (const name of builtins) entries.set(name, ['內建', '執行器索引'])
    for (const name of keywords) entries.set(name, ['關鍵字', '執行器索引'])
    if(version<=2)entries.set('offset',['內建','TradingView 同版瀏覽器匯出'])
    if(version<=2)entries.set('strategy.direction.all',['內建','TradingView 同版瀏覽器匯出'])
    if(version<=2)for(const name of flatTimeframeFlags)entries.set(name,['Variables','TradingView 同版瀏覽器匯出'])
    if(version===4)entries.set('timeframe.isticks',['此版本未宣告','TradingView 同版瀏覽器診斷'])
    if(version<=5)entries.set('timeframe.main_period',['此版本未宣告','TradingView 同版瀏覽器診斷'])
    if(version<=5)entries.set('syminfo.main_tickerid',['此版本未宣告','TradingView 同版瀏覽器診斷'])
    if(version<=3)entries.set('financial',['此版本未宣告','TradingView 同版瀏覽器診斷'])
    if(version<=4)entries.set('strategy.closedtrades.exit_comment',['此版本未宣告','TradingView 同版瀏覽器診斷'])
    if(version<=4)for(const field of entries.keys()){
      if(/^strategy\.(?:open|closed)trades\./.test(field)&&!['strategy.opentrades.capital_held','strategy.closedtrades.first_index','strategy.closedtrades.exit_comment'].includes(field))
        entries.set(field,['此版本未宣告',tradeValues?.diagnostics.has(version+'/'+field)?'TradingView 同版瀏覽器診斷':'Pine v5 逐筆交易函式版本規格'])
    }
    if(version<=4&&tradeValues)for(const key of tradeValues.diagnostics){
      if(key.startsWith(version+'/'))entries.set(key.slice(2),['此版本未宣告','TradingView 同版瀏覽器診斷'])
    }
    if(strategyAccountCompared&&version<=4)for(const field of strategyAccountCompared.returns)
      entries.set(field,['此版本未宣告','TradingView 同版瀏覽器診斷'])
    if(strategyPositionsCompared&&version<=2)for(const name of strategyPositionFields)
      if(!entries.has(name))entries.set(name,['Variables','TradingView 同版瀏覽器匯出'])
    if(strategySizingCompared&&version<=4)entries.set('strategy.default_entry_qty',['此版本未宣告','TradingView 同版瀏覽器診斷'])
    if(windowMomentumCompared&&version<=3)entries.set('cmo',['此版本未宣告','TradingView 同版瀏覽器診斷'])
    if(trixCompared)entries.set(version<=4?'trix':'ta.trix',['此版本未宣告','TradingView 同版瀏覽器診斷'])
    if(plotStyles&&(version===2||version===4))
      entries.set(version===2?'stepline':'plot.style_stepline_diamond',['此版本未宣告','TradingView 同版瀏覽器診斷'])
    if(volumePressureCompared&&version<=3)for(const field of ['iii','wvad'])
      entries.set(field,['此版本未宣告','TradingView 同版瀏覽器診斷'])
    if(version<=2)for(const name of legacyCurrencies)entries.set(name,['Constants','TradingView 同版瀏覽器匯出'])
    if(taiwanDollar&&version<6)entries.set('currency.TWD',['此版本未宣告','TradingView 同版瀏覽器診斷'])
    if(taiwanDollar&&version<4)entries.set('syminfo.currency',['此版本未宣告','TradingView 同版瀏覽器診斷'])
    for (const item of behaviors) entries.set(item, ['執行語意', '官方使用手冊，逐版本核對'])
    if(version>=5)entries.set('use_bar_magnifier',['執行語意','官方策略手冊'])
    if(version>=5)for(const name of syntaxRows)entries.set(name,['語法','官方 Pine 語法手冊'])
    if(version===6)entries.set('calc_on_every_history_tick',['執行語意','官方策略手冊'])
    const reference = Object.entries(official.versions?.[version]?.groups || {})
      .flatMap(([kind, names]) => names.map(name => [name, [kind, '官方參考手冊']]))
    for (const [name] of reference) entries.delete(name)
    for (const [name, [kind, source]] of [...entries, ...reference].sort(([a], [b]) => a.localeCompare(b, 'en'))) {
      let [status, evidence] = colorEvidence(logs,version,kind,name,hash)??booleanEvidence(logs,version,kind,name,hash)??
        sortOrderEvidence(logs,version,kind,name,hash)??drawingCoordinateEvidence(logs,version,kind,name,hash)??
        orderConstantEvidence(strategyMatched,version,kind,name,hash)??evidenceFor(version, name)
      if(version>=5 && ['indicator','strategy'].includes(name) && declaredWindowVerified(logs,version,hash)){
        status=name==='indicator'?'已用原始分鐘行情核對宣告 calc_bars_count 的 40 根規格範例':
          '已測宣告 calc_bars_count、位置參數與下單的歷史起點'
        if(!nativeHistoricalFills)status+='，待同版本的原始輸出'
        evidence=name==='indicator'?'pine-language-parity.json · declarationWindow':'pine-worker.test.mjs · positional declaration metadata'
      }
      if(version>=5 && name==='indicator' && sessionMatched?.declarationTimeframes){
        status='宣告週期已據 AAPL 原始行情核對高低週期和兩種 gaps。其他輸出樣式、即時逐棒及同版宣告匯出待驗收'
        evidence=[evidence,'pine-session-parity.json · declarationTimeframes'].filter(Boolean).join(' · ')
      }
      if(version===4 && name==='study' && sessionMatched?.declarationTimeframes){
        status='宣告 resolution 已據 AAPL 匯出核對高低週期、預設與顯式 resolution_gaps。待 v4 原始宣告輸出及即時逐棒驗收'
        evidence='pine-session-parity.json · declarationTimeframes · v4'
      }
      if(version===5 && kind==='Constants' && ['barmerge.lookahead_on','barmerge.lookahead_off'].includes(name) && sessionMatched){
        status=name.endsWith('_on')?'已通過官方對照':'已用 AAPL 原始行情核對預設效果，待顯式 lookahead_off 的同版網頁輸出'
        evidence='pine-session-parity.json · '+sessionMatched.captures[0].reference+' · '+
          (name.endsWith('_on')?'c60, cd':'h60, d1')+' · '+name
      }
      if(version===5 && kind==='Constants' && name==='barmerge.gaps_off' && sessionMatched){
        status='已用 AAPL 原始行情核對預設效果，待顯式 gaps_off 的同版網頁輸出'
        evidence='pine-session-parity.json · '+sessionMatched.captures[0].reference+' · h60, d1 · gapConstants'
      }
      if(version===5 && kind==='Constants' && name==='barmerge.gaps_on' && sessionMatched){
        status='依原始小時 K 的時間核對開收棒與缺值位置，待含顯式 gaps_on 的同版匯出'
        evidence='pine-session-parity.json · gapConstants · hour_open, hour_close'
      }
      if(kind==='Constants' && nativeCapture &&
        (name.startsWith('color.')&&Object.hasOwn(nativeCapture.palette,name.slice(6)) || mergeConstants.has(name))){
        status='已通過官方對照'
        evidence='pine-session-parity.json · nativePaletteMerge · v'+version+' · '+name
      }
      if(['renko','pointfigure','ticker.renko','ticker.pointfigure'].includes(name) && seriesMatched){
        status='ATR 已用 2,475 根原始日 K 核對底層數列，磚與方格的完整原始序列待逐棒驗收'
        evidence='pine-series-parity.json · gridAtr · pine-worker.test.mjs'
      }
      if(seriesMatched?.nativeSyntheticCharts && name.startsWith('ticker.')===(version>=5) &&
         /^(?:ticker\.)?(heikinashi|linebreak|renko|kagi|pointfigure)$/.test(name)){
        const chart=name.split('.').at(-1)
        const scope=chart==='renko'?'固定格距的收盤價磚、時間及成交量':chart==='pointfigure'?'固定格距的 Close／HL 欄及交易時間':
          '開收時間、價格、成交量及合併設定'
        status=[status,'已用同版 TradingView 網頁匯出的 K 棒核對'+scope+'，其他設定及即時重算仍待驗收'].filter(Boolean).join('。')
        evidence=[evidence,'pine-series-parity.json · nativeSyntheticCharts · v'+version].filter(Boolean).join(' · ')
        if(chart==='renko' && seriesMatched.nativeSyntheticCharts.renkoModes?.captures.some(c=>c.version===version)){
          status+='。同版 OHLC 固定格距已核對歷史成磚、量與合併，並核對 BTCUSDT 投影成磚的收磚時間，ATR 格距、投影量與部分混合請求仍待驗收'
          evidence+=' · nativeSyntheticCharts.renkoModes'
        }
        if(seriesMatched.nativeSyntheticCharts.priceSizes && (chart==='renko'||chart==='pointfigure'||(chart==='kagi'&&version===6))){
          status+='。PercentageLTP 已用同版原碼執行及逐棒比對，混合請求與形成中資料仍待驗收'
          evidence+=' · nativeSyntheticCharts.priceSizes'
        }
        if(seriesMatched.nativeSyntheticCharts.gridParameters && (chart==='renko'||chart==='pointfigure')){
          status+='。ATR 小數期數截斷已核對同版原始碼，成磚格距仍有差異'
          evidence+=' · nativeSyntheticCharts.gridParameters'
        }
      }
      const volume=volumeMatched && volumeMatched.captures.find(c=>c.version===version)
      const volumeName=version>=5?name.replace(/^ta\./,''):name
      if(name===(version>=5?'ta.':'')+volumeName && volume && Object.hasOwn(volume.series,volumeName)){
        status=version<4?'已比對 v4 匯出的 299 根原始指標值，待同版本輸出':'已比對同版本 299 根原始指標值，其他商品、缺值與即時行為待核對'
        evidence='pine-volume-parity.json · '+volume.reference
      }
      if(sessionMatched && (version<=4 && name==='security' || version===5 && name==='session.islastbar_regular')){
        status=version<=4?'在相同 AAPL 行情重播舊版 security，預設與適用的顯式 lookahead 已核對 v5 匯出，待同版輸出':'已比對 1,000 根 AAPL 五分 K 的正常時段末棒，其他交易時段待核對'
        evidence='pine-session-parity.json'
      }
      if(nativeLegacyCalendar && version<=4 && name==='security'){
        status='已重播同版日 K／小時 K 的預設合併、休市、週月邊界及適用的顯式選項'
        evidence='pine-security-parity.json · nativeLegacyCalendar · v'+version
      }
      if(nativeLegacyRequestBudget && version<=4 && name==='security'){
        status+='。已核對 40 個相異請求的逐棒值與 41 個請求的編譯診斷'
        evidence+=' · nativeLegacyRequestBudget · v'+version
      }
      if(nativeLegacyRequestScopes && version>=2 && version<=4 && name==='security'){
        status+='。已核對重賦值、迴圈及條件區塊的資料請求'
        evidence+=' · nativeLegacyRequestBudget.scopes · v'+version
      }
      if(nativeLegacyRequestScopes && version===4 && ['financial','dividends','earnings','splits','quandl'].includes(name)){
        status+='。已核對條件區塊直接呼叫的原生編譯診斷'
        evidence=[evidence,'pine-security-parity.json · nativeLegacyRequestBudget.scopes · v4-'+name+'-if'].filter(Boolean).join(' · ')
      }
      const observed=historicalColumns.get(version+'/'+name)
      if(observed && !(kind==='Variables' && ['tr','vwap'].includes(name))){
        status=version===5
          ? ['for','break','continue'].includes(name)
            ? '已用相同日線行情逐棒核對原始 v5 腳本，其他迴圈種類、回傳與即時執行待核對'
            : '已比對原始 v5 策略逐棒紀錄，其他交易條件待驗收'
          : '已重播原始腳本，暖機、缺值及逐棒數值已比對 v5 參考，待同版匯出'
        evidence='pine-legacy-parity.json · '+observed.join(' · ')
      }
      if(version===1 && name==='for'){
        if(nativeSession){
          status='已通過官方對照'
          evidence='pine-session-parity.json · nativePaletteMerge.rejectedV1 · 顯式與預設 v1'
        }else if(legacyMatched){
          status='已依版本規格重播 v1 拒編，待 TradingView 網頁同版診斷'
          evidence='數值 for 在 v2 才引入 · '+loopVersionRule+' · pine-legacy-parity.json · rejectedV1Loops'
        }
      }
      if(legacyMatched && version===3 && name==='運算子與優先序'){
        status='已測 v3 三元運算的雙分支計算，2,475 根依官方規格重算，待同版匯出'
        evidence='pine-legacy-parity.json'
      }
      if(legacyCapture){
        const oldLiteral=(version<=2&&kind==='關鍵字')||(version>=3&&kind==='Variables')
        const boolLiteral=version<=3&&kind==='關鍵字'&&['true','false'].includes(name)
        const nativeRef='pine-legacy-parity.json · nativeLegacy · '+legacyCapture.id+' · '
        if(boolLiteral || (oldLiteral&&name==='na')){
          status='已通過官方對照'
          evidence=nativeRef+(boolLiteral?name+'_iff':'literal_na')
        }else if(['Functions','內建'].includes(kind)&&Object.hasOwn(legacyPlots,name)){
          status='已在 1,261 根台積電日 K 上逐棒核對同版原始匯出，其他參數、型別與即時情形待驗收'
          evidence=[evidence,nativeRef+legacyPlots[name].join(', ')].filter(Boolean).join(' · ')
        }else if(name==='for' && version>=2 && ['Keywords','關鍵字'].includes(kind)){
          status='已用同版 TradingView 匯出逐棒核對升冪、降冪、步進及序列結束值，其他迴圈情形待驗收'
          evidence=nativeRef+'loop_up, loop_down, loop_range'
        }else if((name==='?:' && kind==='Operators') || name==='運算子與優先序'){
          status='三元運算已用同版 TradingView 匯出核對有狀態運算及缺值，其他型別、優先序與即時情形待驗收'
          evidence=[evidence,nativeRef+'sma_ternary, ema_ternary'].filter(Boolean).join(' · ')
        }
      }
      let columns=version===6 && Object.hasOwn(languageColumns,name) && languageColumns[name]
      if(kind==='Types')columns=false
      if(version===6 && kind==='Variables' && name==='time')columns=['time']
      if(kind==='Variables' && name==='time_close')columns=false
      if(columns && language?.bars===2500 && columns.every(k=>language.checks?.[k]?.compared===2500 && language.checks[k].differences===0)){
        status='已比對 v6 原始碼在 2,500 根已收棒分鐘 K 的指定輸出，其他輸入與執行條件待核對'
        evidence='pine-language-parity.json · '+columns.join(', ')
      }
      if(version===5 && matrixDefaultsMatched && ['matrix.submatrix','matrix.concat'].includes(name)){
        status=name==='matrix.submatrix'
          ? '已核對 v5 省略切片端點的同版矩陣尺寸，區間、缺值及淺拷貝另有本機測試，待更多同版輸出'
          : '已核對 v5 串接後的列數、欄值、回傳參照及第二個矩陣，其他型別與空矩陣待同版輸出'
        evidence='pine-language-parity.json · matrixDefaults · '+(name==='matrix.submatrix'?'f9, f9c':'g1, g2, g3, g4, g5')
      }
      if(version>=5 && ['array.get','array.set','array.insert','array.remove'].includes(name)){
        status='已測 '+(version===5?'v5 拒絕負索引':'v6 可從陣列尾端取得或修改元素')
        evidence='pine-worker.test.mjs · https://www.tradingview.com/pine-script-docs/migration-guides/to-pine-version-6/#negative-indices-in-arrays'
        const columns=['ni_get-1','ni_get-5','ni_removed','ni_after']
        if(version===6 && columns.every(column=>language?.checks?.[column]?.compared===2500 && language.checks[column].differences===0)){
          status+='，已逐棒核對原始紀錄，其他引數及型別待驗'
          evidence+=' · pine-language-parity.json · '+columns.join(', ')
        } else status+='，其他引數及型別待驗'
      }
      if(version===5 && name==='array.get' && unusedArrayReadMatched){
        status+='。已核對兩支原始越界腳本，包含未使用讀取與索引棒 10 的首次錯誤'
        evidence+=' · pine-language-parity.json · unusedArrayRead'
      }
      if(arraysCompared&&version>=4&&name.startsWith('array.')){
        const method=name.slice('array.'.length)
        const stats=dailyArrayStats.has(method)||version>=5&&modernArrayStats.has(method)
        const changes=dailyArrayChanges.has(method)||version>=5&&modernArrayChanges.has(method)
        if(stats||changes){
          if(status!=='已通過官方對照'){
            const detail=stats?'已用相同台積電日 K 核對浮點陣列的統計與缺值，其他型別及即時更新待驗收':
              '已用相同台積電日 K 核對陣列操作，其他型別、邊界及即時更新待驗收'
            status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          }
          evidence=[evidence,'pine-taiwan-arrays.json · '+(stats?'stats':'mutation')+'-v'+version].filter(Boolean).join(' · ')
        }
      }
      if(collectionsCompared&&version>=5){
        const method=name.split('.')[1]
        const matrix=name.startsWith('matrix.')
        const map=name.startsWith('map.')&&mapOperations.has(method)
        const shape=matrix&&matrixShape.has(method), algebra=matrix&&matrixAlgebra.has(method)
        if(map||shape||algebra){
          const eigen=['eigenvalues','eigenvectors'].includes(method)
          const detail=eigen?'已用相同台積電日 K 核對二至四階實矩陣的特徵值、方向及複數成對輸出，其他形狀與數值邊界待驗':
            map?'已核對台積電日 K 的浮點映射、插入次序、歷史及物件參照，其他型別與即時更新待驗':
            shape?'已核對台積電日 K 的矩陣結構、整數初始缺值及複本行為，其他形狀與即時更新待驗':
              '已核對台積電日 K 形成的矩陣數值，其他形狀、型別與數值邊界待驗'
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          const cases=eigen?['algebra','spectral','complex','dense']:method==='pinv'?['algebra','spectral']:[map?'map':shape?'shape':'algebra']
          evidence=[evidence,'pine-taiwan-collections.json · '+cases.map(key=>key+'-v'+version).join(', ')].filter(Boolean).join(' · ')
        }
      }
      if(version===5 && securityMatched && ['request.security','request.security_lower_tf'].includes(name)){
        status='已逐棒對照 1,000 根五分 K 的一分陣列、一小時行情與 calc_bars_count，其他時段與請求組合待核對'
        evidence='pine-security-parity.json'
        if(name==='request.security'){
          status+='。原始 v5 42 分、日與週請求已依手冊及相同行情重播，待該腳本 TradingView 匯出'
          evidence+=' · requestCounts.v5'
        }
        if(depthMatched){
          status+='。另比對 276 根取樣棒及同棒兩次即時狀態的歷史共用'
          evidence+=' · pine-request-depth-parity.json'
        }
      }
      if(version===6 && securityMatched && name==='request.security'){
        status+=requestBudgetCompared?'。64 個不同請求的邊界已有本站重播，待同窗 TradingView 匯出':
          '。已依手冊核對重複呼叫與 40／64 個不同請求的邊界，待同窗 TradingView 匯出'
        evidence+=' · pine-security-parity.json · requestCounts.v6'
      }
      if(requestBudgetCompared && version>=5 && ['request.security','request.security_lower_tf','request.currency_rate','request.splits',
        '跨週期 gaps 與 lookahead'].includes(name)){
        const details=name==='request.security'?'重複、別名、函式作用域及跨股迴圈的請求計數':
          name==='request.currency_rate'?'混合配額和同幣匯率計數':
          version===5?'固定跨週期、低週期及拆股請求的共同配額':'合併選項、低週期與拆股請求的配額'
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,
          '已用台股日 K 的原生輸出核對 '+details+'，包含 40 筆上限'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-request-budget.json · v'+version].filter(Boolean).join(' · ')
      }
      if(nestedRequestsCompared && version>=5 && name==='request.security'){
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,
          '已用相同台股日 K 核對巢狀請求的商品繼承、主圖共用與 40 筆上限'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-nested-requests.json · v'+version].filter(Boolean).join(' · ')
      }
      if((version===5||version===6) && securityMatched && name==='request.security'){
        status+='。已依手冊核對動態請求的作用域限制、首次即時切換與函式庫週 K'
        evidence+=' · dynamicRequests'
      }
      if(version>=5 && securityMatched?.tradingViewArguments &&
        (['request.security','array.push'].includes(name) || version===6&&name==='request.security_lower_tf' ||
          kind==='Variables'&&['time','time_close'].includes(name))){
        status+='。已用台積電與 0050 日 K 逐棒重播 TradingView 網頁實際輸出'
        evidence=[evidence,'pine-security-parity.json · tradingViewArguments'].filter(Boolean).join(' · ')
      }
      const intrabarName=version<5?name==='security':['request.security','request.security_lower_tf'].includes(name)
      if(intrabarName && securityMatched?.nativeIntrabars && status!=='已通過官方對照'){
        const scope=name==='request.security_lower_tf'?'逐棒核對跨越主圖邊界的低週期陣列、歷史暖機與無效週期':
          '逐棒核對跨越主圖邊界的低週期合併與本版預設行為'
        status=[status==='待逐項對照'?'':status,scope+'，其他週期組合及即時情況待驗收'].filter(Boolean).join('。')
        evidence=[evidence,'pine-security-parity.json · nativeIntrabars · v'+version].filter(Boolean).join(' · ')
      }
      if(intrabarName && securityMatched?.nativeIntrabarGaps && status!=='已通過官方對照'){
        status+=name==='request.security_lower_tf'?
          '。跨市場休市期間的空陣列與無效商品的 na ID 已逐棒核對':
          '。跨市場歷史休市空窗與收盤邊界已逐棒核對'
        evidence=[evidence,'pine-security-parity.json · nativeIntrabarGaps · v'+version].filter(Boolean).join(' · ')
      }
      if(version===5 && intrabarName && securityMatched?.nativeV5Boundary && status!=='已通過官方對照'){
        status+='。已用相同交易所行情核對低週期即時開棒、收棒及重載'
        evidence=[evidence,'pine-security-parity.json · nativeV5Boundary'].filter(Boolean).join(' · ')
      }
      if(version===6 && intrabarName && securityMatched?.nativeV6Boundary && status!=='已通過官方對照'){
        status+='。已用相同交易所行情逐次核對低週期即時開收棒、重載及主圖相同時的子棒變更'
        evidence=[evidence,'pine-security-parity.json · nativeV6Boundary'].filter(Boolean).join(' · ')
      }
      if(name==='request.security_lower_tf' && securityMatched?.twseIntrabarRecheck && status!=='已通過官方對照'){
        status+='。原生圖表與跨市場重新匯出均缺少台積電 09:58 子棒，先前來源差異待釐清'
        evidence=[evidence,'pine-security-parity.json · twseIntrabarRecheck'].filter(Boolean).join(' · ')
      }
      if(version===6 && intrabarName && securityMatched?.nativeLiveIntrabars && status!=='已通過官方對照'){
        status+='。已在四次原生即時更新核對前一根主圖期間開盤的兩分 K'
        evidence=[evidence,'pine-security-parity.json · nativeLiveIntrabars'].filter(Boolean).join(' · ')
      }
      if(version===6 && nativeCapture && name==='request.security'){
        status+='。以同一批台積電日 K 和週 K 對上 TradingView 的週 K 函式輸出'
        evidence=[evidence,'pine-session-parity.json · nativePaletteMerge.guard'].filter(Boolean).join(' · ')
      }
      if(cashFlowCapture && name==='request.financial'){
        status+='。已在 1,261 根台積電日 K 上用同一來源驗證四種會計期間及兩種 gaps，本站財報來源差異待核對'
        evidence=[evidence,'pine-dataset-syntax.json · nativeCashFlows'].filter(Boolean).join(' · ')
      }
      if(cashFlowCapture && name==='log.info'){
        status+='。已核對台積電財報腳本在資料讀取後輸出的 31 則原生日誌'
        evidence=[evidence,'pine-dataset-syntax.json · nativeCashFlows'].filter(Boolean).join(' · ')
      }
      if(nativeFiscalStatements && version>=4 && name===(version===4?'financial':'request.financial')){
        const scope=version===6?'日、週、月、五分與一小時 K 及跨商品':'日 K'
        status=[status,'已用 TradingView 網頁匯出重播台積電財報的'+scope+'，本站申報來源與部分欄位仍待驗收'].filter(Boolean).join('。')
        evidence=[evidence,'pine-dataset-syntax.json · nativeFiscalStatements · v'+version].filter(Boolean).join(' · ')
      }
      if(tsmcFiscalPeriodsCompared&&version>=4&&name===(version===4?'financial':'request.financial')){
        status+='。台積電日 K 已用本站資料逐棒核對營收、稅前淨利與淨利的 FY、TTM 及六個科目的 FH 缺值'
        if(version===6)status+='，同起點的 60 分 K 首棒亦相符'
        evidence=[evidence,'pine-tsmc-fiscal-periods.json · v'+version].filter(Boolean).join(' · ')
      }
      if(version===4 && strategyMatched && ['strategy.entry','strategy.order','strategy.close','strategy.close_all'].includes(name)){
        status='已比對 v4 策略在相同行情的九筆交易，其他訂單及參數待核對'
        evidence='pine-strategy-parity.json · harness_strategy_v4_long.pine'
      }
      if(version===5 && strategyMatched && kind==='Constants' && name==='strategy.oca.cancel'){
        status='已核對 v5 以停損單反手的原始策略，並用相同行情驗證群組名稱的影響。同一 tick 成交與收盤的官方逐筆輸出待核對'
        evidence='pine-strategy-parity.json · harness_strategy_exit_mix.pine · ocaCancel'
      }
      if(version===6 && marginMatched && ['strategy.margin_liquidation_price','strategy.commission.percent','strategy.equity',
        'strategy.netprofit','strategy.openprofit','strategy.closedtrades','strategy.closedtrades.profit','strategy.closedtrades.commission',
        'strategy.closedtrades.exit_comment','strategy.closedtrades.exit_price','strategy.closedtrades.entry_price'].includes(name)){
        status='已比對 v6 保證金策略的 8,127 根分鐘 K、218 筆平倉及 20 筆強制平倉，其他參數與交易條件待驗收'
        evidence='pine-margin-parity.json'
        if(kind==='Constants' && name==='strategy.commission.percent'){
          status='已通過官方對照'
          evidence+=' · '+marginMatched.captures[0].reference+' · commissionPercent'
        }
      }
      if(version===5 && drawingMatched && ['line.new','line.all','label.new','label.all','linefill.new','linefill.all'].includes(name)){
        status='已比對 v5 配額為 10 時的物件數量，其他配額、物件座標與樣式待核對'
        evidence='pine-drawing-limits.json'
      }
      if(version===6&&taScripts.has(name)){
        status=(evidence?status+'。':'')+'含此內建的 v6 腳本已逐棒核對，其他參數與執行路徑待驗收'
        evidence=[evidence,'pine-ta-parity.json · '+taScripts.get(name).join(', ')].filter(Boolean).join(' · ')
      }
      if(monthlyCapture && status!=='已通過官方對照'){
        const functionName=version<=4 ? name : name==='math.sum' ? 'sum' : name.startsWith('ta.') ? name.slice(3) : ''
        let columns=[]
        if(['內建','Functions'].includes(kind) && Object.hasOwn(monthlyPlots,functionName))
          columns=monthlyPlots[functionName].filter(column=>Object.hasOwn(monthlyCapture.checks,column))
        if(name==='歷史逐棒執行' && kind==='執行語意')columns=['count','bar_open']
        if(name==='time' && ['內建','Variables'].includes(kind))columns=['bar_open']
        if(name==='[]' && kind==='Operators')columns=['open_back']
        if(columns.length){
          let monthlyStatus='已從第一根台積電月 K 逐棒核對 '+monthlyCapture.bars+' 根同版原始數值、時間與缺值'
          const diagnostics=nativeMonthly.diagnostics.filter(d=>d.version===version &&
            (functionName==='highest' && d.id.startsWith('series-highest-') || functionName==='offset' && d.id.includes('-offset-')))
          if(diagnostics.length)monthlyStatus+='，並比對 '+diagnostics.length+' 則同版診斷'
          status=[status==='待逐項對照'?'':status,monthlyStatus+'，其他參數與即時執行待驗收'].filter(Boolean).join('。')
          const cases=[...columns,...diagnostics.map(d=>d.id)].join(', ')
          evidence=[evidence,'pine-legacy-parity.json · nativeMonthly · v'+version+' · '+cases].filter(Boolean).join(' · ')
        }
      }
      if(realtimeCapture && status!=='已通過官方對照'){
        const stateChecked=kind==='Variables' && ['isnew','isconfirmed','ishistory','isrealtime','islast','islastconfirmedhistory']
          .some(state=>name==='barstate.'+state)
        const candleChecked=kind==='Variables' && ['time','time_close','open','high','low','close','volume'].includes(name)
        const calculationChecked=kind==='Functions' && ['ta.ema','ta.sma','ta.cum','ta.highest','log.info'].includes(name)
        const keywordChecked=kind==='Keywords' && ['var','varip'].includes(name)
        const executionChecked=kind==='執行語意' && ['即時更新與 rollback','var 與歷史序列'].includes(name)
        if(stateChecked || candleChecked || calculationChecked || keywordChecked || executionChecked || kind==='Operators' && name==='[]'){
          const count=realtimeCapture.tickCounts.reduce((n,t)=>n+t,0)
          const scope=version===6&&name==='ta.ema'?'該窗驗證 EMA 暖機缺值':'涵蓋開棒、更新、收棒及重載'
          status=[status==='待逐項對照'?'':status,
            '已核對 '+count+' 次同版 TradingView 指標即時執行，'+scope+'，其餘執行情況待驗收'].filter(Boolean).join('。')
          evidence=[evidence,'pine-session-parity.json · nativeRealtime · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(nativeSessionClocks && status!=='已通過官方對照' && ['time','time_close'].includes(name) &&
         (kind==='Functions' || kind==='內建' && version<3 || version===4 && name==='time_close' && kind==='Variables')){
        const scope=version<5?'已逐棒核對 BTCUSDT 一小時圖的星期與自訂時段':
          '已逐棒核對台積電五分 K、一小時 K 的自訂時段、時區與高週期邊界'
        status=[status==='待逐項對照'?'':status,scope+'，其他圖種及執行組合待驗收'].filter(Boolean).join('。')
        evidence=[evidence,'pine-session-parity.json · nativeSessionClocks · v'+version].filter(Boolean).join(' · ')
      }
      if(liveBrokerCapture && status!=='已通過官方對照' && [
        '策略成交模型、滑價、費用與數量','strategy.entry','strategy.close','strategy.position_size','strategy.position_avg_price',
        'strategy.netprofit','strategy.openprofit','strategy.equity','strategy.opentrades','strategy.opentrades.entry_time',
        'strategy.opentrades.entry_price','strategy.closedtrades','strategy.closedtrades.entry_time','strategy.closedtrades.exit_time',
        'strategy.closedtrades.entry_price','strategy.closedtrades.exit_price','strategy.closedtrades.size','strategy.closedtrades.profit',
        'strategy.closedtrades.commission',
      ].includes(name)){
        status=[status==='待逐項對照'?'':status,'已核對同版的一分 K 市價成交、費用、損益及重載結果，其他交易條件待驗收']
          .filter(Boolean).join('。')
        evidence=[evidence,'pine-strategy-parity.json · nativeLiveBroker · v'+version].filter(Boolean).join(' · ')
      }
      if([5,6].includes(version) && nativeFillRecalc && status!=='已通過官方對照' && [
        '策略成交模型、滑價、費用與數量','strategy','strategy.entry','strategy.close','barstate.isnew','barstate.isconfirmed',
        'var','varip','即時更新與 rollback',
      ].includes(name)){
        status=[status==='待逐項對照'?'':status,'已用同版原始碼核對成交後重算、收棒與重載的市價單，其他訂單組合待驗收']
          .filter(Boolean).join('。')
        evidence=[evidence,'pine-strategy-parity.json · nativeFillRecalc · v'+version].filter(Boolean).join(' · ')
      }
      if(version===6 && strategyMatched?.nativeSecondaryBroker && status!=='已通過官方對照' && [
        '策略成交模型、滑價、費用與數量','即時更新與 rollback','strategy','strategy.entry','strategy.close',
        'strategy.position_size','strategy.position_avg_price','strategy.netprofit','strategy.closedtrades.entry_price',
        'strategy.closedtrades.exit_price','strategy.closedtrades.profit','strategy.closedtrades.commission',
      ].includes(name)){
        status=[status==='待逐項對照'?'':status,
          '已逐次核對子棒更新期間的待成交狀態、新高或新低的市價成交及損益，同時刷新兩個價位與其他訂單類型待驗收']
          .filter(Boolean).join('。')
        evidence=[evidence,'pine-strategy-parity.json · nativeSecondaryBroker · nativeFillCallback'].filter(Boolean).join(' · ')
      }
      if(version===6 && name==='calc_on_every_history_tick'){
        status=nativeHistoricalFills?'已直接核對 TradingView 的執行方案限制。每個歷史 tick 的執行待實作與逐棒驗收':
          '每個歷史 tick 的執行待實作與逐棒驗收'
        if(nativeHistoricalFills)evidence='pine-strategy-parity.json · nativeHistoricalFills · nativeRestriction'
        if(closeOcaCompared){
          status='已在台積電日 K 核對 TradingView 的執行方案限制。每個歷史 tick 的執行待實作與逐棒驗收'
          evidence=[evidence,'pine-taiwan-close-oca.json · restriction'].filter(Boolean).join(' · ')
        }
      }
      if(version>=5 && name==='use_bar_magnifier'){
        status='低週期成交模擬待實作與逐棒驗收'
        if(version===6 && nativeConditionalOrders){
          status='已直接核對 TradingView 的方案限制。'+status
          evidence='pine-strategy-parity.json · nativeConditionalOrders · magnifierRestriction'
        }
      }
      if(version>=5 && nativeConditionalOrders && status!=='已通過官方對照' && [
        '策略成交模型、滑價、費用與數量','strategy','strategy.entry','strategy.order','strategy.cancel_all','strategy.oca.cancel',
        'strategy.position_size','strategy.position_avg_price','strategy.netprofit','strategy.opentrades.entry_id',
        'strategy.opentrades.entry_time','strategy.closedtrades.entry_id','strategy.closedtrades.entry_price','request.security_lower_tf',
      ].includes(name)){
        const summary=name==='request.security_lower_tf'?'已在同版條件單策略逐棒核對 515 根一分 K':
          '已逐棒核對歷史限價、停損、停損限價和互斥委託，其餘設定及即時情況待驗收'
        status=[status==='待逐項對照'?'':status,summary].filter(Boolean).join('。')
        evidence=[evidence,'pine-strategy-parity.json · nativeConditionalOrders · v'+version].filter(Boolean).join(' · ')
      }
      if([5,6].includes(version)&&closeOcaCompared&&status!=='已通過官方對照'&&[
        '策略成交模型、滑價、費用與數量','strategy','strategy.order','strategy.close_all',
        ...(version===6?['strategy.entry']:[]),
        'strategy.oca.cancel','strategy.oca.reduce','strategy.oca.none','process_orders_on_close','backtest_fill_limits_assumption',
        'strategy.position_size','strategy.position_avg_price','strategy.opentrades','strategy.closedtrades',
        'strategy.netprofit','strategy.equity','strategy.opentrades.entry_id','strategy.opentrades.entry_time',
        'strategy.opentrades.entry_price','strategy.opentrades.size','strategy.closedtrades.entry_id',
        'strategy.closedtrades.entry_time','strategy.closedtrades.entry_price','strategy.closedtrades.exit_id',
        'strategy.closedtrades.exit_time','strategy.closedtrades.exit_price','strategy.closedtrades.size','strategy.closedtrades.profit',
      ].includes(name)){
        const detail=version===5?'收盤多單市價與限價':'開收盤市價、收盤停損與多空限價'
        status=[status==='待逐項對照'?'':status,
          '已用相同台積電日 K 逐棒核對'+detail+'的 OCA、限價驗證與逐筆成交。其他週期與即時情況待驗收']
          .filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-close-oca.json · v'+version].filter(Boolean).join(' · ')
      }
      if([5,6].includes(version)&&stopLimitCompared&&status!=='已通過官方對照'&&[
        '策略成交模型、滑價、費用與數量','strategy','strategy.entry','strategy.order','strategy.cancel_all','strategy.close_all',
        'strategy.position_size','strategy.position_avg_price',
        'strategy.opentrades','strategy.closedtrades','strategy.netprofit','strategy.equity',
        'strategy.opentrades.entry_id','strategy.opentrades.entry_time','strategy.opentrades.entry_price','strategy.opentrades.size',
        'strategy.closedtrades.entry_id','strategy.closedtrades.entry_time','strategy.closedtrades.entry_price',
        'strategy.closedtrades.exit_id','strategy.closedtrades.exit_time','strategy.closedtrades.exit_price',
        'strategy.closedtrades.size','strategy.closedtrades.profit',
      ].includes(name)){
        status=[status==='待逐項對照'?'':status,
          '已用同一批台積電日 K 與一分 K 核對多空停損限價、跨棒保留觸發、跳空、零或一個跳動點的限價驗證與逐筆成交。即時及其他設定待驗收']
          .filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-stop-limit.json · v'+version].filter(Boolean).join(' · ')
      }
      if(version<=4&&legacyStopLimitCompared&&status!=='已通過官方對照'&&[
        '策略成交模型、滑價、費用與數量','strategy','strategy.entry','strategy.order','strategy.cancel_all','strategy.close_all',
        'strategy.position_size','strategy.position_avg_price','strategy.opentrades','strategy.closedtrades',
        'strategy.netprofit','strategy.equity',
      ].includes(name)){
        const execution=version===4?'次棒與收盤':'次棒'
        status=[status==='待逐項對照'?'':status,
          '已用相同台積電日 K 核對 when 條件取消、'+execution+'的停損限價、零或一個跳動點的限價驗證及成交後重算。其他週期與即時情況待驗收']
          .filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-legacy-stop-limit.json · v'+version].filter(Boolean).join(' · ')
      }
      if([5,6].includes(version) && nativeHistoricalFills && status!=='已通過官方對照'){
        const window=['indicator','barstate.ishistory','barstate.isfirst','barstate.islast','barstate.islastconfirmedhistory'].includes(name)
        const broker=['策略成交模型、滑價、費用與數量','strategy','strategy.entry','strategy.close','strategy.exit',
          'strategy.closedtrades.exit_price','strategy.closedtrades.commission','strategy.netprofit',
          'barstate.isnew','barstate.isconfirmed','var','varip','歷史逐棒執行'].includes(name)
        if(window||broker){
          status=[status==='待逐項對照'?'':status,window?'已用同版日誌核對計算起點、載入形成中棒及隨後更新':
            '已用同版日誌核對歷史成交回呼、立即平倉價、滑價與損益，其他組合待驗收'].filter(Boolean).join('。')
          evidence=[evidence,'pine-strategy-parity.json · nativeHistoricalFills · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(exitsCompared&&['策略成交模型、滑價、費用與數量','strategy','strategy.entry','strategy.exit','strategy.cancel_all','strategy.close_all',
        'strategy.position_size','strategy.position_avg_price','strategy.opentrades','strategy.closedtrades','strategy.netprofit','strategy.equity'].includes(name)){
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,
          '已用同一批台積電日 K 核對限價出場、移動停損改單、分批平倉與交易明細'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-exits.json · v'+version].filter(Boolean).join(' · ')
      }
      if(minuteExitsCompared && (['策略成交模型、滑價、費用與數量','strategy','strategy.entry','strategy.exit','strategy.cancel_all','strategy.close_all',
        'strategy.position_size','strategy.position_avg_price','strategy.opentrades','strategy.closedtrades','strategy.netprofit','strategy.equity'].includes(name) ||
        version>=5 && kind==='Variables' && name==='time_close')){
        const period=version===6?'六種分鐘 K':'一分 K'
        const result=name==='time_close'?'收棒時間':'停損限價、移動停損、成交後重算與逐筆進出場分鐘'
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,
          '已用相同台積電'+period+' 核對'+result].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-minute-exits.json · v'+version].filter(Boolean).join(' · ')
      }
      if(version>=4 && nativeCompanyEvents && status!=='已通過官方對照'){
        const requestPrefix=version===4?'':'request.'
        const action=[requestPrefix+'dividends',requestPrefix+'splits','dividends.gross','dividends.net','splits.numerator','splits.denominator'].includes(name)
        const eps=[requestPrefix+'earnings','earnings.actual','earnings.estimate','earnings.standardized'].includes(name)
        const actual=nativeActualEarnings&&[requestPrefix+'earnings','earnings.actual'].includes(name)
        if(action||eps||version===4 && name==='time_close'){
          const actualScope='台積電日 K 和 1、5、15、60 分鐘 K 的實際 EPS 已逐棒相符，其他商品、週期和時段待驗收'
          const observation=action?'已逐棒核對台積電與 0050 股利、缺值與分割的日 K、一小時 K 及四種合併設定，其他資料來源與時段待驗收':
            actual?actualScope:
            eps?'已保存 TradingView 原生盈餘匯出，本站仍需同口徑的可核對來源':
            '已核對日 K 與一小時 K 的實際收棒時間，其他週期與函式引數待驗收'
          status=[status==='待逐項對照'?'':status,observation].filter(Boolean).join('。')
          const reportSection=actual?'nativeActualEarnings':'nativeCompanyEvents'
          evidence=[evidence,'pine-dataset-syntax.json · '+reportSection+' · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(version>=4 && corporateCalendarCompared && status!=='已通過官方對照'){
        const prefix=version===4?'':'request.'
        const splits=[prefix+'splits','splits.numerator','splits.denominator'].includes(name)
        const dividends=[prefix+'dividends','dividends.gross','dividends.net'].includes(name)
        const merge=name==='跨週期 gaps 與 lookahead'
        if(splits || dividends || merge){
          const observation=merge?'已用同版匯出核對歷史股利與拆股在日、週、月及六種分鐘週期的合併':
            splits?'已逐棒核對 0050、00662 和 0056 拆股與本站資料，其他商品與即時更新待驗收':
            name==='dividends.net'?'已逐棒核對原生淨股利與缺值，本站獨立稅後資料仍待補':
            '已逐棒核對 0050 與台積電跨週期稅前股利、公告金額精度，以及 0050 月 K 首棒的股利落點'
          status=[status==='待逐項對照'?'':status,observation].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-corporate-calendar.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(numericCapture&&status!=='已通過官方對照'){
        const numericName=version>=5?name.match(/^math\.(\w+)$/)?.[1]:name
        const reference='pine-language-parity.json · nativeNumeric · v'+version
        if(kind==='Constants'&&version>=4&&/^math\.(e|phi|pi|rphi)$/.test(name)){
          status='已通過官方對照'
          evidence=reference
        }else {
          const column=numericName&&mathChecks[numericName]
          const numericFunction=['Functions','內建'].includes(kind)&&column&&numericCapture.checks['pn'+version+'_'+column]
          const numericOperator=kind==='Operators'&&['*','/','%','==','!=','<','<=','>','>='].includes(name)
          if(numericFunction||numericOperator){
            const result=numericName==='random'?'固定種子的產生序列、函式分支與浮點有效位數已逐棒核對，無種子及即時更新待驗收':
              '已逐棒核對數值、缺值與邊界樣本，其他型別、參數及即時執行待驗收'
            status=[status==='待逐項對照'?'':status,result].filter(Boolean).join('。')
            evidence=[evidence,reference].filter(Boolean).join(' · ')
          }
        }
      }
      if(kind==='Constants'&&name.startsWith('currency.')&&Object.hasOwn(currencyConstants??{},name.slice(9))){
        status=taiwanV6?'已在 BTCUSDT 圖表核對幣別值，待台股 v6 原生對照':'已通過官方對照'
        evidence='pine-dataset-syntax.json · nativeCurrencyRates · constants · v'+version
      }
      if(version<=4&&legacyCurrencies.has(name)){
        status='已通過官方對照'
        evidence='pine-taiwan-currency-literals.json · v'+version+' · names, literals'
      }
      if(version<=4&&legacyCurrencies.size&&['==','!=','+'].includes(name)){
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,'台積電日 K 已核對字串引號、幣別常數、串接、輸入及函式回傳值'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-currency-literals.json · v'+version].filter(Boolean).join(' · ')
      }
      if(version===5 && kind==='Constants' && name.startsWith('currency.') &&
        Object.hasOwn(nativeCalendarMerge?.currency.values??{},name.slice(9))){
        status='已通過官方對照'
        evidence='pine-security-parity.json · nativeCalendarMerge · currency · v5'
      }
      if(nativeCurrencyRates && version>=5 && name==='request.currency_rate'){
        status+='。已用相同 OHLCV 與來源報價逐棒重播 USD／TWD 雙向匯率、大小寫、空字串與無效代碼，其他幣別及即時切換待驗收'
        evidence+=' · pine-dataset-syntax.json · nativeCurrencyRates · v'+version
      }
      if(nativeEconomic && version>=5 && name==='request.economic'){
        status+='。台美 10 組資料已逐棒核對歷史合併，大小寫、無效代碼與五種同版診斷一致。已接入台美政策利率、美國 CPI 與非農。台灣 CPI、年增率與季調失業率使用主計總處發布版本，與 TradingView 仍有 74 筆月值差異'
        evidence+=' · pine-dataset-syntax.json · nativeEconomic · v'+version
      }
      if(nativeEconomic && version>=5 && name==='request.security' && status!=='已通過官方對照'){
        status+='。台美政策利率的本站日線已核對開收棒、開高低收與缺值。美國 CPI 和非農的日線已核對時間、收價與歷史落棒。台灣物價與失業率日線已核對開收棒時間，收價仍有來源差異'
        evidence+=' · pine-dataset-syntax.json · nativeEconomic · v'+version
      }
      if(nativePriceCurrency && version>=5 && ['request.security','request.security_lower_tf'].includes(name) && status!=='已通過官方對照'){
        const scope=name==='request.security'
          ? (version===6?'同圖、':'')+'跨商品日週 K、開收棒時序及換匯後的運算式'
          : '一小時陣列、休市空陣列'+(version===6?'及等週期陣列':'')
        status+='。以原生台積電行情核對美元換算的'+scope+'，即時更新及其他來源待驗收'
        evidence+=' · pine-security-parity.json · nativePriceCurrency · v'+version
      }
      if(nativeCalendarMerge && version>=5 && status!=='已通過官方對照' &&
        (name==='request.security'||/^barmerge\.(?:gaps|lookahead)_(?:on|off)$/.test(name))){
        status+='。已用同版原生行情核對日 K／小時 K 的週月邊界、外匯跨日、缺值與四種合併設定'
        evidence+=' · pine-security-parity.json · nativeCalendarMerge · v'+version
      }
      if(nativeLegacyCalendar && version<=4 && /^barmerge\.(?:gaps|lookahead)_(?:on|off)$/.test(name)){
        const rejected=nativeLegacyCalendar.diagnostics.find(d=>d.version===version&&d.kind==='identifier'&&d.token===name)
        if(rejected){
          status='已通過官方對照'
          evidence='pine-security-parity.json · nativeLegacyCalendar · 同版拒編 · '+rejected.id
        } else if(version>=3 && status!=='已通過官方對照'){
          status='已用同版圖表匯出核對此常數在 security() 的日 K／小時 K 合併，其他用法待驗收'
          evidence='pine-security-parity.json · nativeLegacyCalendar · v'+version
        }
      }
      if(nativeLegacyLoopTransfers && version>=2 && version<=4 && ['security','for','break','continue'].includes(name) &&
         status!=='已通過官方對照'){
        status+='。已核對跳轉時的 40 請求邊界、迴圈回傳值及同版診斷'
        evidence=[evidence,'pine-security-parity.json · nativeLegacyRequestBudget.transfers · v'+version].filter(Boolean).join(' · ')
        if(version===4&&nativeLegacyRequestExtraction){
          status+='。已逐棒核對複合函式、巢狀迴圈、具名參數及以變數回傳的請求元組'
          evidence+=' · nativeLegacyRequestBudget.extraction · v4'
        }
      }
      if(nativeRequestTuples&&status!=='已通過官方對照'&&(version===4?name==='security':version>=5&&name==='request.security')){
        status+=version===4?'。已核對日週 K 元組值、缺值位置、週 K 收棒時間及回傳元組的編譯診斷':
          '。已核對函式直接回傳兩筆日 K 請求的元組值'
        evidence=[evidence,'pine-security-parity.json · nativeLegacyRequestBudget.tuples · v'+version].filter(Boolean).join(' · ')
      }
      if(weeklyMonthlyMatched && (name===(version<5?'security':'request.security') ||
        version>=3 && /^barmerge\.(?:gaps|lookahead)_(?:on|off)$/.test(name))){
        if(status!=='已通過官方對照')status+='。已逐棒核對台股週 K 請求台積電與環球晶歷史月 K 的缺值位置及合併'
        evidence=[evidence,'pine-taiwan-weekly-monthly.json · v'+version].filter(Boolean).join(' · ')
      }
      if(calculatedBarsMatched && version>=5 && ['indicator','request.security','request.security_lower_tf'].includes(name)){
        if(status!=='已通過官方對照')status+='。已用同版台股原生匯出核對 calc_bars_count、歷史起點與請求共用的資料範圍'
        evidence=[evidence,'pine-taiwan-calculated-bars.json · v'+version].filter(Boolean).join(' · ')
      }
      if(requestCountMatched && version>=5 && ['request.security','request.security_lower_tf'].includes(name)){
        if(status!=='已通過官方對照')status+='。已核對根數參數的預設值、具名與位置參數、編譯位置及執行期診斷'
        evidence=[evidence,'pine-taiwan-request-count.json · v'+version].filter(Boolean).join(' · ')
      }
      if(taiwanEarningsMatched && version>=4 && [version===4?'earnings':'request.earnings','earnings.actual'].includes(name)){
        const frames=version===6?'日 K、週 K、月 K 與 1、5、15、60 分鐘 K':version===5?'日 K 與一小時 K':'日 K'
        if(status!=='已通過官方對照')
          status+='。已核對 '+frames+' 的四種歷史合併設定，環球晶與鴻海的本站來源仍有待對照的金額與公告日'
        evidence=[evidence,'pine-taiwan-earnings.json · v'+version].filter(Boolean).join(' · ')
      }
      if(taiwanEPSFieldsMatched && version>=5 && ['request.earnings','earnings.actual','earnings.estimate','earnings.standardized'].includes(name)){
        const frames=version===6?'日 K 及 10、30 分鐘 K':'日 K'
        if(status!=='已通過官方對照'){
          const availability=['earnings.standardized','request.earnings'].includes(name)
            ? '，本站已接入台積電 2026 年前三季標準化 EPS'
            : name==='earnings.estimate'?'，本站預估 EPS 的來源仍待對照':''
          status+='。已用相同資料核對 '+frames+' 的四種歷史合併設定'+availability
        }
        evidence=[evidence,'pine-taiwan-eps-fields.json · v'+version].filter(Boolean).join(' · ')
      }
      if(financialEPSMatched && version>=4 && name===(version===4?'financial':'request.financial')){
        const frames=version===6?'日、週、月 K 及六種分鐘 K':'日 K'
        if(status!=='已通過官方對照')status+='。已用相同輸入核對 '+frames+' 的基本與稀釋 EPS'
        evidence=[evidence,'pine-taiwan-financial-eps.json · v'+version].filter(Boolean).join(' · ')
      }
      if(taiwanTTMCompared && version===6 && name==='request.financial'){
        if(status!=='已通過官方對照')status+='。已逐棒核對台積電近四季 EPS 與跨股歷史合併，其他公司資料來源待核對'
        evidence=[evidence,'pine-taiwan-ttm.json · v6'].filter(Boolean).join(' · ')
      }
      if(financialFilingsCompared && version>=4 && name===(version===4?'financial':'request.financial')){
        const frames=version===6?'日、週、月 K 及一小時 K':'日 K'
        if(status!=='已通過官方對照')status+='。已逐棒核對鴻海與環球晶在 '+frames+' 的跨股財報同輸入區段，鴻海 2025 年第一季基本 EPS 仍有來源差異'
        evidence=[evidence,'pine-taiwan-financial-filings.json · v'+version].filter(Boolean).join(' · ')
      }
      if(issuerEPSCompared && version>=4 && name===(version===4?'financial':'request.financial')){
        const frames=version===6?'日、週、月 K 及台積電與環球晶的一小時 K':'環球晶日 K'
        if(status!=='已通過官方對照')status+='。已核對 '+frames+' 的 EPS 和股數同輸入區段，未相符的更新保留在報告'
        evidence=[evidence,'pine-taiwan-issuer-eps.json · v'+version].filter(Boolean).join(' · ')
      }
      if(shareBasisCompared && version>=4 && name===(version===4?'financial':'request.financial')){
        const frames=version===6?'日、週、月 K 及六種分鐘 K':'日 K'
        if(status!=='已通過官方對照')status+='。已逐棒核對鴻海與環球晶在 '+frames+' 的流通股數和 EPS，仍有 EPS 來源差異待核對'
        evidence=[evidence,'pine-taiwan-share-basis.json · v'+version].filter(Boolean).join(' · ')
      }
      if(gwcCostsCompared && version>=4 && name===(version===4?'financial':'request.financial')){
        const frames=version===6?'日、週、月 K 及六種分鐘 K':'日 K'
        if(status!=='已通過官方對照')status+='。已逐棒核對環球晶在 '+frames+' 的毛利、成本、折舊與攤銷，早期 TTM 仍缺本站前期資料'
        evidence=[evidence,'pine-taiwan-gwc-costs.json · v'+version].filter(Boolean).join(' · ')
      }
      if(multiplesCompared && (name===(version<=4?'security':'request.security') ||
        version>=5 && ['time','time_close'].includes(name))){
        if(status!=='已通過官方對照')status+='。台股九種日、週、月倍數的歷史值及所測未來收棒投影逐棒相符'
        evidence=[evidence,'pine-taiwan-calendar-multiples.json · v'+version].filter(Boolean).join(' · ')
      }
      if(clockCompared && version>=5 && kind==='Functions' && ['time','time_close'].includes(name)){
        if(status!=='已通過官方對照')status+=version===6
          ?'。已逐棒核對台積電的跨年投影及 1W 至 52W 的正負偏移樣本'
          :'。台積電日 K、一小時 K 的跨年投影已逐棒核對'
        evidence=[evidence,'pine-taiwan-clock-boundaries.json · v'+version].filter(Boolean).join(' · ')
      }
      if(clockCompositionCompared && version>=5 && kind==='Functions' && ['time','time_close'].includes(name)){
        if(status!=='已通過官方對照')status+='。日週月圖的圖表偏移與目標週期偏移、跨年日週期樣本及 v5 編譯限制已原生核對'
        evidence=[evidence,'pine-taiwan-clock-composition.json · v'+version].filter(Boolean).join(' · ')
      }
      if (weekdaysCompared) {
        const constant = weekdays.some(day => name === (version < 4 ? day : 'dayofweek.'+day)) &&
          ['內建','Constants'].includes(kind)
        const calendar = calendarParts.includes(name) || version >= 4 && name === 'time_tradingday'
        if (constant || calendar) {
          if (constant) status='已通過官方對照'
          else if (status!=='已通過官方對照') status+='。已逐棒核對台積電日、週、月及六種分鐘 K 的歷史日曆值'
          evidence=[evidence,'pine-taiwan-weekdays.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if (peerCalendarCompared && (name===(version<5?'security':'request.security') ||
          ['內建','Variables'].includes(kind) && (['dayofweek','weekofyear'].includes(name) ||
            version>=4 && ['time_tradingday','time_close'].includes(name)) ||
          version>=4 && kind==='Functions' && name==='hour')) {
        if(status!=='已通過官方對照') status+='。已逐棒核對台積電圖表請求 00662 日、週 K 當棒與前棒的交易日曆'
        evidence=[evidence,'pine-taiwan-peer-calendar.json · v'+version].filter(Boolean).join(' · ')
      }
      if(priceSourcesCompared && ['內建','Variables'].includes(kind) &&
          (['hl2','hlc3','ohlc4'].includes(name)||version>=5&&name==='hlcc4')){
        if(status!=='已通過官方對照')status+='。台積電日、週、月和六種分鐘 K 的當棒及前棒價格已逐棒核對'
        evidence=[evidence,'pine-taiwan-price-sources.json · v'+version].filter(Boolean).join(' · ')
      }
      if(volumeHistoryCompared && (name===(version<=4?'security':'request.security') ||
        ['內建','Variables'].includes(kind)&&['open','high','low','close','volume'].includes(name))){
        if(status!=='已通過官方對照')status+='。已逐棒核對台積電與 00662 的歷史價量、前棒及放量條件'
        evidence=[evidence,'pine-taiwan-volume-history.json · v'+version].filter(Boolean).join(' · ')
      }
      if(trueRangeCompared && name===(version<5?'tr':'ta.tr') && ['內建','Variables','Functions'].includes(kind)){
        if(status!=='已通過官方對照')status='已核對台股歷史 K 棒、首棒缺值、前棒及條件式。盤中逐筆更新仍待同輸入驗證'
        evidence=[evidence,'pine-taiwan-true-range.json · v'+version].filter(Boolean).join(' · ')
      }
      if(timeframeFlagsCompared){
        const prefix=version<4?'':'timeframe.'
        const property=['isdaily','isweekly','ismonthly','isintraday',...flatTimeframeFlags,'period',
          version<4?'interval':'multiplier',...(version>=4?['isticks']:[]),...(version===6?['main_period']:[])].some(k=>name===prefix+k)
        if(property || name===(version<5?'security':'request.security')){
          const undeclared=version===4&&name==='timeframe.isticks'
          if(undeclared)status='已通過官方對照'
          else if(status!=='已通過官方對照'){
            const early=version<=2&&flatTimeframeFlags.includes(name)
            status+='。'+(early?'已核對九種台股主圖週期的舊名稱及價格分支':'已核對九種台股主圖週期與 00662 日週 K 的週期判斷')
          }
          evidence=[evidence,'pine-taiwan-timeframe-flags.json · v'+version+(undeclared?' · 原生編譯器未宣告此名稱':'')].filter(Boolean).join(' · ')
        }
      }
      if(peerPricesCompared && (name===(version<=4?'security':'request.security') ||
        ['內建','Variables'].includes(kind)&&(['hl2','hlc3','ohlc4'].includes(name)||version>=5&&name==='hlcc4'))){
        if(status!=='已通過官方對照')status+='。台積電圖上請求 00662 日、週 K 的當棒與前棒價格及來源時間已逐棒核對'
        evidence=[evidence,'pine-taiwan-peer-prices.json · v'+version].filter(Boolean).join(' · ')
      }
      if(tickerContextCompared && (name===(version<=4?'security':'request.security') ||
        version>=3 && ['adjustment.none','adjustment.splits','adjustment.dividends','session.regular'].includes(name) ||
        version>=3 && version<=4 && name==='tickerid' && kind==='Functions' ||
        version>=5 && ['ticker.new','ticker.modify','ticker.inherit','ticker.standard','ticker.heikinashi','session.extended'].includes(name))){
        if(status!=='已通過官方對照')status+=name==='adjustment.dividends'
          ? '。已用相同除息參考價逐棒比對，來源收盤價差異及歷史涵蓋待驗收'
          : '。已核對 0050 與台積電的商品請求和分割調整樣本，其他涵蓋範圍待驗收'
        evidence=[evidence,'pine-taiwan-ticker-context.json · v'+version].filter(Boolean).join(' · ')
      }
      if(tickerInheritCompared&&version>=5&&['ticker.inherit','ticker.heikinashi','ticker.standard','syminfo.tickerid',
        'request.security','request.security_lower_tf'].includes(name)){
        const detail=name==='request.security_lower_tf'?'已核對巢狀代號無法解析時回傳的陣列缺值':
          name==='request.security'?'已核對 00662 分割前後的日、週 K 跨股資料及無效代號缺值':
            '已核對 00662 原始、分割還原與 Heikin-Ashi 商品代號'
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-ticker-inherit.json · v'+version].filter(Boolean).join(' · ')
      }
      if(tickerStockOptionsCompared&&version>=5){
        const options=['ticker.new','ticker.modify','ticker.inherit','ticker.standard','syminfo.tickerid'].includes(name)||
          /^(backadjustment|settlement_as_close)\.(inherit|on|off)$/.test(name)
        const contexts=['ticker.heikinashi','request.security','request.security_lower_tf'].includes(name)
        if(options||contexts){
          const detail=options?'已核對台股代號的期貨還原與結算價選項及日、週 K 行情':
            '已核對 Heikin-Ashi 巢狀代號的運行診斷及 v6 固定請求驗證時機'
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-ticker-stock-options.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(haltsCompared && status!=='已通過官方對照'){
        const merge=name===(version<=4?'security':'request.security')||name==='跨週期 gaps 與 lookahead'
        const lower=version>=5&&name==='request.security_lower_tf'
        const tick=!priceGridCompared&&version>=5&&name==='syminfo.mintick'
        if(merge||lower||tick){
          const observation=merge?'已逐棒核對台積電與 00662 在停牌及復牌前後的歷史跨股合併':
            lower?'已用原生匯出核對停牌期低週期陣列及缺值，部分本站分鐘行情待補':
            '台積電原生樣本回傳 5，本站商品資料精度仍待驗收'
          status=[status==='待逐項對照'?'':status,observation].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-halts.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(priceGridCompared){
        const info=name==='syminfo.mintick'||version>=3&&name==='syminfo.pointvalue'||
          version>=5&&['syminfo.minmove','syminfo.pricescale'].includes(name)||version>=6&&name==='syminfo.mincontract'
        const round=version>=4&&name===(version===4?'round_to_mintick':'math.round_to_mintick')
        const text=version>=5&&['str.tostring','format.mintick'].includes(name)
        const fills=version>=5&&/^strategy\.(position_size|position_avg_price|opentrades|closedtrades|netprofit|openprofit|closedtrades\.(entry_time|exit_time|entry_price|exit_price|size|profit))$/.test(name)
        if(info||round||text||fills){
          if(status!=='已通過官方對照'){
            const sample=fills?'已核對同輸入台股模擬成交與滑價，0050 分割前的本站來源差異待查':
              text?'已逐棒核對台股最小跳動格式及分割前後的半格價格':
              '已核對台股競價基準、價格級距與跨股請求樣本'
            status=[status==='待逐項對照'?'':status,sample].filter(Boolean).join('。')
          }
          evidence=[evidence,'pine-taiwan-price-grid.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(assignmentCompared){
        const assignment=version>=4&&kind==='Operators'&&['+=','-=','*=','/=','%='].includes(name)
        const legacy=version<=3&&kind==='執行語意'&&name==='運算子與優先序'
        if(assignment||legacy){
          const detail=legacy?'已核對五種複合賦值的編譯錯誤及字串、註解中的相同文字':
            '已核對台積電日線與小時線的複合賦值、前棒和數值邊界樣本，盤中更新與回滾待核對'
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-assignments.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(volumePressureCompared&&(version<=4?['iii','wvad']:['ta.iii','ta.wvad']).includes(name)){
        if(kind==='此版本未宣告')status='已通過官方對照'
        else if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,'已逐棒核對台積電日 K、一分鐘 K 與最高價等於最低價時的缺值，即時更新待核對'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-volume-pressure.json · v'+version].filter(Boolean).join(' · ')
      }
      if(signalMarkersCompared&&(markerConstants.has(name)||name==='plotshape')){
        if(markerConstants.has(name))status='已通過官方對照'
        else if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,'台積電日 K 已核對十二種樣式、五種定位的訊號日期、數值與缺值'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-signal-markers.json · v'+version].filter(Boolean).join(' · ')
      }
      if(markerGlyphs&&name==='plotshape'&&[4,6].includes(version)){
        const detail=version===4?'已核對小箭頭與三角形的原生日期及價格座標':
          '箭頭輪廓樣本逐列相符 '+markerGlyphs.matched+' / '+markerGlyphs.samples
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-marker-glyphs.json · v'+version].filter(Boolean).join(' · ')
      }
      if(stockSizes&&(/^size\.(auto|tiny|small|normal|large|huge)$/.test(name)||(version===6&&name==='plotshape'))){
        if(name==='plotshape'){
          const detail='台積電四種縮放的小箭頭輪廓相符 '+stockSizes.matched+' / '+stockSizes.samples+'，邊緣覆蓋量 '+stockSizes.pixels+' 個像素有 '+stockSizes.pixelDifferences+' 個差異'
          status=[status,detail].join('。')
        }else status='已通過官方對照'
        evidence=[evidence,'pine-taiwan-stock-sizes.json · v'+version].filter(Boolean).join(' · ')
      }
      if(windowMomentumCompared&&(version<=4?['cog','cmo']:['ta.cog','ta.cmo']).includes(name)){
        if(kind==='此版本未宣告')status='已通過官方對照'
        else if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,'台積電日 K 的長度 1、5、來源缺值與零分母已依原生匯出精度逐棒核對'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-window-momentum.json · v'+version].filter(Boolean).join(' · ')
      }
      if(strategyAccountCompared&&(strategyAccountCompared.account.has(name)||strategyAccountCompared.returns.has(name))){
        if(kind==='此版本未宣告')status='已通過官方對照'
        else if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,'已核對台積電 300 根日 K 的持倉、已實現與未實現損益樣本'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-strategy-account.json · v'+version].filter(Boolean).join(' · ')
      }
      if(strategyPositionsCompared&&strategyPositionFields.includes(name)){
        const scope=name==='strategy.position_entry_name'?
          (version<=3?'已核對當棒進場名稱及歷史索引的編譯診斷':'已逐棒核對當棒與前棒的進場名稱'):
          '已逐棒核對加碼、部分平倉、反向持倉與平倉後的歷史最大口數'
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,scope+'，盤中成交仍待核對'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-strategy-positions.json · v'+version].filter(Boolean).join(' · ')
      }
      if(strategyFeesCompared&&(['strategy.commission.cash_per_order','strategy.commission.cash_per_contract','strategy.commission.percent',
        'strategy.equity','strategy.grossloss','strategy.netprofit','strategy.openprofit','strategy.eventrades','strategy.wintrades','strategy.losstrades'].includes(name))){
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,'已逐棒核對同價進出、三種手續費及未平倉空單'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-strategy-fees.json · v'+version].filter(Boolean).join(' · ')
      }
      if(strategySizingCompared&&(quantityConstants.includes(name)||commissionConstants.includes(name)&&strategyFeesCompared||
         ['strategy.default_entry_qty','strategy.entry','strategy.order','strategy.position_size'].includes(name))){
        if(quantityConstants.includes(name)||kind==='此版本未宣告')status='已通過官方對照'
        else if(status!=='已通過官方對照'){
          const detail=commissionConstants.includes(name)?'已核對手續費常數的字串值、圖名與引號比較':
            name==='strategy.default_entry_qty'?'已逐棒核對三種股數模式與三個正價格。其他參數及盤中執行仍待對照':
            '已逐棒核對台積電的預設下單數量、市價成交與反向持倉樣本'
          status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
        }
        evidence=[evidence,'pine-taiwan-strategy-sizing.json · v'+version].filter(Boolean).join(' · ')
      }
      if(typedAssignmentCompared&&(version<=3?kind==='執行語意'&&name==='運算子與優先序':
        kind==='Operators'&&['+=','/=','+','=='].includes(name)||kind==='Functions'&&name==='na')){
        const detail=version<=3?'已核對逐棒條件選擇兩個字串常值的編譯診斷':'已核對台積電歷史棒的字串缺值、串接及整數變數除法樣本'
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-typed-assignments.json · v'+version].filter(Boolean).join(' · ')
      }
      if(hourGridCompared){
        const request=name===(version<=4?'security':'request.security')
        const grid=name==='syminfo.mintick'||version>=3&&name==='syminfo.pointvalue'||
          version>=5&&['syminfo.minmove','syminfo.pricescale','math.round_to_mintick','str.tostring','format.mintick'].includes(name)||
          version===6&&name==='syminfo.mincontract'||version===4&&name==='round_to_mintick'
        if(request||grid){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,
            version<=4?'已核對台積電一小時圖與 0050、6488 日線的相同行情樣本':'已核對台股一小時同輸入樣本的跨股價格級距、取整與字串'].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-hour-grid.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(symbolsCompared){
        const field=name.startsWith('syminfo.')?name.slice(8):''
        const legacy=version<=3&&kind!=='Functions'&&['ticker','tickerid'].includes(name)
        const info=version>=4&&symbolFields.includes(field)||version>=5&&modernSymbolFields.includes(field)||
          version===6&&v6SymbolFields.includes(field)
        const fills=version>=5&&/^strategy\.(entry|close|position_size|position_avg_price|opentrades|closedtrades|netprofit|openprofit|closedtrades\.(entry_time|exit_time|entry_price|exit_price|size|profit))$/.test(name)
        const split=version===6&&name==='adjustment.splits'
        if(legacy||info||fills||split){
          if(status!=='已通過官方對照'){
            const sample=fills?'已用相同 OHLCV 逐棒核對 0050 分割前後的半格價格及停牌跨日成交':
              split?'已實測台股分割倍數，並記錄股票股利來源差異':
              field==='description'?'已核對原生名稱及本站商品對應，其他證券與歷史截止日待驗':
              ['sector','industry'].includes(field)?'已核對台積電、環球晶與三檔 ETF 的分類，其他商品待驗':
              '已核對台股主圖與跨股請求的商品欄位樣本'
            status=[status==='待逐項對照'?'':status,sample].filter(Boolean).join('。')
          }
          evidence=[evidence,'pine-taiwan-symbols.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(issuerProfilesCompared && version===6 && ['syminfo.tickerid','syminfo.isin','syminfo.description',
        'syminfo.sector','syminfo.industry','syminfo.currency'].includes(name)){
        if(status!=='已通過官方對照')status+='。已核對八檔台股在三個交易日的跨股請求'
        evidence=[evidence,'pine-taiwan-issuer-profiles.json · v6'].filter(Boolean).join(' · ')
      }
      if(shareActionsCompared){
        const marketRequest=name===(version<=4?'security':'request.security')
        const adjustment=version>=3&&['adjustment.none','adjustment.splits','adjustment.dividends'].includes(name)||
          version>=3&&version<=4&&kind==='Functions'&&name==='tickerid'||version>=5&&name==='ticker.new'
        const splitRequest=version>=5&&['request.splits','splits.numerator','splits.denominator'].includes(name)
        const dividends=version>=5&&['request.dividends','dividends.gross'].includes(name)
        if(marketRequest||adjustment||splitRequest||dividends){
          if(status!=='已通過官方對照'){
            const sample=splitRequest?'寶雅與富邦金配股的數值及落點相符，其他股票待驗收':
              dividends?'已核對現金股利與同日配股的事件落點，其他股票待驗收':
              '已逐棒核對無償配股的還原價，已存交易所紀錄涵蓋的日期可使用明確調整模式'
            status=[status==='待逐項對照'?'':status,sample].filter(Boolean).join('。')
          }
          evidence=[evidence,'pine-taiwan-share-actions.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(rightsTermsCompared&&version>=5){
        const splits=['request.splits','splits.numerator','splits.denominator'].includes(name)
        if(splits||['request.security','adjustment.splits','ticker.new'].includes(name)){
          if(status!=='已通過官方對照'){
            const detail=splits?'已核對同泰、閎暉、凱鈺的除權與減資事件及合併落點':
              '已核對有償認購及減資的還原結果，已知係數或行情差異列於逐棒報告'
            status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          }
          evidence=[evidence,'pine-taiwan-rights-terms.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(selfActionsCompared&&version>=5){
        const events=['request.splits','splits.numerator','splits.denominator','request.dividends','dividends.gross'].includes(name)
        if(events||['request.security','barmerge.gaps_on','barmerge.lookahead_off','ticker.standard','adjustment.splits','adjustment.dividends'].includes(name)){
          if(status!=='已通過官方對照'){
            const detail=events?'同泰、樂事綠能與巨虹的歷史事件已逐棒核對':
              '已逐棒核對同股小時圖在缺收盤棒時的日線交付與巨虹還原行情'
            status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          }
          evidence=[evidence,'pine-taiwan-self-actions.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(capital3321Compared&&version>=5){
        const events=['request.splits','splits.numerator','splits.denominator','request.dividends','dividends.gross'].includes(name)
        const quotes=['request.security','barmerge.gaps_on','barmerge.gaps_off','barmerge.lookahead_on','barmerge.lookahead_off',
          'ticker.new','adjustment.none','adjustment.splits','adjustment.dividends'].includes(name)
        if(events||quotes){
          if(status!=='已通過官方對照'){
            const frame=version===6?'日週月 K 與 30、60 分 K':'日 K'
            const detail=events?`同泰在${frame}的減資、除權事件與歷史延續值已逐棒核對`:
              `同泰自身與台積電跨股的${frame}請求已逐棒核對，本站同泰三筆還原係數仍有差異`
            status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          }
          evidence=[evidence,'pine-taiwan-3321-capital.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(lowerTimeframesCompared&&version>=5&&name==='request.security_lower_tf'){
        if(status!=='已通過官方對照')
          status+='。台股日 K 與六種分鐘 K 的同輸入歷史陣列已逐棒核對，來源差異與即時更新待驗收'
        evidence=[evidence,'pine-taiwan-lower-timeframes.json · v'+version].filter(Boolean).join(' · ')
      }
      if(intrabarObjectsCompared&&version>=5&&['request.security','request.security_lower_tf'].includes(name.replace(/\(\)$/,''))){
        const detail=name.startsWith('request.security_lower_tf')?
          '已核對台股日 K 與 15 分 K 的物件包裝陣列、歷史索引及直接回傳陣列的型別診斷，同泰 5 分 K 仍有行情差異':
          '已核對台積電 15 分 K 巢狀請求 30 分 K 與 5 分 K 的物件陣列及固定與動態模式'
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-intrabar-objects.json · v'+version].filter(Boolean).join(' · ')
      }
      if(liveIntrabarsCompared&&version>=5&&['request.security','request.security_lower_tf'].includes(name.replace(/\(\)$/,''))){
        const detail='台積電 5 分 K 的盤中更新與歷史重載已按原生行情重播，本站盤中子棒仍待同輸入核對'
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-live-intrabars.json · v'+version].filter(Boolean).join(' · ')
      }
      if(periodIntrabarsCompared&&version>=5&&name==='request.security_lower_tf'){
        if(status!=='已通過官方對照')
          status+='。台積電週 K、月 K 快照的同輸入陣列已逐棒核對，保留分鐘來源差異與 1T 方案診斷'
        evidence=[evidence,'pine-taiwan-period-intrabars.json · v'+version].filter(Boolean).join(' · ')
      }
      if(conditionalLimitsCompared&&version>=5){
        const branch=['if','switch'].includes(name)
        const strings=['+','+=','str.length','str.tostring'].includes(name)
        const lower=version===5&&['request.security_lower_tf','ta.sma'].includes(name)
        if(branch||strings||lower){
          if(status!=='已通過官方對照'){
            const detail=branch?'已核對台積電日 K 的分支回傳與不相容型別診斷':
              strings?'已核對台積電日 K 的字串長度、串接界線及超界診斷':
                '已核對一分 K 的三期均線字串精度及原始低週期腳本的超界棒'
            status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          }
          evidence=[evidence,'pine-taiwan-conditional-limits.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(timeframeSecondsCompared&&[5,6].includes(version)&&['timeframe.from_seconds','timeframe.in_seconds'].includes(name)){
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,
          '台積電日 K 已逐棒核對 69 種正秒數、轉換後的週期字串及日線與週線請求的秒數'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-timeframe-seconds.json · v'+version].filter(Boolean).join(' · ')
      }
      if(calendarTransitionsCompared&&[5,6].includes(version)&&['timeframe.change','request.security'].includes(name)){
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,
          '已逐棒核對台積電日 K 的跨年與跨季首棒，以及在週線請求內計算月、季切換後回填日線的時點'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-calendar-transitions.json · v'+version].filter(Boolean).join(' · ')
      }
      if(declaredMainPeriodCompared&&(name==='timeframe.main_period'||version===6&&['timeframe.period','request.security','indicator'].includes(name))){
        if(version<=5)status='已通過官方對照'
        else if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,
          '已核對台積電日線上以週 K 執行指標並請求日 K 的主週期、請求週期及兩種缺值回填設定'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-declared-main-period.json · v'+version].filter(Boolean).join(' · ')
      }
      if(exchangeVolumeCompared&&version===6&&['volume','request.security','syminfo.main_tickerid','request.splits'].includes(name)){
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,
          (name==='request.splits'?'已核對信驊日線的拆股分子、分母與最近一次事件時間':'已核對八檔台股的日 K 股數、價格與交易時間，含信驊除權前後')].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-exchange-volume.json · v6'].filter(Boolean).join(' · ')
      }
      if(nestedTickerCompared&&(name==='syminfo.main_tickerid'||version===6&&['syminfo.tickerid','request.security'].includes(name))){
        if(version<=5)status='已通過官方對照'
        else if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,
          '已逐棒核對台積電與環球晶在巢狀日線請求內以主圖及當前商品代碼讀取的收盤價'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-nested-ticker.json · v'+version].filter(Boolean).join(' · ')
      }
      if(legacyCalendarDeltasCompared&&version<=4&&['time','change','security'].includes(name)&&kind!=='Variables'){
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,
          '已核對台積電日 K 的週、月、季、年起點的時間差、跨兩棒差值、缺值及在週 K 內計算的換月時間差'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-legacy-calendar-deltas.json · v'+version].filter(Boolean).join(' · ')
      }
      if(chartTypesCompared&&[5,6].includes(version)&&/^chart\.is_(standard|heikinashi|kagi|linebreak|pnf|range|renko)$/.test(name)){
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,
          '已核對台積電一般與平均日 K 主圖、合成商品請求中的圖形旗標。其他主圖與區間棒仍待同輸入重播'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-chart-types.json · v'+version].filter(Boolean).join(' · ')
      }
      if(timeframeArgumentsCompared&&[5,6].includes(version)&&['timeframe.from_seconds','timeframe.in_seconds','runtime.error'].includes(name)){
        if(status!=='已通過官方對照'){
          const details={'timeframe.from_seconds':'已核對零秒與負秒數回傳 1S、缺值回傳 0D 及省略秒數的編譯診斷',
            'timeframe.in_seconds':'已核對命名參數、缺省及缺值週期、tick、超出圖表選單的倍數和無效字串診斷',
            'runtime.error':'已核對台積電日 K 主程式自訂錯誤的字串、錯誤碼、棒位與行號'}
          status=[status==='待逐項對照'?'':status,details[name]].filter(Boolean).join('。')
        }
        evidence=[evidence,'pine-taiwan-timeframe-arguments.json · v'+version].filter(Boolean).join(' · ')
      }
      if(relativeV3Compared&&version>=5&&['import','函式庫版本解析'].includes(name)){
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,
          '台積電日 K 與 30 分 K 已逐棒核對 RelativeValue 第 3 版兩種覆載'+
          (version===6?'，日 K 另核對 ta 第 14 版的巢狀匯入':'')].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-relative-v3.json · v'+version].filter(Boolean).join(' · ')
      }
      if(libraryLegendCompared&&((version===5||version===6)&&name==='import'||
        version===6&&['plot','na','format.percent','display.none'].includes(name))){
        evidence=[evidence,'pine-taiwan-library-legend.json · v'+version].filter(Boolean).join(' · ')
      }
      if(librariesCompared&&relativeV3Compared&&version===6&&['switch','request.security'].includes(name)){
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,
          '已核對 ta 第 14 版在 switch 分支內以一分 K 計算台積電與同泰的成交量差'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-libraries.json · ta/14'].filter(Boolean).join(' · ')
      }
      if(librariesCompared&&version>=5){
        const library=name==='import'||version===6&&['export','library'].includes(name)
        const search=/^array\.binary_search(?:_(?:leftmost|rightmost))?$/.test(name)
        if(library||search){
          if(status!=='已通過官方對照'){
            const tested=library?'已以同版公開函式庫逐棒核對布林與週期字串覆載、分離的歷史及缺值':
              '已核對台股圖表上的升冪整數和浮點搜尋、重複值、空陣列與 na'
            status=[status==='待逐項對照'?'':status,tested].filter(Boolean).join('。')
          }
          evidence=[evidence,'pine-taiwan-libraries.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(zigzagCompared&&version>=5){
        const detail=['import','export','library','type','method','函式庫版本解析'].includes(name)?
          '台積電日 K 與三十分 K 已使用同版 ZigZag 原碼核對匯出型別、方法及繪圖':
          ['函式與作用域','bar_index','[]'].includes(name)?'台積電日 K 已核對函式跳棒、迴圈重複呼叫與區域歷史索引':
          ['request.security','request.security_lower_tf'].includes(name)?'已核對台股跨股函式庫取值與次要環境的圖形呼叫診斷':
          name==='/'?'台積電日 K 已核對動態零分母的比較及缺值判定':undefined
        if(detail){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-zigzag.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(zigzagPeriodsCompared&&version>=5&&['import','export','library','type','method','函式庫版本解析','line.all',
        'line.get_x1','line.get_x2','line.get_y1','line.get_y2','label.all','label.get_x','label.get_y','label.get_text'].includes(name)){
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,
          '台積電週 K、月 K 和六種分鐘 K 以本站相同行情核對 ZigZag 的逐棒數值、線段與標籤'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-zigzag-periods.json · v'+version].filter(Boolean).join(' · ')
      }
      if(zigzagInputAudit&&version===6&&name==='request.security_lower_tf'){
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,
          '台積電三十分 K 已核對九組相同的一分 K 陣列，另保留兩個來源的歷史行情差異'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-zigzag-inputs.json · v6'].filter(Boolean).join(' · ')
      }
      if(projectionCompared&&version>=5){
        const detail=/^barstate\.(?:isfirst|islast|ishistory|isrealtime|isnew|isconfirmed|islastconfirmedhistory)$/.test(name)||name==='[]'?
          '已核對台積電回放棒、條件區塊及函式呼叫的狀態歷史':
          ['and','or','type','chart.point','import'].includes(name)?
          '已核對 ZigZag 原生轉折投影、物件缺值診斷及兩版條件求值':undefined
        if(detail){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-zigzag-projections.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(zigzagUpdatesCompared&&version===6){
        const detail=/^barstate\.(?:ishistory|isrealtime|isnew|isconfirmed|islast)$/.test(name)?
          '已核對台積電日 K 換棒與三十分 K 回放的開棒、修訂及收棒狀態':
          ['line.all','line.delete','line.set_style','label.all','label.delete','chart.point','var'].includes(name)?
          '已核對台積電回放中轉折投影的更新、刪除、確認與繪圖座標':undefined
        if(detail){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-zigzag-updates.json · v6'].filter(Boolean).join(' · ')
        }
      }
      if(barStatesCompared){
        const unavailable=kind==='內建'&&(version<=2&&name==='barstate.isconfirmed'||
          version<=3&&name==='barstate.islastconfirmedhistory')
        if(unavailable){
          status='已通過官方對照'
          evidence=[evidence,'pine-taiwan-bar-states.json · v'+version+' 原生編譯拒絕'].filter(Boolean).join(' · ')
        }
        const state=/^barstate\.(?:isfirst|islast|ishistory|isrealtime|isnew)$/.test(name)||
          version>=3&&name==='barstate.isconfirmed'||version>=4&&name==='barstate.islastconfirmedhistory'
        const detail=state||kind==='Variables'&&version>=4&&name==='time_close'?
          '已逐棒核對台股週 K 歷史與首次載入形成中棒的狀態及時間':
          ['[]','函式與作用域'].includes(name)&&version<=4?
          '已核對週 K 狀態的歷史索引與條件呼叫'+(version===1||version===4?'，另核對台積電日 K 函式引數':''):undefined
        if(detail){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-bar-states.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(functionHistoryCompared&&(['[]','函式與作用域','?:','for'].includes(name)||version>=2&&name==='if')){
        if(status!=='已通過官方對照'){
          const detail=['for','if'].includes(name)?'已核對台積電日 K 的分支或重複呼叫及取值位置':
            '已逐棒核對台積電日 K 的函式引數、區域與外部變數及固定與動態歷史索引'
          status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
        }
        const sample=version===1&&name==='for'?' 原生編譯拒絕':''
        evidence=[evidence,'pine-taiwan-function-history.json · v'+version+sample].filter(Boolean).join(' · ')
      }
      if(scopeHistoryCompared){
        const request=name.replace(/\(\)$/,'')===(version<=4?'security':'request.security')
        const merge=version>=3&&['barmerge.gaps_on','barmerge.lookahead_on'].includes(name)
        const scoped=['[]','函式與作用域','?:'].includes(name)||version>=2&&name==='if'
        if(request||merge||scoped){
          if(status!=='已通過官方對照'){
            const detail=request||merge?'已核對台積電與 00662 日週 K 請求中的函式歷史':
              '已核對同一序列同時作為函式引數及外部變數時的歷史值'
            status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          }
          evidence=[evidence,'pine-taiwan-scope-history.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(weightedIndicatorsCompared){
        const fn=name.replace(/\(\)$/,'').replace(/^ta\./,'')
        const weighted=['alma','cog','swma','tsi'].includes(fn)||fn==='wpr'&&version>=4||fn==='rci'&&version===6
        const datasets=(version===4||version===6)&&
          [version===4?'security':'request.security','barmerge.gaps_on','barmerge.lookahead_on'].includes(name.replace(/\(\)$/,''))
        if(weighted||datasets){
          if(status!=='已通過官方對照'){
            const detail=datasets?'已核對跨股日週 K 的加權指標與交易時鐘':
              fn==='alma'&&version>=4?'已核對台股 ALMA 缺值、變動長度、偏移、取整及具名引數':
              fn==='rci'?'已核對台股 RCI 缺值、未填滿窗口、並列排名及條件呼叫':
              '已核對台股日 K 的加權序列、平盤、首個有效值及條件呼叫'
            status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          }
          evidence=[evidence,'pine-taiwan-weighted-indicators.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(drawingCoordinatesCompared&&version>=4){
        const member=name.replace(/\(\)$/,'')
        if(checkedDrawingMembers.has(member)||drawingVersionMembers.has(member)||version>=5&&modernDrawingMembers.has(member)){
          const rejected=version===4&&drawingVersionMembers.has(member)
          if(status!=='已通過官方對照'){
            const detail=rejected?'已核對 TradingView v4 的拒編訊息與原始碼位置':
              member==='line.get_price'?'台股日 K 已核對線條內插、外推與垂直線取價':
              '台股日 K 已核對線條、方框或標籤的座標及物件狀態'
            status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          }
          evidence=[evidence,'pine-taiwan-drawings.json · v'+version+(rejected?' 原生拒編':'')].filter(Boolean).join(' · ')
        }
      }
      if(linePriceRuntimeCompared&&version>=4&&name.replace(/\(\)$/,'')==='line.get_price'){
        if(status!=='已通過官方對照'){
          const detail=version===6?'已核對具名引數與物件方法的逐棒取價及巢狀錯誤堆疊':
            version===5?'已核對具名物件方法的取價錯誤碼、日期與行號':'已核對具名取價的逐棒值及日期座標錯誤'
          status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
        }
        evidence=[evidence,'pine-taiwan-runtime-locations.json · v'+version].filter(Boolean).join(' · ')
      }
      if(tableCompared&&version>=4){
        const member=name.replace(/\(\)$/,'')
        let detail
        if(member==='table.clear')detail=version===4?'台積電日 K 已核對單格與矩形清除後可見內容':
          version===5?'台積電日 K 已核對具名矩形清除後可見內容':'台積電日 K 已核對具名矩形清除與列越界診斷'
        else if(member==='table.cell')detail='已核對台積電日 K 的儲存格內容及越界診斷'
        else if(['table.new','table.set_position','table.cell_set_text'].includes(member))detail='已核對台積電日 K 的表格位置與文字'
        else if(version===4&&/^table\.set_(?:border|frame)_(?:width|color)$/.test(member))
          detail='台積電日 K 已執行 v4 外框與邊框設定，已核對顏色'
        else if(version>=5&&member==='table.merge_cells')detail=version===5?'已核對台股表格橫向合併':
          '已核對台股表格橫向合併與合併區域重疊時的可見內容'
        else if(version>=5&&member==='table.all')detail=version===5?'已逐棒核對台股指標的單一表格數量':
          '已逐棒核對台股指標在同位置重建與刪除時的表格數量'
        else if(version===6&&member==='table.delete')detail='已核對同位置建立與刪除後的台股表格數量與畫面'
        else if(version===6&&['text.format_bold','text.format_italic'].includes(member))
          detail='已核對兩種文字格式同時用於台股表格標題'
        if(detail){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-tables.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(plotBudgetCompared){
        const member=name.replace(/\(\)$/,'')
        let detail
        if(member==='plot')detail='台積電日 K 已核對 64 個計數的繪圖值、超額診斷及 color=na 行為'+
          (version===4?'，另核對行情色值與星期常數色值':'')
        else if(version===6&&/^(?:plotcandle|plotbar|plotarrow|plotchar|plotshape|bgcolor|barcolor|fill|alertcondition)$/.test(member))
          detail='台積電日 K 已核對此函式使用的 plot 計數與超額診斷'
        else if(version===6&&/^(?:hline|line\.new|label\.new|box\.new|table\.new)$/.test(member))
          detail='台積電日 K 的 64 個 plot 計數案例另加入此繪圖呼叫並成功執行'
        if(detail){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-plot-budget.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(stringsCompared){
        const detail=version<=4&&name==='tostring'?'以同一批台積電日 K 核對原版價格格式、百分比及負數捨入':
          version===4&&name==='tonumber'?'已核對 v4 原樣讀入指數、數字字首、浮點後綴與全形空白':
          version===4&&['str.format','str.length','str.replace_all','str.split'].includes(name)?
          '已核對 v4 的日 K 字串格式、切割與 Unicode 長度':
          version>=5&&name==='str.format'?'已核對台積電日 K 的陣列、引號、數字與貨幣格式':
          version>=5&&/^str\.(contains|endswith|format_time|length|lower|match|pos|repeat|replace|replace_all|split|startswith|substring|tonumber|tostring|trim|upper)$/.test(name)?
          '已核對台積電日 K 的字串值、具名引數及受測邊界':undefined
        if(detail){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-strings.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(legacyColorsCompared){
        const member=name.replace(/\(\)$/,'')
        let detail
        if(version>=2&&version<=4&&member==='hline')
          detail='台積電日 K 已核對水平線可變色值與型別診斷'
        else if((version===3&&['plot','plotshape'].includes(member))||(version===4&&
          /^(?:plot|plotshape|plotchar|plotbar|plotcandle|plotarrow|fill)$/.test(member)))
          detail='台積電日 K 已核對常數色值變數的重新賦值順序與編譯診斷'
        if(detail){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-legacy-colors.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if (namedPalette && (version<4 ? namedPalette.has(name) : name.startsWith('color.') && namedPalette.has(name.slice(6))) &&
        (kind==='Constants' || version<=2 && kind==='內建')) {
        status='已通過官方對照'
        evidence=[evidence,'pine-taiwan-named-palette.json · v'+version+' · '+name].filter(Boolean).join(' · ')
      }
      if(colorSeriesCompared&&version>=4){
        const member=name.replace(/\(\)$/,'')
        const detail=member==='color.new'?'台積電日 K 已核對常數、輸入、序列透明度及受測函式呼叫':
          member==='color.from_gradient'?'台積電日 K 已核對色彩插值、缺值及等值比較':
          ['color.rgb','color.r','color.g','color.b','color.t'].includes(member)||kind==='Constants'&&member.startsWith('color.')?
            '台積電日 K 已核對色彩通道、透明度與受測邊界':
          version===4&&/^display\.(?:none|all|data_window)$/.test(member)?'已核對 v4 圖層顯示及資料視窗的原生編譯診斷':undefined
        if(detail){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-color-series.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(colorCallsCompared&&version>=4){
        const member=name.replace(/\(\)$/,'')
        const detail=member==='color.new'?'已核對台積電日 K 的命名引數、巢狀呼叫、區域常數與各次呼叫的歷史狀態':
          member==='input.color'||version===4&&member==='input'?'已核對色彩輸入的整數透明度與 Alpha 位元組轉換':
          kind==='Operators'&&['==','!='].includes(member)?'已核對色碼拼法、逐棒位元組比較及泛型函式呼叫':
          version===6&&member==='str.tostring'?'已核對原稿中的巢狀色彩格式化診斷':undefined
        if(detail){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-color-calls.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(formatTypesCompared&&version>=4){
        const member=name.replace(/\(\)$/,'')
        const detail=version===4&&member==='tostring'?'已核對色彩輸入的 v4 編譯診斷':
          version>=5&&member==='str.tostring'?'台積電日 K 已核對陣列、矩陣、列舉、缺值與色彩型別診斷':
          version>=5&&member==='str.format'?'台積電日 K 已核對 UTC 日期與時間格式及受測引數':
          version>=5&&/^log\.(?:info|warning|error)$/.test(member)?'已核對台積電日 K 文字日誌、順序與受測引數':undefined
        if(detail){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-format-types.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(numericForCompared&&version>=2&&(['for','to','by'].includes(name)||version>=5&&['break','continue'].includes(name))){
        if(status!=='已通過官方對照'){
          const tested=['break','continue'].includes(name)?'台積電日 K 與分鐘 K 已核對跳轉後的回傳值與終點呼叫次數':
            version===6?'台積電日 K 與分鐘 K 已核對動態終點、固定步長、缺值與終點函式狀態':
            '台積電已依同版輸出核對固定邊界、固定步長、缺值與非法步長診斷'
          status=[status==='待逐項對照'?'':status,tested].filter(Boolean).join('。')
        }
        evidence=[evidence,'pine-taiwan-for.json · v'+version].filter(Boolean).join(' · ')
      }
      if(iterationCompared&&version>=4){
        const detail=version===4&&name==='for'?'已核對 v4 集合迴圈原稿的拒編訊息與行欄':
          version>=5?{
            while:'台積電日 K 已核對無迭代、跳轉、元組回傳及持久變數初始化',
            for:'台積電日 K 已核對集合迭代、其回傳值及初始化',
            in:'台積電日 K 已核對陣列元素、矩陣列變動及映射的插入順序',
            var:'已核對第一次迴圈回傳後停止初始化及後續日 K 的值',
            varip:'已核對收棒日 K 的迴圈初始化及缺值',
            break:'已核對 while 中止時保留的回傳值及未初始化的缺值',
            continue:'已核對 while 跳過回傳式後保留的值',
            ':=':'已用台積電日 K 核對迴圈回傳值重新賦值',
          }[name]:undefined
        if(detail){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-iteration.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if (loopDataCompared && version >= 5) {
        const detail = {
          'request.security': '台積電日 K 已核對迴圈內同泰日 K、週 K 與 lookahead_on',
          'request.security_lower_tf': '台積電日 K 已核對迴圈內同股一小時 K 陣列，同泰分鐘行情有差異待補',
          for: '已核對台股資料請求作為遞減迴圈邊界和步長',
          to: '已核對跨股資料請求作為終點時依版本重算的次數',
          by: '已核對跨股資料請求作為步長時的值及求值次序',
          while: '已核對包含跨股資料請求的條件函式及巢狀迴圈',
          in: '已核對依序讀取台積電一小時 K 陣列及索引',
          var: '已核對巢狀迴圈求取同泰週 K 並初始化',
          varip: '已核對收棒日 K 的台積電低週期陣列初始化',
        }[name.replace(/\(\)$/, '')]
        if (detail) {
          if (status !== '已通過官方對照') status = [status === '待逐項對照' ? '' : status, detail].filter(Boolean).join('。')
          evidence = [evidence, 'pine-taiwan-loop-data.json · v' + version].filter(Boolean).join(' · ')
        }
      }
      if (sourceLinesCompared && version >= 5) {
        const aggressorConstant = version === 6 && (name === 'aggressor.buy' || name === 'aggressor.sell')
        const detail = name === '括號內換行' ? (version === 5
          ? '已核對台積電日 K 的參數、元組與歷史索引續行，兩種不合法縮排的診斷一致'
          : '已核對台積電日 K 的圓括號與方括號內不同縮排') :
          version === 6 && name === 'aggressor_side' ? '已核對台積電日 K、一小時 K 陣列與同泰週 K 的缺值，逐筆交易待同源對照' :
          aggressorConstant ? '已核對台股日 K 原生整數常數及條件結果' :
          version === 6 && name === 'request.security' ? '已核對同泰週 K 的 aggressor_side 缺值' :
          version === 6 && name === 'request.security_lower_tf' ? '已核對台積電日 K 取得一小時 K 的時間與買賣方缺值陣列' : undefined
        if (detail) {
          if (aggressorConstant) status = '已通過官方對照'
          else if (status !== '已通過官方對照') status = [status === '待逐項對照' ? '' : status, detail].filter(Boolean).join('。')
          evidence = [evidence, 'pine-taiwan-source-lines.json · v' + version].filter(Boolean).join(' · ')
        }
      }
      if (legacyTypeChecksCompared && version <= 4) {
        const member = name.replace(/\(\)$/, '')
        const detail = member === 'valuewhen'
          ? '台積電日 K 已核對事件排名、缺值、序列排名編譯診斷與負值執行診斷' +
            (version <= 2 && !legacyRanksCompared ? '，具名參數案例待取得原生結果' : version === 4 ? '，另核對同名區域變數' : '')
          : version === 4 && kind === 'Functions' && member === 'int' ? '已逐棒對照台積電日 K 將正負小數轉為整數' : undefined
        if (detail) {
          if (status !== '已通過官方對照') status = [status === '待逐項對照' ? '' : status, detail].filter(Boolean).join('。')
          evidence = [evidence, 'pine-taiwan-legacy-type-checks.json · v' + version].filter(Boolean).join(' · ')
        }
      }
      if (legacyRanksCompared && version <= 4 && name.replace(/\(\)$/, '') === 'valuewhen') {
        const detail = '台積電日 K 已核對自訂函式傳遞固定排名、輸入排名及逐棒變動排名' +
          (version <= 2 ? '，具名參數原稿仍待取得原生數值' : version === 4 ? '，另核對函式回傳固定值和序列的情形' : '')
        if (status !== '已通過官方對照') status = [status === '待逐項對照' ? '' : status, detail].filter(Boolean).join('。')
        evidence = [evidence, 'pine-taiwan-legacy-ranks.json · v' + version].filter(Boolean).join(' · ')
      }
      if(booleanCompared){
        const logical=['and','or','not'].includes(name),missing=['na','nz','fixnan'].includes(name)&&kind==='Functions'
        let tested
        if(logical)tested=version<=4?'台積電日 K 已核對布林缺值的邏輯結果':
          name==='not'?'已核對布林否定、資料缺值及版本診斷':
          version===5?'已逐棒核對雙側運算、巢狀呼叫計數及均線暖機':'已逐棒核對短路、巢狀呼叫計數與數值引數的編譯診斷'
        else if(['==','!=','>','[]'].includes(name))tested='已逐棒核對布林歷史值或比較運算的缺值行為'
        else if(version>=4&&name==='bool')tested='已用台積電行情核對轉型、缺值及版本行為'
        else if(version>=4&&missing)tested=version===6?'已核對移除布林覆載的原生編譯診斷':'已逐棒核對布林引數的缺值處理'
        else if(version>=5&&name==='if')tested='已逐棒核對空分支的布林和數值輸出及歷史索引'
        else if(version>=5&&['switch','?:'].includes(name))tested='已逐棒核對布林條件及回傳值樣本'
        else if(version>=5&&name==='request.security')tested='已核對台積電 15 分 K 請求同泰一小時 K 的布林純量、元組及 gaps_on 缺值'
        else if(version>=5&&name==='str.tostring')tested='已用布林替代值、空分支或歷史值核對 false 字串'
        if(tested){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,tested].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-boolean.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(trendEventCompared){
        const fn=name.replace(/^ta\./,'').replace(/\(\)$/,'')
        const detail=Object.hasOwn(trendEventDetails,fn)&&trendEventDetails[fn]
        if(detail){
          const frames=version<=3?'月 K':version<=5?'日、月 K':'日、週、月 K 及六種分鐘 K'
          if(status!=='已通過官方對照'){
            const checked='台積電'+frames+'已逐棒核對'+detail
            status=[status==='待逐項對照'?'':status,checked].filter(Boolean).join('。')
          }
          evidence=[evidence,'pine-taiwan-trend-events.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(plotOffsetCompared){
        const fn=name.replace(/\(\)$/,'')
        const detail=fn==='plot'?'台積電同輸入已逐棒核對正負位移'+(version===4||version===5?'及序列位移取末值':'及序列位移的編譯拒絕'):
          version>=4&&fn==='plotchar'?'已核對台積電絕對價位字元的位移資料':
          version===4&&fn==='study'?'已核對週 K 宣告先合併到台積電日 K，繪圖位移再按日 K 棒計算':
          version===6&&fn==='fill'?'已核對台積電日 K 末端的位移填色錨點':undefined
        if(detail){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-plot-offset.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(oscillatorsCompared&&(kind==='Functions'||kind==='內建'&&version<=2)){
        const fn=name.replace(/^ta\./,'').replace(/\(\)$/,'')
        const detail=fn==='rsi'?version<=4?'台積電已核對比值多載、函式引數、暖機及缺值':
          '台積電已核對 RSI 暖機、缺值及序列長度診斷':
          fn==='stoch'?'台積電已核對隨機指標缺值與零振幅':
          ['ema','rma'].includes(fn)?'台積電已核對首個有效值與缺值後的平均':
          fn==='atr'?'台積電已核對日 K 單期波幅及原生月 K 七期平均':undefined
        if(detail){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-oscillators.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(bandsCompared){
        const fn=name.replace(/^(?:ta|math)\./,'').replace(/\(\)$/,'')
        let detail
        if(kind==='Functions'||kind==='內建'&&version<=2){
          if(fn==='macd')detail='台積電已核對 MACD 線、訊號線、柱狀圖與缺值'
          if(fn==='cci')detail='台積電已核對 CCI 暖機、缺值及零離差回傳值'
          if(version>=4&&['bb','bbw'].includes(fn))detail='台積電已核對缺值、動態長度、帶寬百分比及窄幅精度'
          if(version>=4&&['kc','kcw'].includes(fn))detail='台積電已核對真實波幅、高低差、零中線與暖機位置'
          if((version===4||version===6)&&['variance','stdev','sma','sum'].includes(fn))
            detail='台積電已核對大基準值的總和、平均及窄幅變異數'
          if(version>=4&&['security','request.security'].includes(name))
            detail='已核對台積電日 K 請求週 K 函式元組及兩種缺值設定'
        }
        if(version===4&&name==='if')detail='已核對同類元組分支及混用兩類元組時的原生診斷'
        if(detail){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-bands.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(directionCompared){
        const fn=name.replace(/^ta\./,'').replace(/\(\)$/,'')
        let detail
        if(kind==='Functions'||kind==='內建'&&version<=2){
          if(fn==='sar')detail=version<=3?'已用台積電原生月 K 核對 SAR 加速因子及起算':
            version===5?'已核對台積電 SAR 起算及同泰週 K 區塊內暖機':'已核對台積電 SAR 起算、區塊跳棒與歷史承接'
          if(version>=4&&fn==='dmi')detail=version===6?'已核對 DMI 首個有效值、區塊內波幅與零振幅承接':
            '已核對 DMI 首個有效值及區塊內波幅'
          if(version>=4&&fn==='supertrend')detail='已核對台積電 Supertrend 倍率、暖機方向與執行診斷'
          if(version>=4&&fn==='cmo')detail='已核對台積電 CMO 缺值、區塊內呼叫及平盤'
          if(version>=4&&fn==='mfi')detail='已核對台積電 MFI 首筆資金流、缺值和成交量'
          if(version>=5&&name==='request.security')detail='已核對台積電日 K 請求同泰週 K 的方向與量價元組'
        }
        if(version===6&&name==='ta.tr')detail='已核對台積電十五分 K 首棒缺值與零振幅'
        if((kind==='Operators'&&name==='%')||name==='運算子與優先序')detail='已核對各版括號內取餘數與乘法的原生計算順序'
        if(detail){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-direction.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(sessionFlags&&version>=4){
        const flag=kind==='Variables'&&/^session\.(?:ismarket|ispremarket|ispostmarket|is(?:first|last)bar(?:_regular)?)$/.test(name)
        const lower=version>=5&&kind==='Functions'&&name==='request.security_lower_tf'
        if(flag||lower){
          const detail=lower?'台積電日 K 已逐棒核對小時時段旗標的陣列與棒次':
            '台積電日、週、月與六種分鐘 K 已核對常規交易時段及一分、小時 K 的前棒'
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-session-flags.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(crossRanges&&(kind==='Functions'||kind==='內建'&&version<=2)){
        const fn=name.replace(/^ta\./,'').replace(/\(\)$/,'')
        let detail
        if(['cross','crossover','crossunder'].includes(fn))detail='台積電日 K 已核對均線交叉、兩線相等及價格缺值的訊號'
        if(fn==='sma')detail='台積電日 K 已核對五日與二十日均線'
        if(version>=4&&fn==='range')detail='已核對固定與動態振幅窗口、零值、負值及長度錯誤'
        if(version>=4&&['security','request.security'].includes(fn))detail='已核對 00981A 週 K 均線、振幅及交叉訊號的四種合併選項'
        if(detail){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-cross-ranges.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(seriesWindowsCompared&&(kind==='Functions'||kind==='內建'&&version<=2)){
        const fn=name.replace(/^(?:ta|math)\./,'').replace(/\(\)$/,'')
        let detail
        if(fn==='correlation')detail='已核對台股同輸入的相關係數、獨立缺值窗口及條件式呼叫'
        if(fn==='linreg')detail='已核對台股缺值、位移及條件式線性迴歸'
        if(['highest','lowest','highestbars','lowestbars'].includes(fn))detail='已核對台股缺值窗口、相同極值及偏移棒數'
        if(['wma','vwma','sum'].includes(fn))detail='已核對台股缺值與量價來源相同的移動加權和總和'
        if(version>=4&&['median','mode','percentrank','percentile_nearest_rank','percentile_linear_interpolation'].includes(fn))
          detail='已核對台股百分位、排序、動態長度與缺值案例'
        if(version>=5&&name==='request.security')detail='已核對台積電日 K 請求 00981A 週 K 的量價、統計值及兩種 gaps 設定'
        if(detail){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-series-windows.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(quartilesCompared&&(kind==='Functions'||kind==='內建'&&version<=2)&&
        ['percentrank','percentile_nearest_rank','percentile_linear_interpolation'].includes(name.replace(/^ta\./,'').replace(/\(\)$/,''))){
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,'已核對台積電日 K 四棒百分位、間斷缺值與零長度診斷'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-quartiles.json · v'+version].filter(Boolean).join(' · ')
      }
      if(panelConstants&&(version<=2?kind==='內建':kind==='Constants')){
        const [namespace,value]=name.split('.')
        if(namespace==='size'&&panelConstants.sizes.includes(value)||
           namespace==='position'&&version>=4&&panelConstants.positions.includes(value)){
          status='已通過官方對照'
          evidence=[evidence,'pine-taiwan-panel-constants.json · v'+version+' 台積電日 K 常數值、欄名與圖層參數'].filter(Boolean).join(' · ')
        }
      }
      if(panelConstants?.controls&&kind==='Functions'&&version>=4&&
         (name==='table.cell'||version<=5&&name==='table.cell_set_text_size')){
        const detail=version===6?'台積電日 K 的九個表格已核對命名字級與整數字級':
          '台積電原稿的整數字級已核對編譯診斷及原始行欄'
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-panel-constants.json · v'+version].filter(Boolean).join(' · ')
      }
      if(panelConstants&&version<=3&&name==='plotshape'&&kind===(version<=2?'內建':'Functions')){
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,'已核對台積電日 K 六種尺寸圓點的出現日期及標記參數'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-panel-constants.json · v'+version].filter(Boolean).join(' · ')
      }
      if(pivotLevelsCompared&&kind==='Functions'&&version>=5){
        const detail={
          'ta.pivot_point_levels':'台積電日 K 已核對六種樞軸的價位、缺值、連續重設及兩種錯誤診斷',
          'timeframe.change':'台積電日 K 已核對週、月切換、條件短路及不同呼叫位置的歷史',
          'request.security':'台積電日 K 已逐棒核對 00981A 週 K 月初重設的樞軸陣列及兩種合併方式',
        }[name]
        if(detail){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-pivot-levels.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(legacyMergeOptions && version<=2 && kind==='內建' && ['barmerge.gaps_off','barmerge.lookahead_on'].includes(name)){
        status='已通過官方對照'
        evidence='pine-taiwan-legacy-merge-options.json · v'+version+' 台積電原稿直接引用及跨股週線請求均拒編'
      }
      if(legacyMergeOptions && version===3 && (name==='security'||/^barmerge\.(?:gaps|lookahead)_(?:on|off)$/.test(name))){
        if(status!=='已通過官方對照')status+='。已核對台積電日 K 請求 00981A 週 K 的四種合併設定'
        evidence=[evidence,'pine-taiwan-legacy-merge-options.json · v3'].filter(Boolean).join(' · ')
      }
      if(hourlyCompared){
        const fn=name.replace(/^(?:ta|math)\./,'').replace(/\(\)$/,'')
        let detail
        if(kind==='Functions'||kind==='內建'&&version<=2){
          if(fn==='correlation')detail='已核對台股一小時 K 的平盤、低振幅與獨立缺值窗口'
          if(version<=4&&['na','nz','fixnan'].includes(fn))detail='已核對舊版動態除零和相關係數產生的正負無窮值'
          if(version>=5&&name==='request.security_lower_tf')detail='已核對台股一小時 K 內的一分 K 陣列數量、時點和量價摘要'
        }
        if(kind==='Variables'&&['time','time_close','open','high','low','close','volume'].includes(name))
          detail='已核對台股一小時 K 的時間及雙方量價相同的欄位'
        if(version<=4&&kind==='Operators'&&name==='/')detail='已核對舊版動態除以零及正負無窮的比較結果'
        if(detail){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-hour-data.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(missingSeriesCompared){
        const fn=name.replace(/^(?:ta|math)\./,'').replace(/\(\)$/,'')
        let detail
        if(kind==='Functions'||kind==='內建'&&version<=2){
          if(['na','nz','fixnan'].includes(fn))detail='已核對台股缺值、正負無窮及條件分支的逐棒補值'
          if(version>=4&&['sma','sum','ema','rma','wma','variance','stdev','dev','cum','highest','lowest','highestbars','lowestbars','linreg','change'].includes(fn))
            detail='已核對台股日 K 的缺值、正負無窮及第一個有效值'
          if(version>=5&&name==='request.security')detail='已核對台積電一小時 K 請求 00981A 日 K 缺值元組及兩種 gaps 設定'
        }
        if(kind==='Operators'&&name==='*'||name==='運算子與優先序')detail='已核對乘法保留正負無窮值的符號'
        if(detail){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-missing-series.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(riskCompared&&version>=4){
        const fn=name.replace(/\(\)$/,'')
        const rule={
          'strategy.risk.allow_entry_in':'方向限制、反向平倉與獨立下單',
          'strategy.risk.max_position_size':version===4?'部位上限與反手':'部位上限、同價掛單各自的數量及預設下單設定',
          ...(version>=5?{
            'strategy.risk.max_intraday_filled_orders':version===6?'開盤、收盤及跨日的成交筆數限制':'開盤成交筆數限制及已接受掛單',
            'strategy.risk.max_intraday_loss':version===5?'日 K 與一小時 K 虧損限制及既有掛單':'台股日 K 的現金虧損限制與平倉價格',
            'strategy.risk.max_drawdown':'回撤強制平倉及先前已接受的掛單',
            'strategy.risk.max_cons_loss_days':'連續虧損後的次棒平倉及保留掛單',
          }:{}),
        }[fn]
        if(rule){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,'已核對台股'+rule].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-risk.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(arraysCompared&&version>=5&&name==='request.security_lower_tf'){
        if(status!=='已通過官方對照')
          status+='。已核對同輸入一小時 K 的一分 K 浮點陣列統計，保留跨股輸入差異'
        evidence=[evidence,'pine-taiwan-arrays.json · intrabars-v'+version].filter(Boolean).join(' · ')
      }
      if(collectionsCompared&&version>=5&&name==='request.security'){
        if(status!=='已通過官方對照')status+='。已核對台積電日 K 向同泰週 K 請求純量、矩陣與映射的元組及複本'
        evidence=[evidence,'pine-taiwan-collections.json · weekly-v'+version].filter(Boolean).join(' · ')
      }
      if(vwapCompared){
        const spelling=name.replace(/\(\)$/,'')
        const vwap=spelling===(version>=5?'ta.vwap':'vwap')
        let detail,cases
        if(vwap){
          detail=version>=5?'已核對台積電日 K 與一小時 K 的錨點、標準差帶、缺值及跨週期 VWAP':
            '已核對台積電一小時 K 的 VWAP 變數、具名來源、歷史值及日 K 請求'
          detail+='。其他商品、週期及形成中的 K 棒待驗收'
          cases=version>=5?['daily','hour','lower']:['legacy','legacy-context']
        }else if(version>=5&&['request.security','request.security_lower_tf'].includes(spelling)){
          detail='已核對台積電日 K 與一小時 K 跨週期資料中的 VWAP 計算及落點'
          cases=[spelling==='request.security'?'hour':'lower']
        }else if(version<=4&&spelling==='security'){
          detail='已核對在台積電一小時 K 請求同股日 K 的 VWAP'
          cases=['legacy-context']
        }
        if(detail){
          if(status!=='已通過官方對照')status=[vwap||status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-vwap.json · '+cases.map(group=>group+'-v'+version).join(', ')].filter(Boolean).join(' · ')
        }
      }
      if(requestExpressionsCompared&&name.replace(/\(\)$/,'')===(version<=4?'security':'request.security')){
        const detail='台股日 K 已逐棒核對請求內的前置變數、歷史值及自訂函式'+
          (version===4?'，並核對命名引數和函式內的狀態':'')+
          (version>=2&&version<=4?'。已核對直接傳入可變變數的編譯診斷':'')
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-request-expressions.json · v'+version].filter(Boolean).join(' · ')
      }
      if(nestedExpressionsCompared&&name.replace(/\(\)$/,'')===(version<=4?'security':'request.security')){
        const detail='已核對台積電日 K 與環球晶月 K 的巢狀請求、內層函式及歷史索引'
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-nested-expressions.json · v'+version].filter(Boolean).join(' · ')
      }
      if(nestedLowerTimeframeCompared&&version>=5&&['request.security','request.security_lower_tf'].includes(name.replace(/\(\)$/,''))){
        const detail='已核對台積電與環球晶日月 K 的巢狀低週期陣列、歷史索引及固定與動態商品繫結'
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-nested-ltf.json · v'+version].filter(Boolean).join(' · ')
      }
      if(nestedArgumentsCompared){
        const request=name.replace(/\(\)$/,'')===(version<=4?'security':'request.security')
        const selector=(version<=3?['period','tickerid']:['timeframe.period','timeframe.isdaily','syminfo.tickerid']).includes(name)
        if(request||selector){
          const detail='已核對台積電與環球晶日月 K 的巢狀請求，商品及週期由函式或變數選定'
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-nested-arguments.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(nestedMergesCompared&&(name.replace(/\(\)$/,'')===(version<=4?'security':'request.security')||
        version>=3&&kind==='Constants'&&mergeConstants.has(name))){
        const detail='已核對台積電與 00662 分割停牌前後的日週 K 兩層歷史合併與缺值'
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-nested-merges.json · v'+version].filter(Boolean).join(' · ')
      }
      if(declarationCompared&&version>=4&&[version===4?'study':'indicator','plot','timeframe.isweekly','timeframe.isdaily'].includes(name.replace(/\(\)$/,''))){
        const detail='已用台積電日週 K 原生匯出核對宣告週期、缺值、取樣和正負繪圖位移'
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-declaration.json · v'+version].filter(Boolean).join(' · ')
      }
      if(legacyInputSettingsCompared&&version<=4){
        const fn=name.replace(/\(\)$/,'')
        const details={
          input:'整數、小數、布林、來源、週期、商品、時段與字串參數',
          security:version<=2?'由參數驅動的台股跨股週月 K 與預設前瞻合併':'由參數驅動的台股跨股週月 K 與預設收棒合併',
          sma:'參數選定來源的日 K 及週月 K 簡單移動平均',
          ema:'參數選定來源的日 K 指數移動平均',
          time:'參數指定時段的時間戳及缺值',
        }
        if(Object.hasOwn(details,fn)){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,'台股日 K 已逐棒核對'+details[fn]].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-legacy-params.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(inputSettingsCompared&&version>=5){
        const fn=name.replace(/\(\)$/,'')
        const details={
          input:'整數預設值及覆寫',
          'input.bool':version===5?'勾選、停用及圖表上的缺值':'勾選預設值',
          'input.int':'整數長度', 'input.float':'小數步進值', 'input.price':'觸發價',
          'input.time':'開始日期與時間戳', 'input.source':'收盤價、最高價及跨週期來源',
          'input.timeframe':'月 K 預設值、設定覆寫與資料請求',
          'input.symbol':'環球晶預設值與切換至台積電',
          'input.session':'開市時段與開棒落在時段外',
          'input.string':'EMA 與 SMA 選項', 'input.text_area':'多行文字',
          'input.color':'RGB 與透明度', 'input.enum':'自訂成員與分支',
          'request.security':'由商品、週期及來源參數驅動的高週期請求',
        }
        if(Object.hasOwn(details,fn)){
          const detail=details[fn]
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,'台股日 K 已逐棒核對'+detail].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-inputs.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(volumePeriodsCompared){
        const fn=name.replace(/^ta\./,'').replace(/\(\)$/,'')
        const common=['vwma','vwap','accdist'].includes(fn)
        const details={
          mfi:'的 MFI',obv:'的 OBV 變化量',accdist:'的 AD 變化量',pvt:'的 PVT 變化量',wad:'的 WAD 變化量',
          iii:'的 III',wvad:'的 WVAD',nvi:'的 NVI 與前一棒比值',pvi:'的 PVI 與前一棒比值',
          vwma:version<=3?'的固定期數、缺值來源與變動期數拒編位置':'的變動期數與缺值來源',
          vwap:version>=5?'的 VWAP、季錨點與標準差帶':'的 VWAP',
          'timeframe.change':'的月線切換位置',
        }
        const modern=Object.hasOwn(details,fn)||name==='request.security'
        if(common||version>=5&&modern){
          let detail=name==='request.security'?'已核對台積電週月 K 請求環球晶月 K 的量價、指標與對齊位置':
            '已核對台積電'+(version>=5?'週月':'月')+' K'+details[fn]
          if(version>=5&&['vwma','vwap','obv','iii'].includes(fn))detail+='，也核對環球晶月 K 請求'
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,detail].filter(Boolean).join('。')
          const cases=version>=5?['weekly-v'+version,'monthly-v'+version]:['legacy-v'+version]
          if(fn==='vwma'&&version<=3)cases.push('series-length-v'+version)
          evidence=[evidence,'pine-taiwan-volume-periods.json · '+cases.join(', ')].filter(Boolean).join(' · ')
        }
      }
      if(legacyRiskCompared&&version<=4){
        const rule={
          'strategy.risk.allow_entry_in':'方向限制與反向平倉',
          'strategy.risk.max_position_size':'部位上限與反手',
          'strategy.risk.max_intraday_filled_orders':'同價成交、風控平倉與隔日重設',
          'strategy.risk.max_intraday_loss':'隔日重設及日內虧損觸發價格',
          'strategy.risk.max_drawdown':'已實現回撤及先前掛單',
          'strategy.risk.max_cons_loss_days':'連續實現虧損及同價風控委託',
        }[name.replace(/\(\)$/,'')]
        if(rule){
          if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,'舊版台股日 K 已核對'+rule].filter(Boolean).join('。')
          evidence=[evidence,'pine-taiwan-legacy-risk.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      const files=examples.get(version+'/'+name)
      if(taiwanDollar&&(name==='currency.TWD'||name==='syminfo.currency')){
        const unavailable=name==='currency.TWD'?version<6:version<4
        if(unavailable)status='已通過官方對照'
        else if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,'台積電日 K 已逐棒核對報價幣別'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-dollar.json · v'+version+' · '+(unavailable?'同版拒絕識別字':'TWD')].filter(Boolean).join(' · ')
      }
      if(taiwanDollar&&version===5&&name==='currency.CNY'){
        status='台積電原生編譯拒絕使用此常數，與舊 BTCUSDT 對照的原生訊息差異待釐清'
        evidence='pine-taiwan-dollar.json · prior-cny-v5 · pine-dataset-syntax.json · constants5-cny'
      }
      if(kind==='Constants'&&drawingConstants?.has(version+'/'+name)){
        status='已通過官方對照'
        evidence=[evidence,'pine-taiwan-drawing-constants.json · v'+version].filter(Boolean).join(' · ')
      }
      if(kind==='Constants'&&fieldSelectors?.has(version+'/'+name)){
        status='已通過官方對照'
        evidence='pine-taiwan-field-selectors.json · v'+version+' · 常數字串值'
      }
      if((kind==='Constants'||kind==='內建')&&strategyConstants?.has(version+'/'+name)){
        status='已通過官方對照'
        evidence=[evidence,'pine-taiwan-strategy-constants.json · v'+version+' · 常數字串值及四種相等比較'].filter(Boolean).join(' · ')
      }
      if(mixedOca?.has(version+'/'+name)){
        if(status!=='已通過官方對照')status+='。已核對以原生字串與常數混用時的群組限價成交、部位和損益'
        evidence=[evidence,'pine-taiwan-mixed-oca.json · v'+version].filter(Boolean).join(' · ')
      }
      if (kind==='Constants' && volumeFormat?.has(version+'/'+name)) {
        if(status!=='已通過官方對照')status+='。已核對台股指標成交量圖例與逐棒原值'
        evidence=[evidence,'pine-taiwan-volume-format.json · pine-taiwan-volume-format-legend.json · v'+version].filter(Boolean).join(' · ')
      }
      if (kind==='Constants' && formatConstants?.has(version+'/'+name)) {
        if (status!=='已通過官方對照') status+='。已核對常數在台股圖例標題中的字串值'
        evidence=[evidence,'pine-taiwan-format-constants.json · v'+version].filter(Boolean).join(' · ')
      }
      if (quoteStrings?.has(version+'/'+name)) {
        if (status!=='已通過官方對照') status+='。已逐字核對台積電九日的數字轉字串結果'
        evidence=[evidence,'pine-taiwan-quote-strings.json · v'+version].filter(Boolean).join(' · ')
      }
      if(weeklyMergeInputs&&(version===3||version===4)){
        if(kind==='Constants'&&mergeConstants.has(name)){
          status='已通過官方對照'
          evidence='pine-taiwan-weekly-merge-inputs.json · v'+version+' · 布林條件、相等比較、input 預設值、四種跨股週線合併及型別診斷'
        }else if(name==='security'){
          status+='。已核對四種週線合併的缺值、參數切換，以及以輸入或序列布林值指定合併模式的拒編結果'
          evidence=[evidence,'pine-taiwan-weekly-merge-inputs.json · v'+version].filter(Boolean).join(' · ')
        }else if(kind==='Functions'&&name==='input'){
          if(status!=='已通過官方對照')status+='。已核對四種 barmerge 常數作為布林預設值時的逐棒結果'
          evidence=[evidence,'pine-taiwan-weekly-merge-inputs.json · v'+version+' · input 預設值'].filter(Boolean).join(' · ')
        }
      }
      if(priceMath&&(kind==='Functions'||kind==='內建')&&stockMathNames.has(version>=5?name.match(/^math\.(\w+)$/)?.[1]:name)){
        if(status!=='已通過官方對照')status+='。已逐棒核對台積電日 K 的正負價差、缺值及多空條件'
        evidence=[evidence,'pine-taiwan-price-math.json · v'+version].filter(Boolean).join(' · ')
      }
      if(plotStyles&&((name==='plot'&&(kind==='Functions'||kind==='內建'))||
        (kind==='Constants'||kind==='內建')&&plotStyles.has(version+'/'+name))){
        if(status!=='已通過官方對照')status+='。已核對台積電日 K 的繪圖樣式選項、逐棒數值與缺值'
        evidence=[evidence,'pine-taiwan-plot-styles.json · v'+version].filter(Boolean).join(' · ')
      }
      if(candlePaths&&((name==='plot'&&(kind==='Functions'||kind==='內建'))||
        (kind==='Constants'||kind==='內建')&&candlePaths.has(version+'/'+name))){
        if(status!=='已通過官方對照')status+='。已核對台積電日 K 截圖涵蓋的線段與缺口，其他樣式及邊緣仍待對照'
        evidence=[evidence,(taiwanV6?'pine-taiwan-candle-paths-v6.json':'pine-taiwan-candle-paths.json')+' · v'+version].filter(Boolean).join(' · ')
      }
      if(plotStyles&&kind==='此版本未宣告'&&
        (version===2&&name==='stepline'||version===4&&name==='plot.style_stepline_diamond')){
        status='已通過官方對照'
        evidence='pine-taiwan-plot-styles.json · v'+version+' · 首則未宣告識別字診斷與位置'
      }
      if(trixCompared){
        const lookup=name===(version<=4?'trix':'ta.trix')&&kind==='此版本未宣告'
        const functions=version<=4?['ema','log','change','cross']:['ta.ema','math.log','ta.change','ta.cross']
        if(lookup||(kind==='Functions'||kind==='內建')&&functions.includes(name)){
          if(lookup)status='已通過官方對照'
          else if(status!=='已通過官方對照')status+='。台積電日 K 的三重 EMA、暖機與訊號交叉已逐棒核對'
          evidence=[evidence,'pine-taiwan-trix.json · v'+version].filter(Boolean).join(' · ')
        }
      }
      if(stochasticCompared&&(kind==='Functions'||kind==='內建')&&
         ['stoch','sma','crossover','crossunder'].some(fn=>name===(version>=5?'ta.':'')+fn)){
        const changed=version===1||version===6?'，並已核對從九期改為三期後的重算':''
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,'台積電日 K 已核對九期 RSV、K、D、交叉及單日零振幅'+changed].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-stochastic.json · v'+version].filter(Boolean).join(' · ')
      }
      if(weeklyBenchmark&&(kind==='Functions'||kind==='內建')&&
         (name===(version>=5?'request.security':'security')||name===(version>=5?'ta.sma':'sma'))){
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,'已核對 2330 日 K 請求 00981A 前週收盤、四週均線與合併後四日均線'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-weekly-benchmark.json · v'+version].filter(Boolean).join(' · ')
      }
      if(twentyWeek&&(kind==='Functions'||kind==='內建')&&
          [version>=5?'request.security':'security',...['sma','wma','vwma'].map(fn=>(version>=5?'ta.':'')+fn)].includes(name)){
        if(status!=='已通過官方對照')status+='。已核對台積電 20 週均線與第一根有效日 K'
        evidence=[evidence,'pine-taiwan-twenty-week.json · v'+version].filter(Boolean).join(' · ')
      }
      if(etfVolume&&(name==='volume'||name===(version>=5?'request.security':'security'))){
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,'已核對 00981A 跨股日量、週量與截止日的部分週 K，六日來源股數有差異'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-etf-volume.json · v'+version].filter(Boolean).join(' · ')
      }
      if(files && status!=='已通過官方對照'){
        status+= '。'+files.length+' 支已產生圖層的原碼含此拼法'
        evidence=[evidence,'pine-corpus.json · '+files[0]].filter(Boolean).join(' · ')
      }
      if(priceArrowsCompared&&name==='plotarrow'){
        status=[status==='待逐項對照'?'':status,'已核對台積電日 K 的開收差、反向訊號右移一棒及缺值位置。箭頭像素高度與其他位移仍待核對'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-price-arrows.json · v'+version].filter(Boolean).join(' · ')
      }
      if(tsmcFilingShares&&name===(version<=4?'financial':'request.financial')){
        if(version<=3)status='已通過官方對照'
        else status+='。台積電日 K 已核對五組財報欄位與期間，其他台股資料仍待核對'
        evidence=[evidence,'pine-tsmc-filing-shares.json · v'+version].filter(Boolean).join(' · ')
      }
      if(tradeRecords && (version<=4 ? name==='strategy.closedtrades.exit_comment' :
        /^strategy\.(?:opentrades\.entry|closedtrades\.(?:entry|exit))_(?:id|comment|bar_index)$/.test(name))){
        if(version<=4)status='已通過官方對照'
        else if(status!=='已通過官方對照')
          status=[status==='待逐項對照'?'':status,'已核對台積電日 K 分批平倉、停利、停損與未平倉交易的委託名稱、備註及成交棒。盤中重算仍待對照'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-trade-records.json · v'+version].filter(Boolean).join(' · ')
      }
      if(tradeRecords&&version>=5&&['strategy.entry','strategy.order','strategy.exit','strategy.close','strategy.close_all'].includes(name)){
        if(status!=='已通過官方對照')status+='。已核對台積電日 K 模擬交易的空備註、空格及進出場訊號'
        evidence=[evidence,'pine-taiwan-trade-records.json · v'+version].filter(Boolean).join(' · ')
      }
      if(version<=4&&kind==='此版本未宣告'&&
         /^strategy\.(?:open|closed)trades\./.test(name)&&name!=='strategy.closedtrades.exit_comment'){
        if(tradeValues?.diagnostics.has(version+'/'+name)){
          status='已通過官方對照'
          evidence='pine-taiwan-trade-values.json · v'+version+' · '+name
        }else status='已依 v5 規格限制舊版函式。待同版原生診斷'
      }
      if(tradeValues&&version>=5&&(/^strategy\.(?:open|closed)trades\.(?:entry_price|entry_time|size|commission|profit(?:_percent)?|max_(?:runup|drawdown)(?:_percent)?)$/.test(name)||
         ['strategy.closedtrades.exit_price','strategy.closedtrades.exit_time','strategy.opentrades.capital_held'].includes(name))){
        if(status!=='已通過官方對照')status=[status==='待逐項對照'?'':status,'已逐棒核對台積電日 K 分批平倉、空單與期末持倉的交易金額及百分比。盤中重算仍待核對'].filter(Boolean).join('。')
        evidence=[evidence,'pine-taiwan-trade-values.json · v'+version].filter(Boolean).join(' · ')
      }
      if(taiwanV6 && status==='已通過官方對照' && evidence.includes('BTCUSDT') && !evidence.includes('pine-taiwan-'))
        status='已在 BTCUSDT 圖表核對，待相同台股輸入的 v6 原生對照'
      rows.push({ version, kind, name, source, status, evidence })
    }
  }
  const registered=registeredSeries()
  const dataRows=dataCoverageRows(registered).filter(row=>requestedVersion===undefined||row.version===requestedVersion)
  if(datasetSyntax){
    const tested=new Set(datasetSyntax.results.map(r=>JSON.stringify([r.version,r.category,r.name])))
    const nativeEntries=new Map(datasetSyntax.nativeCashFlows.captures.flatMap(c=>
      Object.values(c.checks).map(field=>[c.version+'/'+field.financialId+'/'+field.period,field])))
    const fiscal=datasetSyntax.nativeFiscalStatements
    const fiscalCases=new Set(fiscal.captures.flatMap(c=>Object.values(c.checks).map(v=>c.version+'/'+v.field+'/'+v.period)))
    const issuerByField=Object.groupBy(fiscal.issuer.rows,row=>row.field+'/'+row.period)
    for(const row of dataRows){
      if(row.version===4 && row.name==='financial()'){
        row.status+='。已用同版 TradingView 日 K 匯出核對台積電 20 組欄位與期間'
        row.evidence='pine-dataset-syntax.json · nativeFiscalStatements · day-v4'
      }
      if(financialEPSMatched && ((row.version===4 && row.name==='financial()') ||
        row.kind==='財報欄位與期間'&&/^EARNINGS_PER_SHARE_(?:BASIC|DILUTED)\/F[QY]$/.test(row.name))){
        row.status+='。本站已接入台積電 2022 至 2026 已申報期間，已逐棒核對兩種 gaps 及相同輸入區段'
        row.evidence=[row.evidence,'pine-taiwan-financial-eps.json · v'+row.version].filter(Boolean).join(' · ')
      }
      if(taiwanTTMCompared && row.version===6 &&
        /^EARNINGS_PER_SHARE(?:_BASIC|_DILUTED)?\/TTM$/.test(row.name)){
        row.status='台積電 2023 年第一季至 2026 年第三季的金額與歷史落點相符，其他台股來源待核對'
        row.evidence=[row.evidence,'pine-taiwan-ttm.json · v6'].filter(Boolean).join(' · ')
      }
      if(taiwanTTMCompared && row.version===6 &&
        /^(?:(?:BASIC|DILUTED)_SHARES_OUTSTANDING\/F[QY]|(?:DILUTED_)?NET_INCOME\/FQ)$/.test(row.name)){
        row.status=row.name==='DILUTED_SHARES_OUTSTANDING/FQ'&&!tsmcFilingShares
          ? '本站已接入台積電季報股數。2026 年第三季原生值等於九個月股數，單季來源差異待驗收'
          : '本站台積電已核對同輸入的日、週、月 K 區段，其他台股來源待核對'
        row.evidence=[row.evidence,'pine-taiwan-ttm.json · v6'].filter(Boolean).join(' · ')
      }
      if(financialFilingsCompared && row.version===4 && row.name==='financial()'){
        row.status+='。已核對環球晶日 K 上的跨股財報同輸入區段，資料來源差異見報告'
        row.evidence=[row.evidence,'pine-taiwan-financial-filings.json · v4'].filter(Boolean).join(' · ')
      }
      if(issuerEPSCompared && row.version===4 && row.name==='financial()'){
        row.status+='。已重播環球晶日 K 的基本與稀釋 EPS、股數以及兩種 gaps 樣本'
        row.evidence=[row.evidence,'pine-taiwan-issuer-eps.json · v4'].filter(Boolean).join(' · ')
      }
      if(shareBasisCompared && row.version===4 && row.name==='financial()'){
        row.status+='。已重播台積電與環球晶日 K 的期末流通股數、基本及稀釋 EPS 樣本'
        row.evidence=[row.evidence,'pine-taiwan-share-basis.json · v4'].filter(Boolean).join(' · ')
      }
      if(gwcCostsCompared && row.version===4 && row.name==='financial()'){
        row.status+='。已重播環球晶日 K 的毛利、成本、折舊與攤銷樣本'
        row.evidence=[row.evidence,'pine-taiwan-gwc-costs.json · v4'].filter(Boolean).join(' · ')
      }
      const isFinancialField=row.kind==='財報欄位與期間'
      const shareChecks=isFinancialField ? shareBasisByField[row.name] : undefined
      const filedChecks=isFinancialField ? shareChecks??issuerEPSByField[row.name]??financialFilingsByField[row.name] : undefined
      const gwcChecks=isFinancialField ? gwcCostsByField[row.name] : undefined
      if((filedChecks || gwcChecks) && row.version>=5){
        if(gwcChecks)row.status=row.status.replace('需登錄商品與會計期間的來源，待逐項對照',
          '環球晶已有可核對的本站資料，其他商品來源待核對')
        if(shareChecks && row.name==='TOTAL_SHARES_OUTSTANDING/FQ')
          row.status=row.status.replace('需登錄商品與會計期間的來源，待逐項對照',
            '鴻海與環球晶已接入股本和庫藏股，其他商品來源待核對')
        for(const [ticker,issuer] of [['TWSE_DLY:2317','鴻海'],['TPEX:6488','環球晶']]){
          const entries=ticker==='TPEX:6488' && gwcChecks ? gwcChecks : filedChecks??[]
          const checks=Object.groupBy(entries.filter(entry=>entry.ticker===ticker),entry=>entry.status)
          if(checks.matched)row.status+='。'+issuer+' '+checks.matched.length+' 筆財報更新的金額與歷史落點相符'
          if(checks.differentAmount)row.status+='。'+issuer+' '+checks.differentAmount.length+' 筆本站財報金額與原生值有差異'
          if(checks.unavailable)row.status+='。'+issuer+' '+checks.unavailable.length+' 筆缺少'+
            (entries===gwcChecks||entries===shareChecks?'本站前期財報':'原生精度或完整期間的本站來源')
        }
        if(financialFilingsByField[row.name])
          row.evidence=[row.evidence,'pine-taiwan-financial-filings.json · v'+row.version].filter(Boolean).join(' · ')
        if(issuerEPSByField[row.name])
          row.evidence=[row.evidence,'pine-taiwan-issuer-eps.json · v'+row.version].filter(Boolean).join(' · ')
        if(shareChecks)
          row.evidence=[row.evidence,'pine-taiwan-share-basis.json · v'+row.version].filter(Boolean).join(' · ')
        if(gwcChecks)
          row.evidence=[row.evidence,'pine-taiwan-gwc-costs.json · v'+row.version].filter(Boolean).join(' · ')
      }
      if(isFinancialField && row.version>=5 && emptyIssuerEPS.has(row.name)){
        row.status+='。鴻海與環球晶的半年欄位在原生與本站重播均為 na'
        row.evidence=[row.evidence,'pine-taiwan-issuer-eps.json · v'+row.version].filter(Boolean).join(' · ')
      }
      if(isFinancialField && row.version>=5 && emptyShareBasis.has(row.name))
        row.evidence=[row.evidence,'pine-taiwan-share-basis.json · v'+row.version].filter(Boolean).join(' · ')
      if(isFinancialField && row.version>=5 && emptyGWCCosts.has(row.name)){
        row.status+='。環球晶的半年欄位在原生匯出與本站重播均為 na'
        row.evidence=[row.evidence,'pine-taiwan-gwc-costs.json · v'+row.version].filter(Boolean).join(' · ')
      }
      if(!tested.has(JSON.stringify([row.version,row.kind,row.name])))continue
      row.status+='。已測原始參數及兩種 gaps 的五棒合成序列'
      row.evidence=[row.evidence,'pine-dataset-syntax.json'].filter(Boolean).join(' · ')
      const economicPairs=nativeEconomic?.observations.filter(d=>
        row.kind==='經濟欄位'&&d.field===row.name || row.kind==='經濟地區'&&d.region===row.name)
      if(economicPairs?.length){
        row.status+='。已用 TradingView 原生匯出核對 '+economicPairs.map(d=>d.region+'/'+d.field).join('、')+' 的歷史合併'
        if(economicPairs.some(d=>d.symbol==='ECONOMICS:TWINTR'))
          row.status+='。台灣重貼現率已用央行公告逐筆核對'
        if(economicPairs.some(d=>d.symbol==='ECONOMICS:USINTR'))
          row.status+='。美國利率已用聯準會公告逐筆核對目標區間上限與發布時間'
        if(economicPairs.some(d=>d.region==='US'&&['CPI','NFP'].includes(d.field)))
          row.status+='。已接入 BLS 與 ALFRED，核對美國月資料的缺月及分析日期修訂'
        if(economicPairs.some(d=>d.region==='TW'&&['CPI','IRYY','UR'].includes(d.field))){
          row.status+='。已接入主計總處月報，保留兩次 CPI 改基期與季調修訂，逐項列出月值差異'
          row.evidence+=' · dgbasMonthly'
        }
        row.evidence+=' · nativeEconomic · v'+row.version
      }
      if(row.kind==='財報欄位與期間' && nativeEntries.has(row.version+'/'+row.name)){
        row.status+=row.name.endsWith('/FH')
          ? '。TradingView 匯出的台積電半年值為 na，本站可依已公布財報計算，商品涵蓋仍待驗收'
          : '。與 TradingView 匯出核對季末落點及同來源的序列值，本站原始申報金額有差異'
        row.evidence+=' · nativeCashFlows'
      }
      if(row.kind==='財報欄位與期間' && fiscalCases.has(row.version+'/'+row.name)){
        const records=issuerByField[row.name]??[]
        row.status+='。已用 TradingView 網頁匯出核對台積電的原始欄位請求與兩種 gaps'
        if(row.name.endsWith('/FH'))row.status+='，匯出為 na，本站有已公布的半年資料'
        else if(!records.length)row.status+='，本站申報金額待對照'
        else if(records.every(r=>r.status==='same'))row.status+='，已取得的本站申報金額逐筆相符，其他商品及期間待驗收'
        else row.status+='，本站申報金額仍有差異'
        row.evidence+=' · nativeFiscalStatements'
      }
      if(tsmcFiscalPeriodsCompared&&row.version>=4){
        let detail
        if(row.version===4&&row.name==='financial()')
          detail='台積電已逐棒核對營收、稅前淨利與淨利的 FY、TTM 及六個科目的 FH 缺值'
        else if(row.kind==='財報欄位與期間'){
          if(tsmcVerifiedFiscalPeriods.has(row.name))detail='台積電的金額、日 K 期末落點與兩種 gaps 相符，其他台股待核對'
          if(tsmcFiscalAmountDifferences.has(row.name))detail='較早的台積電樣本期末落點相符，當次重播的申報金額與 TradingView 有差異'
          if(row.name==='PRETAX_INCOME/FQ'&&row.version===6)detail='台積電扣除權益法認列的關聯企業損益後，11 筆季報金額和分鐘落點相符'
          if(/^(?:TOTAL_REVENUE|GROSS_PROFIT|OPER_INCOME|PRETAX_INCOME|NET_INCOME|RETAINED_EARNINGS)\/FH$/.test(row.name))
            detail='台積電樣本的兩種 gaps 均為 na，已登錄的半年申報可依本站資料取得'
        }
        if(detail){
          row.status+='。'+detail
          row.evidence=[row.evidence,'pine-tsmc-fiscal-periods.json · v'+row.version].filter(Boolean).join(' · ')
        }
      }
    }
  }
  if(tsmcFilingShares)for(const row of dataRows){
    if(row.kind!=='財報欄位與期間')continue
    if(row.name==='financial()'||
       ['BASIC_SHARES_OUTSTANDING/FQ','DILUTED_SHARES_OUTSTANDING/FQ','EARNINGS_PER_SHARE_DILUTED/FQ',
        'DILUTED_SHARES_OUTSTANDING/FY','NET_INCOME/FQ'].includes(row.name)){
      row.status+='。台積電日 K 已核對截至 2026-11-27 的申報數值與歷史落點'
      row.evidence=[row.evidence,'pine-tsmc-filing-shares.json · v'+row.version].filter(Boolean).join(' · ')
    }
  }
  if(taiwanV6&&!datasetSyntax&&storedSyntax){
    let tested
    try{tested=assertTaiwanV6DatasetSyntax(storedSyntax,hash??storedSyntax.runtime_sha256)}catch{/* No verified syntax for this build. */}
    for(const row of dataRows){
      if(!tested?.has(JSON.stringify([row.kind,row.name])))continue
      row.status+='。已測原始參數及兩種 gaps 的五棒合成序列'
      row.evidence=[row.evidence,'pine-dataset-syntax.json · v6'].filter(Boolean).join(' · ')
    }
  }
  const allRows=[...rows,...dataRows]
  if(!taiwanStocks)return allRows
  if(taiwanV6){
    const equity=taiwanIssuerEquityEvidence(hash)
    const extremesFile=new URL('pine-taiwan-equity-extremes.json',parityDirectory)
    const extremesReport=existsSync(extremesFile)?JSON.parse(readFileSync(extremesFile)):undefined
    const extremes=taiwanEquityExtremesEvidence(extremesReport,hash)
    const arithmeticFile=new URL('pine-taiwan-equity-arithmetic.json',parityDirectory)
    const arithmetic=taiwanEquityArithmeticEvidence(existsSync(arithmeticFile)?JSON.parse(readFileSync(arithmeticFile)):undefined,hash)
    const marginFile=new URL('pine-taiwan-margin-calls.json',parityDirectory)
    const margin=taiwanMarginCallEvidence(existsSync(marginFile)?JSON.parse(readFileSync(marginFile)):undefined,hash)
    const arraysFile=new URL('pine-taiwan-arrays.json',parityDirectory)
    const arrays=existsSync(arraysFile)?JSON.parse(readFileSync(arraysFile)):undefined
    const sorted=taiwanSortIndexEvidence(arrays,hash)
    const holderReport=new URL('pine-taiwan-holder-profiles.json',parityDirectory)
    const holderLegend=new URL('pine-taiwan-holder-profiles-legend.json',parityDirectory)
    const holders=existsSync(holderReport)&&existsSync(holderLegend)&&taiwanShareholderEvidence(
      JSON.parse(readFileSync(holderReport)),JSON.parse(readFileSync(holderLegend)),hash,rendererHash)
    const shareFile=new URL('pine-taiwan-common-shares.json',parityDirectory)
    const shares=taiwanCommonShareEvidence(existsSync(shareFile)?JSON.parse(readFileSync(shareFile)):undefined,hash)
    const annualFile=new URL('pine-taiwan-annual-shares.json',parityDirectory)
    const annualShares=existsSync(annualFile) && taiwanAnnualShareEvidence(JSON.parse(readFileSync(annualFile)),hash)
    const bookFile=new URL('pine-taiwan-book-value.json',parityDirectory)
    const bookValue=existsSync(bookFile) && taiwanBookValueEvidence(JSON.parse(readFileSync(bookFile)),hash)
    const boxFile = new URL('pine-taiwan-range-boxes.json', parityDirectory)
    const boxLegend = new URL('pine-taiwan-range-boxes-legend.json', parityDirectory)
    const rangeBoxes = existsSync(boxFile) && existsSync(boxLegend) && taiwanRangeBoxEvidence(
      JSON.parse(readFileSync(boxFile)), JSON.parse(readFileSync(boxLegend)), hash, rendererHash)
    const weekFile = new URL('pine-taiwan-weekly-inputs.json', parityDirectory)
    const weeklyInputs = existsSync(weekFile) && taiwanWeeklyInputEvidence(JSON.parse(readFileSync(weekFile)),hash)
    const strokeFile=new URL('pine-taiwan-strokes.json',parityDirectory)
    const strokeLegend=new URL('pine-taiwan-strokes-legend.json',parityDirectory)
    const strokes=existsSync(strokeFile)&&existsSync(strokeLegend)&&taiwanStrokeEvidence(
      JSON.parse(readFileSync(strokeFile)),JSON.parse(readFileSync(strokeLegend)),hash,rendererHash)
    const enumReport=new URL('pine-taiwan-enum-inputs.json',parityDirectory),enumLegend=new URL('pine-taiwan-enum-inputs-legend.json',parityDirectory)
    const enumInputs=existsSync(enumReport)&&existsSync(enumLegend)&&taiwanEnumInputEvidence(
      JSON.parse(readFileSync(enumReport)),JSON.parse(readFileSync(enumLegend)),hash,rendererHash)
    const activeReport=new URL('pine-taiwan-active-inputs.json',parityDirectory),activeLegend=new URL('pine-taiwan-active-inputs-legend.json',parityDirectory)
    const activeInputs=existsSync(activeReport)&&existsSync(activeLegend)&&taiwanActiveInputEvidence(
      JSON.parse(readFileSync(activeReport)),JSON.parse(readFileSync(activeLegend)),hash,rendererHash)
    const footprintReport=new URL('pine-taiwan-footprint-rows.json',parityDirectory),footprintLegend=new URL('pine-taiwan-footprint-rows-legend.json',parityDirectory)
    const footprintRows=existsSync(footprintReport)&&existsSync(footprintLegend)&&taiwanFootprintRowsEvidence(
      JSON.parse(readFileSync(footprintReport)),JSON.parse(readFileSync(footprintLegend)),hash,rendererHash)
    const resolutionReport=new URL('pine-taiwan-resolution-units.json',parityDirectory)
    const resolutionUnits=existsSync(resolutionReport)&&taiwanResolutionEvidence(JSON.parse(readFileSync(resolutionReport)),hash,rendererHash)
    const boxCoordinates = new Set(['box.new', 'box.copy', 'box.delete', 'box.all',
      'box.set_left', 'box.set_right', 'box.set_top', 'box.set_bottom', 'box.set_lefttop', 'box.set_rightbottom',
      'box.set_top_left_point', 'box.set_bottom_right_point', 'box.get_left', 'box.get_right',
      'box.get_top', 'box.get_bottom', 'chart.point.from_index', 'chart.point.from_time'])
    const boxBounds = new Set(['box.new', 'box.set_lefttop', 'box.set_rightbottom', 'box.set_bottom_right_point'])
    const profileFile=new URL('pine-taiwan-profile-capital.json',parityDirectory)
    const profileLegend=new URL('pine-taiwan-profile-capital-legend.json',parityDirectory)
    const profileCapital=existsSync(profileFile) && existsSync(profileLegend) && taiwanProfileCapitalEvidence(
      JSON.parse(readFileSync(profileFile)),JSON.parse(readFileSync(profileLegend)),hash,rendererHash)
    const balanceFile=new URL('pine-taiwan-balance-sheets.json',parityDirectory)
    const balances=taiwanBalanceSheetEvidence(existsSync(balanceFile)?JSON.parse(readFileSync(balanceFile)):undefined,hash)
    const ratioFile=new URL('pine-taiwan-balance-ratios.json',parityDirectory)
    const ratios=taiwanBalanceRatioEvidence(existsSync(ratioFile)?JSON.parse(readFileSync(ratioFile)):undefined,hash)
    const halfYearFile=new URL('pine-taiwan-half-year-balances.json',parityDirectory)
    const halfYear=existsSync(halfYearFile) && taiwanHalfYearBalanceEvidence(JSON.parse(readFileSync(halfYearFile)),hash)
    const equityReports=['window','workspace','accounts'].map(name=>new URL('pine-taiwan-honhai-equity-'+name+'.json',parityDirectory))
    const equityAccounts=halfYear && equityReports.every(file=>existsSync(file)) &&
      taiwanEquityAccountEvidence(...equityReports.map(file=>JSON.parse(readFileSync(file))),hash,rendererHash)
    const precisionFile=new URL('pine-taiwan-financial-precision.json',parityDirectory)
    const precision=existsSync(precisionFile) && taiwanFinancialPrecisionEvidence(JSON.parse(readFileSync(precisionFile)),hash)
    const profitFile=new URL('pine-taiwan-profit-margins.json',parityDirectory)
    const profitMargins=taiwanProfitMarginEvidence(existsSync(profitFile)?JSON.parse(readFileSync(profitFile)):undefined,hash)
    const growthFile = new URL('pine-taiwan-fiscal-growth.json', parityDirectory)
    const bufferFile = new URL('pine-taiwan-history-buffers.json',parityDirectory)
    const historyBuffers=existsSync(bufferFile)&&taiwanHistoryBufferEvidence(JSON.parse(readFileSync(bufferFile)),hash,rendererHash)
    const momentumFile=new URL('pine-taiwan-momentum.json',parityDirectory)
    const momentum=existsSync(momentumFile)&&taiwanMomentumEvidence(JSON.parse(readFileSync(momentumFile)),hash,rendererHash)
    const regularMinuteFile = new URL('pine-taiwan-regular-minutes.json',parityDirectory)
    const regularMinutes = existsSync(regularMinuteFile) && taiwanRegularMinuteEvidence(JSON.parse(readFileSync(regularMinuteFile)),hash,rendererHash)
    const minuteVolumeFile = new URL('pine-taiwan-minute-evidence.json',parityDirectory)
    const minuteVolume = existsSync(minuteVolumeFile) && taiwanMinuteVolumeEvidence(JSON.parse(readFileSync(minuteVolumeFile)),hash,rendererHash)
    const scriptNames = nativeScriptNames(verifiedTaiwanReplayInput)
    const scriptNameFile = new URL('pine-taiwan-script-names.json',parityDirectory)
    const quoteFile=new URL('pine-taiwan-table-cells.json',parityDirectory)
    const quoteView=new URL('pine-taiwan-table-cells-legend.json',parityDirectory)
    const quoteTables=existsSync(quoteFile)&&existsSync(quoteView)&&taiwanQuoteTableEvidence(
      JSON.parse(readFileSync(quoteFile)),JSON.parse(readFileSync(quoteView)),hash,rendererHash)
    const tableRowFile=new URL('pine-taiwan-table-rows.json',parityDirectory)
    const indexFile=new URL('pine-taiwan-table-indices.json',parityDirectory)
    const indexView=new URL('pine-taiwan-table-indices-legend.json',parityDirectory)
    const tableIndices=existsSync(indexFile)&&existsSync(indexView)&&taiwanTableIndexEvidence(
      JSON.parse(readFileSync(indexFile)),JSON.parse(readFileSync(indexView)),hash,rendererHash)
    const namedTableFile=new URL('pine-taiwan-tables.json',parityDirectory)
    const namedTable=existsSync(namedTableFile)&&taiwanNamedTableCellEvidence(JSON.parse(readFileSync(namedTableFile)),hash)
    const tableRowView=new URL('pine-taiwan-table-rows-legend.json',parityDirectory)
    const tableRows=existsSync(tableRowFile)&&existsSync(tableRowView)&&taiwanTableRowEvidence(
      JSON.parse(readFileSync(tableRowFile)),JSON.parse(readFileSync(tableRowView)),hash,rendererHash)
    const scriptNameReplay = existsSync(scriptNameFile) && verifyScriptNames(JSON.parse(readFileSync(scriptNameFile)),hash,verifiedTaiwanReplayInput,scriptNames)
    const fiscalGrowth = existsSync(growthFile) && taiwanFiscalGrowthEvidence(JSON.parse(readFileSync(growthFile)), hash)
    const costFile=new URL('pine-taiwan-revenue-costs.json',parityDirectory)
    const costs=taiwanRevenueCostEvidence(existsSync(costFile)?JSON.parse(readFileSync(costFile)):undefined,hash)
    const endpointFile=new URL('pine-taiwan-chart-endpoints.json',parityDirectory)
    const timestampFile=new URL('pine-taiwan-timestamps.json',parityDirectory)
    const timestamps=existsSync(timestampFile)&&taiwanTimestampEvidence(JSON.parse(readFileSync(timestampFile)),hash)
    const polylineFile=new URL('pine-taiwan-polylines.json',parityDirectory)
    const minuteFile=new URL('pine-taiwan-minute-constituents.json',parityDirectory)
    const minuteVerified=existsSync(minuteFile)&&taiwanMinuteConstituentEvidence(JSON.parse(readFileSync(minuteFile)),hash)
    const historyReceipts=stockHistoryReports.flatMap(name=>{
      const file=new URL(name,parityDirectory)
      const report=existsSync(file)&&JSON.parse(readFileSync(file))
      return taiwanStockHistoryEvidence(report,hash)?[{name,matched:matchedStockHistory(report)}]:[]
    })
    const displayFile=new URL('pine-taiwan-display.json',parityDirectory)
    const chartDisplayFile=new URL('pine-taiwan-display-legend.json',parityDirectory)
    const displayReport=existsSync(displayFile)&&JSON.parse(readFileSync(displayFile))
    const displayVerified=taiwanDisplayEvidence(displayReport,hash)
    const displayRendered=displayVerified&&existsSync(chartDisplayFile)&&
      taiwanDisplayChartEvidence(displayReport,JSON.parse(readFileSync(chartDisplayFile)),hash,rendererHash)
    const pendingDisplay={
      'display.all':'五個具名位置相加及其餘集合均已核對。密集價格標籤的排列待驗證',
      'display.price_scale':'已核對獨立價格標籤及顯示位置運算。多個標籤相鄰或重疊時的排列待驗證',
      'display.pine_screener':'已核對台股圖表上的顯示位置與集合運算。原生 Pine Screener 欄位待驗證',
    }
    const verifiedDisplayNames=new Set(['display.none','display.pane','display.status_line','display.data_window',...Object.keys(pendingDisplay)])
    const polylines=existsSync(polylineFile)&&taiwanPolylineEvidence(JSON.parse(readFileSync(polylineFile)),hash)
    const collectionFile=new URL('pine-taiwan-polyline-collection.json',parityDirectory)
    const collection=existsSync(collectionFile)&&taiwanPolylineCollectionEvidence(JSON.parse(readFileSync(collectionFile)),hash)
    const allocationFile=new URL('pine-taiwan-polyline-allocation.json',parityDirectory)
    const allocation=existsSync(allocationFile)&&taiwanPolylineCollectionEvidence(JSON.parse(readFileSync(allocationFile)),hash,'allocation')
    const polylineScopes=new Map([
      ['polyline','已核對型別宣告、缺值物件與不支援的轉型。即時物件狀態待驗證'],
      ['polyline.all','已核對同一作用域內的物件名單、重新賦值、持久變數與陣列。即時物件順序待驗證'],
      ['polyline.new','已核對建立時複製頂點、線寬、線型、宣告上限及持久變數保留的線條。曲線像素與即時更新待驗證'],
      ['polyline.delete','已核對缺值、重複刪除和方法語法。即時刪除後的逐筆狀態待驗證'],
    ])
    const endpoints=existsSync(endpointFile)&&taiwanChartEndpointEvidence(JSON.parse(readFileSync(endpointFile)),hash)
    const endpointScopes=new Map([
      ['last_bar_index','已核對台積電主圖、鴻海日週線及一分鐘子棒的末棒索引與主圖歷史下標。盤中新增 K 棒待驗證'],
      ['last_bar_time','已核對台積電主圖、鴻海日週線及一分鐘子棒的末棒時間與主圖歷史下標。盤中新增 K 棒待驗證'],
      ['bid','已核對台股九種時間週期歷史 K 棒的買價缺值。即時逐筆報價待驗證'],
      ['ask','已核對台股九種時間週期歷史 K 棒的賣價缺值。即時逐筆報價待驗證'],
      ['timeframe.isticks','台積電的日、週、月及六種分鐘圖表均已核對為 false'],
      ['request.security','已核對同商品同週期的 17 根共享歷史，以及鴻海日週 K 在限定視窗首棒的 gaps_on 輸出'],
      ['request.security_lower_tf','已核對 17 根一分鐘子棒的陣列、空陣列及與主圖共用的計算範圍'],
    ])
    const tickerOptionFile=new URL('pine-taiwan-equity-ticker-options.json',parityDirectory)
    const equityTickerOptions=existsSync(tickerOptionFile)&&taiwanEquityTickerOptionEvidence(JSON.parse(readFileSync(tickerOptionFile)),hash)
    const filedFile=new URL('pine-taiwan-filed-sources.json',parityDirectory)
    const filedReport=existsSync(filedFile)&&JSON.parse(readFileSync(filedFile))
    const filedSources=filedReport && sha256(JSON.stringify(filedReport))==='c8f87f5265d0d9f8fae579bf4d0988936a4381795c2bb17316af66142b8d81b4'
    const quarterlyFile=new URL('pine-taiwan-quarterly-sources.json',parityDirectory)
    const quarterlyReport=existsSync(quarterlyFile) && JSON.parse(readFileSync(quarterlyFile))
    const quarterlySources=quarterlyReport && sha256(JSON.stringify(quarterlyReport))==='5f8463188a0e99ca89bb3e7280de6cc7dbf06050675a4594aab84671e896af51' &&
      [quarterlyReport.native,quarterlyReport.site].every(ref=>verifiedTaiwanReplayInput(ref.file,ref.sha256))
    const precisionFiles=['pine-taiwan-quarterly-precision.json','pine-taiwan-quarterly-precision-workspace.json'].map(name=>new URL(name,parityDirectory))
    const quarterlyPrecision=precisionFiles.every(file=>existsSync(file)) &&
      taiwanQuarterlyPrecisionEvidence(...precisionFiles.map(file=>JSON.parse(readFileSync(file))))
    const functionFiles=['pine-taiwan-function-overloads.json','pine-taiwan-function-overloads-workspace.json'].map(name=>new URL(name,parityDirectory))
    const functionHistory=functionFiles.every(file=>existsSync(file)) &&
      taiwanFunctionOverloadEvidence(...functionFiles.map(file=>JSON.parse(readFileSync(file))))
    const methodFiles=['pine-taiwan-method-dispatch.json','pine-taiwan-method-dispatch-workspace.json'].map(name=>new URL(name,parityDirectory))
    const methodDispatch=methodFiles.every(file=>existsSync(file)) &&
      taiwanMethodDispatchEvidence(...methodFiles.map(file=>JSON.parse(readFileSync(file))))
    const loopFiles=['pine-taiwan-collection-loops.json','pine-taiwan-collection-loops-workspace.json'].map(name=>new URL(name,parityDirectory))
    const collectionLoops=loopFiles.every(file=>existsSync(file)) &&
      taiwanCollectionLoopEvidence(...loopFiles.map(file=>JSON.parse(readFileSync(file))))
    const weeklyFile=new URL('pine-taiwan-adjusted-weeks.json',parityDirectory)
    const adjustedWeeks=existsSync(weeklyFile)&&verifyAdjustedWeeks(JSON.parse(readFileSync(weeklyFile)),verifiedTaiwanReplayInput)
    const replayFile=new URL('pine-taiwan-week-replay.json',parityDirectory)
    const weeklyReplay=existsSync(replayFile)&&verifyWeekReplay(JSON.parse(readFileSync(replayFile)),verifiedTaiwanReplayInput)
    const closedFile=new URL('pine-taiwan-closed-windows.json',parityDirectory)
    const closed=existsSync(closedFile)&&verifyClosedWindows(JSON.parse(readFileSync(closedFile)),verifiedTaiwanReplayInput)
    const hourlyArrays=taiwanV6 && taiwanHourlyArrayEvidence(hash,rendererHash)
    const minutesFile=new URL('pine-taiwan-trade-minutes.json',parityDirectory)
    const minuteModel=new URL('../internal/realtime/model.go',parityDirectory)
    const traded=existsSync(minutesFile) && existsSync(minuteModel) &&
      sha256(readFileSync(minuteModel,'utf8').replaceAll('\r\n','\n'))==='7ee81c76bf752ccab84139e03c0d8f10a73815e0d2dae96a3d100c35c4c7b900' &&
      verifyTradeMinutes(JSON.parse(readFileSync(minutesFile)),verifiedTaiwanReplayInput)
    const drawingArraysFile=new URL('pine-taiwan-drawing-arrays.json',parityDirectory)
    const drawingArrays=taiwanDrawingArrayEvidence(existsSync(drawingArraysFile)?JSON.parse(readFileSync(drawingArraysFile)):undefined,hash)
    const accountFile=new URL('pine-taiwan-account-currency.json',parityDirectory)
    const accountScopes=taiwanAccountCurrencyEvidence(existsSync(accountFile)?JSON.parse(readFileSync(accountFile)):undefined,hash)
    const volumeFile=new URL('pine-taiwan-volume-indicators.json',parityDirectory)
    const volumeCounts=taiwanVolumeIndicatorEvidence(existsSync(volumeFile)?JSON.parse(readFileSync(volumeFile)):undefined,hash)
    const modeFile=new URL('pine-taiwan-calculation-modes.json',parityDirectory)
    const modes=taiwanCalculationModeEvidence(existsSync(modeFile)?JSON.parse(readFileSync(modeFile)):undefined,hash)
    const modeLibraryFile=new URL('pine-taiwan-mode-library.json',parityDirectory)
    const modeLibrary=taiwanModeLibraryEvidence(existsSync(modeLibraryFile)?JSON.parse(readFileSync(modeLibraryFile)):undefined,hash)
    for(const row of dataRows){
      const issuers=balances.get(row.name)
      if(!issuers || !financialKinds.has(row.kind))continue
      if(row.status!=='已通過官方對照')row.status+='。台積電 300 根日 K 的兩種 gaps 皆相符的請求商品為 '+
        issuers.map(s=>s.split(':')[1]).join('、')+'。此範圍以外仍待驗證'
      row.evidence=[row.evidence,'pine-taiwan-balance-sheets.json · v6'].filter(Boolean).join(' · ')
    }
    for(const row of dataRows){
      const sample=ratios.get(row.name)
      if(!sample || !financialKinds.has(row.kind))continue
      const details=[sample.values.length && sample.values.join('、')+' 財報讀值',sample.missing.length && sample.missing.join('、')+' 整段缺值'].filter(Boolean)
      row.status='台積電 300 根日 K 以兩種 gaps 核對'+details.join('及')+'。其餘範圍待驗證'
      row.evidence=[row.evidence,'pine-taiwan-balance-ratios.json · v6'].filter(Boolean).join(' · ')
    }
    if(precision){
      for(const row of dataRows){
        if(!financialKinds.has(row.kind))continue
        const ratiosFQ=['CURRENT_RATIO/FQ','QUICK_RATIO/FQ','EQUITY_TO_ASSET/FQ']
        if(ratiosFQ.includes(row.name))
          row.status+='。台積電、鴻海與環球晶各 13 根週 K 及月 K 已核對季報值與放大後的運算結果'
        else if(row.name==='TOTAL_INVENTORY/FQ' || row.name==='TOTAL_INVENTORY/FY')
          row.status+='。環球晶 2024 年結存貨已在台積電日 K 與月 K 核對'
        else continue
        row.evidence=[row.evidence,'pine-taiwan-financial-precision.json · v6'].filter(Boolean).join(' · ')
      }
    }
    if(halfYear)for(const row of dataRows){
      if(row.version!==6 || !financialKinds.has(row.kind) || !row.name.endsWith('/FH'))continue
      const counts=halfYear.byField.get(row.name.slice(0,-3))
      if(!counts)continue
      const scope=counts.map((c,i)=>(i?'環球晶':'鴻海')+' '+c.matched+'/'+c.compared+' 筆相符').join('，')
      row.status+='。九種週期中有 '+halfYear.independentBars+' 根本站已收棒 K 線與原生價量及索引相同。兩種 gaps 合計'+scope+'。長期歷史與未能重現的輸入待驗證'
      row.evidence=[row.evidence,'pine-taiwan-half-year-balances.json · v6'].filter(Boolean).join(' · ')
    }
    if(equityAccounts)for(const row of dataRows){
      if(row.version!==6 || !financialKinds.has(row.kind) || !row.name.endsWith('/FH'))continue
      const account=equityAccounts.accounts.get(row.name.slice(0,-3))
      if(!account)continue
      row.status+='。鴻海原生月線有 '+account.nativeValues+' 期半年報更新，本站回傳 '+account.siteValues+' 期資料。九種週期共 '+
        equityAccounts.bars+' 根相同已收棒 K 線，兩種 gaps 有 '+account.matched+'/'+account.compared+' 筆相符。用原生價量重播，六期更新的日、週、月落點均已核對。同期本站價量仍待驗證'
      row.evidence=[row.evidence,'pine-taiwan-honhai-equity-window.json · pine-taiwan-honhai-equity-workspace.json · v6'].filter(Boolean).join(' · ')
    }
    for(const row of dataRows){
      const sample=profitMargins.get(row.name)
      if(!sample || !financialKinds.has(row.kind))continue
      const coverage=[sample.values.length && sample.values.join('、')+' 有財報讀值',
        sample.missing.length && sample.missing.join('、')+' 整段缺值'].filter(Boolean).join('，')
      row.status='台積電 300 根日 K 的利潤率、分子、營收及兩種 gaps 已逐棒核對。'+coverage+'。其他範圍待驗證'
      row.evidence=[row.evidence,'pine-taiwan-profit-margins.json · v6'].filter(Boolean).join(' · ')
    }
    for(const row of dataRows){
      const sample=costs.get(row.name)
      if(!sample || !financialKinds.has(row.kind))continue
      const coverage=[sample.values.length && sample.values.join('、')+' 有財報讀值',
        sample.missing.length && sample.missing.join('、')+' 整段缺值'].filter(Boolean).join('，')
      row.status+='。台積電 300 根日 K 的成本（兩種 gaps）、營收及毛利已逐棒核對，'+coverage+'。其餘範圍待驗證'
      row.evidence=[row.evidence,'pine-taiwan-revenue-costs.json · v6'].filter(Boolean).join(' · ')
    }
    for (const row of dataRows) {
      if (!financialKinds.has(row.kind)) continue
      const sample = fiscalGrowth?.fields?.get(row.name)
      if (!sample) continue
      const details = [sample.values.length && sample.values.join('、')+' 有財報讀值',
        sample.missing.length && sample.missing.join('、')+' 整段缺值'].filter(Boolean)
      row.status = '台積電 300 根日 K 的年增率、原始欄位、兩種 gaps 及幣別已逐棒核對，'+details.join('，')+'。其餘範圍待驗證'
      row.evidence = [row.evidence,'pine-taiwan-fiscal-growth.json · v6'].filter(Boolean).join(' · ')
    }
    if(shares){
      const periods={
        FQ:'台積電、鴻海、環球晶的季報股數與 0050 缺值',
        FY:'台積電年報股數與缺值合併',
        FH:'台積電半年報缺值及嚴格請求',
      }
      for(const row of dataRows){
        const [field,period]=row.name.split('/')
        if(financialKinds.has(row.kind) && field==='TOTAL_SHARES_OUTSTANDING' && Object.hasOwn(periods,period)){
          row.status=periods[period]+'已逐棒核對 300 根日 K，其他股票與期間待驗證'
          row.evidence=[row.evidence,'pine-taiwan-common-shares.json · v6'].filter(Boolean).join(' · ')
        }
      }
    }
    if (bookValue) {
      const periods = {
        FQ: '台積電、鴻海、環球晶各 300 根日 K 的季報數值均相符。0050 有 299 根相同行情的原生缺值。其他股票及日期待驗證',
        FY: '在台積電日 K 跨股請求年報，台積電、鴻海各 300 根及環球晶 193 根的請求棒起訖、收盤價與財報讀值相符。其他股票及日期待驗證',
        FH: '台積電 300 根日 K 的半年報均為原生缺值。鴻海與環球晶的歷史半年報數值待驗證',
      }
      for (const row of dataRows) {
        const [field, period] = row.name.split('/')
        if (!financialKinds.has(row.kind) || !['BOOK_VALUE_PER_SHARE', 'COMMON_EQUITY_TOTAL'].includes(field) ||
            !Object.hasOwn(periods, period)) continue
        row.status += '。' + periods[period]
        row.evidence = [row.evidence, 'pine-taiwan-book-value.json · v6'].filter(Boolean).join(' · ')
      }
    }
    if(annualShares) for(const row of dataRows){
      if(row.name!=='TOTAL_SHARES_OUTSTANDING/FY' || !financialKinds.has(row.kind))continue
      const issuers=shares?'台積電、鴻海與環球晶':'鴻海與環球晶'
      row.status=issuers+'的年報股數及兩種 gaps 已在台積電 300 根日 K 逐棒相符，其他股票與期間待驗證'
      row.evidence=[row.evidence,'pine-taiwan-annual-shares.json · v6'].filter(Boolean).join(' · ')
    }
    const currencies=new Map()
    for(const name of ['pine-taiwan-currency-codes.json','pine-taiwan-currency-codes-20261203.json','pine-taiwan-currency-codes-oca-20261203.json']){
      const file=new URL(name,parityDirectory)
      if(!existsSync(file))continue
      for(const code of taiwanCurrencyCodeEvidence(JSON.parse(readFileSync(file)),hash)){
        const reports=currencies.get(code)??[]
        reports.push(name)
        currencies.set(code,reports)
      }
    }
    let colorChannels,colorStyles,channelsName,styleName
    for(const [channelReport,styleReport] of [
      ['pine-taiwan-color-channels-oca.json','pine-taiwan-named-palette-oca-20261203.json'],
      ['pine-taiwan-color-channels.json','pine-taiwan-named-palette-20261203.json'],
    ]){
      const file=new URL(channelReport,parityDirectory)
      if(!existsSync(file))continue
      colorChannels=verifiedColorChannels(JSON.parse(readFileSync(file)),verifiedTaiwanReplayInput,hash,rendererHash)
      if(colorChannels){
        channelsName=channelReport
        styleName=styleReport
        colorStyles=taiwanNamedPaletteEvidence(colorChannels.runtime_sha256,styleReport)
        break
      }
    }
    const groupedFile=new URL('pine-taiwan-oca-fills.json',parityDirectory)
    const grouped=existsSync(groupedFile)&&verifiedOcaFills(JSON.parse(readFileSync(groupedFile)),verifiedTaiwanReplayInput,hash,rendererHash)
    const currentConstants=taiwanFieldSelectorEvidence(hash,'strategy-constants',undefined,'pine-taiwan-strategy-constants-20261203.json')
    const selectorReport='pine-taiwan-field-selectors-v6-20261203.json'
    const currentSelectors=taiwanFieldSelectorEvidence(hash,'field-selectors',rendererHash,selectorReport,6)
    const mixedGroups=taiwanFieldSelectorEvidence(hash,'mixed-oca',undefined,'pine-taiwan-mixed-oca-20261203.json')
    const groupedFields=new Set(['strategy.order','strategy.cancel','strategy.cancel_all','strategy.close_all','strategy.openprofit','strategy.netprofit',
      'strategy.position_size','strategy.position_avg_price','strategy.opentrades','strategy.closedtrades',
      ...['opentrades','closedtrades'].flatMap(book=>['entry_id','entry_time','entry_price','size'].map(field=>'strategy.'+book+'.'+field)),
      ...['exit_id','exit_time','exit_price','profit'].map(field=>'strategy.closedtrades.'+field)])
    const excursionColumns={
      'strategy.max_drawdown':'Max drawdown','strategy.max_drawdown_percent':'Max drawdown percent',
      'strategy.max_runup':'Max runup','strategy.max_runup_percent':'Max runup percent',
    }
    const arithmeticNames=new Set(['+=','strategy.grossprofit','strategy.grossloss','strategy.netprofit','strategy.openprofit',
      'strategy.position_avg_price','strategy.closedtrades.profit','strategy.opentrades.commission',...Object.keys(excursionColumns)])
    const marginNames=new Set(['strategy.margin_liquidation_price','strategy.commission.percent','strategy.equity','strategy.netprofit',
      'strategy.grossprofit','strategy.grossloss','strategy.openprofit','strategy.position_size','strategy.position_avg_price',
      'strategy.opentrades','strategy.closedtrades','strategy.closedtrades.profit','strategy.closedtrades.commission','strategy.opentrades.profit',
      'strategy.opentrades.commission','strategy.opentrades.max_drawdown','strategy.opentrades.max_runup',
      'strategy.closedtrades.max_drawdown','strategy.closedtrades.max_runup',...Object.keys(excursionColumns)])
    for(const row of rows){
      const drawingScope=drawingArrays?.get(row.name)
      if(quoteTables && row.version===6 && quoteTableFunctions.has(row.name)){
        const scope='三檔台股九種週期報價表有 '+quoteTables.site+' 筆同輸入讀值相符。已比對指定寬高、內框、外框、價格提示與文字裁切。盤中更新待驗證'
        if(row.status!=='已通過官方對照')row.status=[row.status==='待逐項對照'?'':row.status,scope].filter(Boolean).join('。')
        row.evidence=[row.evidence,'pine-taiwan-table-cells.json · pine-taiwan-table-cells-legend.json · v6'].filter(Boolean).join(' · ')
      }
      if(tableRows && row.version===6 && (row.name==='table.cell'||row.name==='table.new')){
        if(row.status!=='已通過官方對照')row.status+='。環球晶一分 K 已核對 12 種字級、含空行的多行文字及九組表格設定的自動列高'
        row.evidence=[row.evidence,'pine-taiwan-table-rows.json · pine-taiwan-table-rows-legend.json · v6 逐棒與自動列高'].filter(Boolean).join(' · ')
      }
      if(row.version===6 && tableIndices?.names?.has(row.name)){
        if(row.status!=='已通過官方對照')row.status+='。環球晶一分 K 已核對越界的錯誤代碼、棒序與原稿行號，以及缺值索引執行結果'
        row.evidence=[row.evidence,'pine-taiwan-table-indices.json · pine-taiwan-table-indices-legend.json · v6 表格索引'].filter(Boolean).join(' · ')
      }
      if(row.version===6 && row.name==='table.cell_set_text' && namedTable){
        if(row.status!=='已通過官方對照')row.status+='。台積電日 K 已核對具名引數重新排序後的報價文字'
        row.evidence=[row.evidence,'pine-taiwan-tables.json · v6 具名引數'].filter(Boolean).join(' · ')
      }
      if (row.kind==='內建' && row.source==='執行器索引' && scriptNames?.names.has(row.name)) {
        row.kind = row.name==='$pick' ? '不合法識別字' : '此版本未宣告'
        row.source = 'TradingView Pine Editor'
        row.status = scriptNameReplay?.names?.has(row.name) ? '已通過官方對照' : '已取得原生診斷，待本版引擎核對'
        row.evidence = (scriptNameReplay ? 'pine-taiwan-script-names.json' : 'pine-tv-taiwan-script-names-20261202-diagnostics.json')+
          ' · '+scriptNames.names.get(row.name)+(row.name==='$pick' ? ' · 函式呼叫的引數位置' : '')
        continue
      }
      if (regularMinutes && row.version === 6 && ['request.security_lower_tf','ta.change','ta.mom','ta.roc','ta.sma'].includes(row.name)) {
        if (row.status !== '已通過官方對照') row.status += '。三張台股日線動態請求環球晶與 0050 的六種分鐘 K，'+
          regularMinutes.intrabars+' 筆同輸入子棒的位置、價量與動能讀值相符。0050 的 30、60 分 K 回看仍待核對'
        row.evidence = [row.evidence,'pine-taiwan-regular-minutes.json · v6'].filter(Boolean).join(' · ')
      }
      if (minuteVolume && row.version===6 && ['request.security_lower_tf','ta.change','ta.mom','ta.roc','ta.sma'].includes(row.name)) {
        if (row.status!=='已通過官方對照') row.status += '。11 月 17 日至 12 月 2 日三張台股日線的六種分鐘請求有 '+
          minuteVolume.site+' 筆同輸入結果相符。0050 的部分分鐘價量與即時重算仍待核對'
        row.evidence = [row.evidence,'pine-taiwan-minute-evidence.json · v6'].filter(Boolean).join(' · ')
      }
      if(momentum&&row.version===6&&['ta.mom','ta.roc','ta.change'].includes(row.name)){
        const scope='台股動能測例中，原生行情重播 '+momentum.nativeRows+' 筆日誌相符。本站行情有 '+momentum.aligned+
          ' 個同輸入讀值，差異 '+momentum.siteDifferences+' 個。'+momentum.diagnostics+
          ' 個診斷相符。盤中與收棒重載待驗證'
        row.status=[row.status==='已通過官方對照'?'':row.status,scope].filter(Boolean).join('。')
        row.evidence=[row.evidence,'pine-taiwan-momentum.json · v6'].filter(Boolean).join(' · ')
      }
      if(historyBuffers&&row.version===6&&['max_bars_back','[]'].includes(row.name)){
        const prior=row.name==='[]'&&row.status!=='已通過官方對照'?row.status+'。':''
        row.status=prior+'已逐棒核對台股歷史回看與回看上限，'+historyBuffers.matchedDiagnostics+'/'+historyBuffers.diagnostics+' 個診斷相符。盤中緩衝區、其餘同資料輸入及未宣告變數診斷待驗證'
        row.evidence=[row.evidence,'pine-taiwan-history-buffers.json · v6'].filter(Boolean).join(' · ')
      }
      if(resolutionUnits&&/^(?:timeframe\.(?:isdaily|isweekly|ismonthly|isdwm|isintraday|isminutes|isseconds|isticks|main_period|period|multiplier)|request\.security(?:_lower_tf)?)$/.test(row.name)){
        const scope=row.name==='timeframe.isticks'?'逐筆請求的原生方案診斷 RE10065 已留存，true 分支待驗證':
          row.name==='timeframe.isseconds'?'六種秒 K 的原生讀值已重播，本站秒 K 同行情待驗證':
          row.name==='request.security_lower_tf'?'九種主圖的跨股子棒順序、長度與原生 na 陣列已重播，相同子棒輸入已逐棒核對':
          '九種台股主圖、1,875 種非逐筆請求的原生輸出已重播，其中 1,745 種有本站相同行情'
        if(row.status!=='已通過官方對照')row.status+='。'+scope
        row.evidence=[row.evidence,'pine-taiwan-resolution-units.json · v6'].filter(Boolean).join(' · ')
      }
      if(enumInputs&&(row.kind==='Keywords'&&row.name==='enum'||row.kind==='Functions'&&row.name==='input.enum')){
        if(row.status!=='已通過官方對照')row.status=row.name==='enum'?
          '自訂成員、顯示名稱、型別比較及 switch 分支已核對，函式庫匯出的列舉待驗證':
          activeInputs?'選單順序、預設值、十六組參數及跨股週線重算已核對，display 參數待驗證':
          '選單順序、預設值、十六組參數及跨股週線重算已核對，共用顯示與啟用參數待驗證'
        row.evidence=[row.evidence,'pine-taiwan-enum-inputs.json · pine-taiwan-enum-inputs-legend.json · v6'].filter(Boolean).join(' · ')
      }
      if(activeInputs&&row.kind==='Functions'&&['input.bool','input.enum','input.int','input.float'].includes(row.name)){
        if(row.status!=='已通過官方對照')row.status+='。台積電九種週期與個股設定視窗已核對 active 啟停、保留值、取消與重設'
        row.evidence=[row.evidence,'pine-taiwan-active-inputs.json · pine-taiwan-active-inputs-legend.json · v6'].filter(Boolean).join(' · ')
      }
      if(footprintRows&&(row.name==='request.footprint'||/^(?:footprint|volume_row)(?:\.|$)/.test(row.name))){
        if(row.status!=='已通過官方對照')row.status='已逐棒核對台股原生分價列、價格邊界與跨股日線。本站分鐘成交、即時更新及其他參數仍待同資料核對'
        row.evidence=[row.evidence,'pine-taiwan-footprint-rows.json · pine-taiwan-footprint-rows-legend.json · v6'].filter(Boolean).join(' · ')
      }
      if(strokes&&row.kind==='Constants'&&/^(?:plot\.linestyle_|hline\.style_)(?:solid|dashed|dotted)$/.test(row.name)){
        row.status='已通過官方對照'
        row.evidence='pine-taiwan-strokes.json · pine-taiwan-strokes-legend.json · v6'
      }
      if(historyReceipts.length&&['request.security','request.security_lower_tf','import'].includes(row.name)){
        const relevant=historyReceipts.filter(r=>r.name!=='pine-taiwan-tuple-controls.json'||row.name==='request.security')
        row.evidence=[row.evidence,...relevant.map(r=>r.name)].filter(Boolean).join(' · ')
        if(row.status!=='已通過官方對照')row.status+=relevant.length&&relevant.every(r=>r.matched)?
          '。已逐棒核對台股跨股歷史索引與成交量匯出所涵蓋的輸入':
          '。台股跨股歷史索引與成交量原生匯出已留存，完整重播待核對'
      }
      if(minuteVerified&&['input.symbol','request.security_lower_tf','hl2','hlc3','ohlc4','hlcc4'].includes(row.name)){
        const scope=row.name==='input.symbol'?'台積電與鴻海延遲行情的商品選擇器、空字串及明示交易所已逐棒核對':
          row.name==='request.security_lower_tf'?'同股與跨股一分 K 的子棒順序、5 與 37 根歷史、兩種呼叫順序及四個原生診斷已核對':
          '已逐棒核對四種當棒均價，包含小數行情的末位精度'
        if(row.status!=='已通過官方對照')row.status+='。'+scope
        row.evidence=[row.evidence,'pine-taiwan-minute-constituents.json · v6'].filter(Boolean).join(' · ')
      }
      if(displayVerified&&row.kind==='Constants'&&verifiedDisplayNames.has(row.name)){
        row.status=displayRendered?(pendingDisplay[row.name]??'已通過官方對照'):'已核對台股 v6 原生顯示位置運算，個股頁畫面待核對'
        row.evidence=[row.evidence,'pine-taiwan-display.json · v6',displayRendered&&'pine-taiwan-display-legend.json'].filter(Boolean).join(' · ')
      }
      const polylineScope=polylines&&polylineScopes.get(row.name)
      if(polylineScope){
        if(row.status!=='已通過官方對照')row.status=row.status==='待逐項對照'?polylineScope:row.status+'。'+polylineScope
        row.evidence=[row.evidence,'pine-taiwan-polylines.json · v6'].filter(Boolean).join(' · ')
        if(collection){
          row.evidence+=' · pine-taiwan-polyline-collection.json'
          if(row.name!=='polyline')row.status+='。台積電日 K 的多個持久識別值、同棒新增及手動刪除已逐棒核對'
        }
        if(allocation)row.evidence+=' · pine-taiwan-polyline-allocation.json'
      }
      if(drawingScope){
        if(row.status!=='已通過官方對照')row.status+='。'+drawingScope
        row.evidence=[row.evidence,'pine-taiwan-drawing-arrays.json · v6'].filter(Boolean).join(' · ')
      }
      if(row.kind==='Constants' && extremes && extremesReport.complete && ['true','false'].includes(row.name) &&
        booleanEvidence(logs,6,row.kind,row.name,extremesReport.runtime_sha256)){
        // The same signal fired on Sep 4. The two raw strategy declarations
        // select a Sep 4 close fill or a Sep 5 open fill, respectively.
        const onClose=row.name==='true'
        const fill=extremesReport.cases.find(c=>c.kind===(onClose?'fees':'market')).fills[0].entry
        const session=Date.parse((onClose?'2025-09-04':'2025-09-05')+'T09:00:00+08:00')
        if(fill.time===session && fill.price===(onClose?1160:1175)){
          row.status='已通過官方對照'
          row.evidence='pine-taiwan-equity-extremes.json · pine-language-parity.json · v6 · process_orders_on_close='+row.name
        }
      }
      if(sorted && sortOrderEvidence(logs,6,row.kind,row.name,arrays.runtime_sha256)){
        row.status='已通過官方對照'
        row.evidence='pine-taiwan-arrays.json · mutation-v6 · text_ord · pine-language-parity.json · '+row.name
      }
      if(extremes && Object.hasOwn(excursionColumns,row.name)){
        const column=excursionColumns[row.name]
        const count=extremesReport.cases.reduce((n,c)=>n+c.outputs[column].exactDifferences,0)
        row.status='台積電 300 根日 K 的三份策略共 900 筆，'+(count?count+' 筆有末位數值差異':'全數完全相等')+(margin?'。盤中即時重算待驗證':'。即時重算與強制平倉待驗證')
        row.evidence='pine-taiwan-equity-extremes.json · v6'
      }
      if(extremes && ['strategy.long','strategy.short'].includes(row.name) &&
        extremesReport.cases.every(c=>c.outputs.Position.exactDifferences===0) &&
        orderConstantEvidence(strategyMatched,6,row.kind,row.name,extremesReport.runtime_sha256)){
        row.status='已通過官方對照'
        row.evidence='pine-taiwan-equity-extremes.json · pine-strategy-parity.json · v6 · '+row.name
      }
      if(arithmetic && arithmeticNames.has(row.name)){
        if(row.status!=='已通過官方對照')row.status+='。三份台積電日 K 策略的損益、費用與迴圈加總已逐棒精確核對'
        row.evidence=[row.evidence,'pine-taiwan-equity-arithmetic.json · v6'].filter(Boolean).join(' · ')
      }
      if(margin && marginNames.has(row.name)){
        if(row.status!=='已通過官方對照')row.status+='。已逐棒核對台積電三種策略設定，含 109 次模擬強制平倉'
        row.evidence=[row.evidence,'pine-taiwan-margin-calls.json · v6'].filter(Boolean).join(' · ')
      }
      if(row.kind==='Constants' && currencies.has(row.name)){
        row.status='已通過官方對照'
        row.evidence=currencies.get(row.name).join(' · ')+' · v6 · TWSE_DLY:2330 · 1D'
      }
      if(colorChannels && row.name.startsWith('color.')){
        const field=row.name.slice(6)
        const constant=row.kind==='Constants' && Object.hasOwn(colorChannels.named,field) && colorStyles?.has(field)
        const operation=row.kind==='Functions' && ['r','g','b','t','rgb','new','from_gradient'].includes(field)
        if(constant)row.status='已通過官方對照'
        if(operation && row.status!=='已通過官方對照'){
          const scope='台積電與同泰九種週期已逐棒核對顏色分量，另核對小數、缺值及漸層邊界。其他參數組合與即時重算待驗證'
          row.status=row.status==='待逐項對照'?scope:row.status+'。'+scope
        }
        if(constant||operation)row.evidence=[row.evidence,channelsName+' · v6',constant&&styleName].filter(Boolean).join(' · ')
      }
      if(row.version===6){
        if(row.kind==='Constants' && currentSelectors?.has('6/'+row.name)){
          row.status='已通過官方對照'
          row.evidence=[row.evidence,selectorReport+' · v6 · 常數字串值'].filter(Boolean).join(' · ')
        }
        if(['Constants','內建'].includes(row.kind)&&currentConstants?.has('6/'+row.name)){
          row.status='已通過官方對照'
          row.evidence=[row.evidence,'pine-taiwan-strategy-constants-20261203.json · v6'].filter(Boolean).join(' · ')
        }
        if(mixedGroups?.has('6/'+row.name))row.evidence=[row.evidence,'pine-taiwan-mixed-oca-20261203.json · v6'].filter(Boolean).join(' · ')
        if(grouped&&(groupedFields.has(row.name)||row.name.startsWith('strategy.oca.'))){
          if(row.status!=='已通過官方對照'){
            const scope='台積電與同泰在 '+grouped.totals.comparable+' 根相同輸入的 K 棒核對群組委託與部位，'+grouped.totals.trades+' 筆平倉明細相符。其他委託組合與盤中行為待驗證'
            row.status=row.status==='待逐項對照'?scope:row.status+'。'+scope
          }
          row.evidence=[row.evidence,'pine-taiwan-oca-fills.json · v6'].filter(Boolean).join(' · ')
        }
      }
      if(equityTickerOptions && row.kind==='Constants' && /^(backadjustment|settlement_as_close)\.(inherit|on|off)$/.test(row.name)){
        row.status='已通過官方對照'
        row.evidence='pine-taiwan-equity-ticker-options.json · v6 · 台股商品代號、九種週期逐棒比較及編譯診斷'
      }
      if(equityTickerOptions && ['ticker.new','ticker.modify','request.security','syminfo.tickerid','syminfo.expiration_date','syminfo.current_contract'].includes(row.name)){
        if(row.status!=='已通過官方對照')row.status+='。已核對台股商品選項、請求代號與合約欄位缺值'
        row.evidence=[row.evidence,'pine-taiwan-equity-ticker-options.json · v6'].filter(Boolean).join(' · ')
      }
      if(row.name==='request.economic'){
        row.status='待核對本站未收錄數列的 v6 缺值及錯誤處理'
        row.evidence=''
      }
      const check=equity?.fields.get(row.name)
      if(check){
        row.status=check.differences?'相同行情的 '+check.compared+' 筆有 '+check.differences+' 筆差異':
          check.missing===check.compared?'相同行情的 '+check.compared+' 筆均為原生缺值，有效數值待核對':
          '已核對相同行情的 '+check.compared+' 筆，其他股票與資料日期待驗證'
        row.evidence='pine-taiwan-issuer-equity.json · v6'
      }
      if(row.name==='syminfo.shareholders' && holders){
        row.status='鴻海、環球晶及台半的年報股東人數已逐棒核對。原跨股案例的 '+holders.compared+' 筆中仍有 '+holders.differences+' 筆差異'
        row.evidence='pine-taiwan-holder-profiles.json · pine-taiwan-holder-profiles-legend.json · v6'
      }
      if(row.name==='syminfo.shares_outstanding_total' && profileCapital){
        row.status='台積電、鴻海、環球晶、中華電各 300 根日 K 的流通股數、市值與周轉率逐棒相符。台半與富邦金的股數，以及其他股票與日期待驗證'
        row.evidence=[row.evidence,'pine-taiwan-profile-capital.json · pine-taiwan-profile-capital-legend.json · v6'].filter(Boolean).join(' · ')
      }
      const accountScope=accountScopes?.get(row.name)
      if(accountScope){
        if(row.status!=='已通過官方對照')row.status+='。'+accountScope
        row.evidence=[row.evidence,'pine-taiwan-account-currency.json · v6'].filter(Boolean).join(' · ')
      }
      const volumeCount=volumeCounts?.get(row.kind+'/'+row.name)
      if(volumeCount){
        if(row.status!=='已通過官方對照')row.status+='。九種週期以台積電實測兩組參數，本站輸入相符的 '+volumeCount+' 個讀值與原生輸出相同'
        row.evidence=[row.evidence,'pine-taiwan-volume-indicators.json · v6'].filter(Boolean).join(' · ')
      }
      if(modes){
        const modeConstant=row.kind==='Constants'&&['runtime.calculation.mode.chart','runtime.calculation.mode.alert'].includes(row.name)
        const frequency=row.kind==='Constants'&&['alert.freq_all','alert.freq_once_per_bar','alert.freq_once_per_bar_close'].includes(row.name)
        const mode=row.kind==='Variables'&&row.name==='runtime.calculation.mode'
        if(modeConstant)row.status='已通過官方對照'
        if(frequency)row.status='已核對三個警報頻率常數的原生字串與固定繪圖標題，警報觸發頻率待驗證'
        if(mode)row.status='已核對圖表指標、跨股週線、策略及 simple string 型別診斷，警報執行環境待驗證'
        if(modeConstant||frequency||mode)row.evidence='pine-taiwan-calculation-modes.json · v6 · '+row.name
      }
      if(modeLibrary && (row.kind==='Functions' && row.name==='library' || row.kind==='Keywords' && row.name==='export' ||
        row.kind==='Variables' && row.name==='runtime.calculation.mode')){
        if(row.status!=='已通過官方對照')row.status+='。函式庫中兩個匯出函式的圖表模式讀值已用台積電、鴻海各 300 根日 K 核對'
        row.evidence=[row.evidence,'pine-taiwan-mode-library.json · v6'].filter(Boolean).join(' · ')
      }
      const endpointScope=endpoints&&endpointScopes.get(row.name)
      if(timestamps&&row.kind==='Functions'&&row.name==='timestamp'){
        const scope='已核對日期字串、交易所時區、夏令時間、缺值日期欄位、鴻海週 K 與回測起訖。部分分鐘行情及其他日期字串格式待驗證'
        if(row.status!=='已通過官方對照')row.status=row.status==='待逐項對照'?scope:row.status+'。'+scope
        row.evidence=[row.evidence,'pine-taiwan-timestamps.json · v6'].filter(Boolean).join(' · ')
      }
      if(endpointScope){
        if(row.status!=='已通過官方對照')row.status=row.status==='待逐項對照'?endpointScope:row.status+'。'+endpointScope
        row.evidence=[row.evidence,'pine-taiwan-chart-endpoints.json · v6'].filter(Boolean).join(' · ')
      }
      if (rangeBoxes && (boxCoordinates.has(row.name) || ['chart.point.new', 'request.security', 'ta.change'].includes(row.name))) {
        let scope = boxCoordinates.has(row.name)
          ? '台股四棒區間方框在 376 根相同行情的 4,888 個座標及物件讀值均相符'
          : '在台積電圖上以鴻海前一週資料繪製方框，114 根同輸入主圖棒的四個座標均相符'
        if (row.name === 'ta.change')
          scope = '台積電日、週與十分 K 的 139 根相同行情，條件分支、短路運算與全域呼叫共 973 個歷史差分及條件讀值相符。其他來源型別與即時重算待核對'
        if (boxBounds.has(row.name)) scope += '。已核對棒索引合法邊界與越界錯誤的棒序、行號'
        if (['box.copy', 'ta.change', 'request.security'].includes(row.name))
          scope += '。台積電週 K 的 48 根、17 欄全部相符，包含複本座標及更新次數'
        if (row.status !== '已通過官方對照') row.status = row.status === '待逐項對照' ? scope : row.status + '。' + scope
        row.evidence = [row.evidence, 'pine-taiwan-range-boxes.json · pine-taiwan-range-boxes-legend.json · v6'].filter(Boolean).join(' · ')
      }
      if (weeklyInputs && ['request.security','request.security_lower_tf','box.copy'].includes(row.name)) {
        const scope = row.name==='request.security_lower_tf'
          ? '五檔台股各自的週線請求成分日 K，共 868 根週 K 具備相同的主圖及成分行情，53,816 個當期讀值逐棒相符'
          : '台積電月 K 引用鴻海前一週，本站行情有 13 個價格及方框讀值差異。單獨換入獨立匯出的鴻海週 K 後，48 根共 816 個讀值逐棒相符'
        if (row.status !== '已通過官方對照') row.status = row.status === '待逐項對照' ? scope : row.status + '。' + scope
        row.evidence = [row.evidence, 'pine-taiwan-weekly-inputs.json · v6'].filter(Boolean).join(' · ')
      }
      if(filedSources && row.version===6 && row.name==='request.security'){
        row.evidence=[row.evidence,'pine-taiwan-filed-sources.json（台股 v6 開發版）'].filter(Boolean).join(' · ')
        if((!hash || hash===filedReport.runtime_sha256) && row.status!=='已通過官方對照')
          row.status+='。兩個半年報來源在 189 根可比 K 棒的 4,914 個輸出相符。首次季報原稿另有 6 個來源棒序號因歷史長度不同待驗證'
      }
      if(quarterlySources && row.version===6 && row.name==='request.security'){
        row.evidence=[row.evidence,'pine-taiwan-quarterly-sources.json（台股 v6 開發版）'].filter(Boolean).join(' · ')
        if((!hash || hash===quarterlyReport.runtime_sha256) && row.status!=='已通過官方對照')
          row.status+='。鴻海及環球晶季報限定 19 期時九個週期共有 5,481 個讀值相符，取 21 期時日 K 的 696 個讀值相符。取 24 期時缺少相同的起始資料'
      }
      if(quarterlyPrecision && row.version===6 && ['request.security','request.financial'].includes(row.name)){
        row.evidence=[row.evidence,'pine-taiwan-quarterly-precision.json（台股 v6 開發版）'].filter(Boolean).join(' · ')
        if((!hash || hash===quarterlyPrecision.runtime) && (!rendererHash || rendererHash===quarterlyPrecision.renderer) && row.status!=='已通過官方對照'){
          const frames=row.name==='request.security'?'日、週、月及六種分鐘 K':'日、週、月 K'
          row.status+='。鴻海與環球晶九筆第四季加權平均股數及其小數殘值在'+frames+' 相符。兩家公司季報來源另有 '+quarterlyPrecision.remainingCloses+' 筆同日收盤值待核對'
        }
      }
      if(functionHistory && row.version===6 && ['=>','=','[]','var'].includes(row.name)){
        row.evidence=[row.evidence,'pine-taiwan-function-overloads.json（台股 v6 開發版）'].filter(Boolean).join(' · ')
        if((!hash || hash===functionHistory.runtime) && (!rendererHash || rendererHash===functionHistory.renderer) && row.status!=='已通過官方對照'){
          const scope=['=>','='].includes(row.name)
            ? '已核對函式回傳值、元組解構及泛型包裝函式的多載選擇，三份原稿各在九個週期的 188 根相同量價 K 棒逐棒相符'
            : '已核對各呼叫位置的獨立計數、間歇呼叫與同棒多次呼叫的歷史值，兩份原稿各有 107 根從首棒起量價相同的 K 棒'
          row.status=row.status==='待逐項對照'?scope:row.status+'。'+scope
        }
      }
      if(methodDispatch && row.version===6 && ['method','array.get','array.from'].includes(row.name)){
        row.evidence=[row.evidence,'pine-taiwan-method-dispatch.json（台股 v6 開發版）'].filter(Boolean).join(' · ')
        if((!hash || hash===methodDispatch.runtime) && (!rendererHash || rendererHash===methodDispatch.renderer) && row.status!=='已通過官方對照')
          row.status+='。已核對同名方法的物件及引數型別、具名與省略引數、陣列內建方法及泛型呼叫，九種週期共有 '+methodDispatch.siteRows+' 根腳本 K 棒的輸入與原生相同'
      }
      if(adjustedWeeks&&row.version===6&&['request.security','ta.sma','barmerge.gaps_on'].includes(row.name)){
        row.evidence=[row.evidence,'pine-taiwan-adjusted-weeks.json（台股 v6 開發版）'].filter(Boolean).join(' · ')
        if((!hash||hash===adjustedWeeks.runtime)&&(!rendererHash||rendererHash===adjustedWeeks.renderer)&&row.status!=='已通過官方對照')
          row.status+='。台積電 20 週均線已核對 '+adjustedWeeks.totals.sameTSMCWindows+' 根同輸入主圖 K 棒，另核對同泰復牌後收到的上週收棒值。分鐘圖計算起點與部分還原行情仍待核對'
      }
      if(weeklyReplay && row.version===6 && ['request.security','ta.sma'].includes(row.name)){
        row.evidence=[row.evidence,'pine-taiwan-week-replay.json（台股 v6 回放）'].filter(Boolean).join(' · ')
        if((!hash||hash===weeklyReplay.runtime) && (!rendererHash||rendererHash===weeklyReplay.renderer) && row.status!=='已通過官方對照')
          row.status+='。回放至相同分析日後，兩檔股票 60 分 K 的三組 20 週均線各有 '+weeklyReplay.totals.minuteMeans.tsmc+' 筆同輸入數值相符。不同來源起點的暖機數值待驗證'
      }
      if(closed && row.version===6 && ['request.security','ta.sma','barmerge.gaps_on'].includes(row.name)){
        row.evidence=[row.evidence,'pine-taiwan-closed-windows.json（台股 v6 收盤後跨週期請求）'].filter(Boolean).join(' · ')
        if((!hash||hash===closed.runtime_sha256) && (!rendererHash||rendererHash===closed.renderer_sha256) && row.status!=='已通過官方對照')
          row.status+='。台積電與同泰分鐘圖有 '+closed.totals.minuteTuples+' 筆同輸入的請求結果吻合，含函式元組的字串缺值。初版採樣在同泰 1、5、10 分 K 的末棒時間有差異'
      }
      if(traded && row.version===6 && ['request.security_lower_tf','request.security','syminfo.tickerid','last_bar_time'].includes(row.name)){
        row.evidence=[row.evidence,'pine-taiwan-trade-minutes.json（台股成交分鐘與主圖代號）'].filter(Boolean).join(' · ')
        if((!hash||hash===traded.runtime_sha256) && (!rendererHash||rendererHash===traded.renderer_sha256) && row.status!=='已通過官方對照')
          row.status+='。2026-12-02 同泰三個分鐘週期的計算終點已對齊。兩檔股票有 '+traded.totals.compared+' 個同輸入的一分鐘陣列相符，含 '+traded.totals.empty+' 個空陣列。缺少相同成交來源的時段待核對'
      }
      if(hourlyArrays && row.version===6 && row.name==='request.security_lower_tf'){
        row.evidence=[row.evidence,'pine-taiwan-hourly-arrays.json'].filter(Boolean).join(' · ')
        if(row.status!=='已通過官方對照')
          row.status+='。跨股 60 分 K 已逐欄核對 '+hourlyArrays.matchedNonempty+' 組非空陣列及 '+hourlyArrays.matchedEmpty+' 組空陣列。週、月圖的完整陣列仍待取得相同來源輸入'
      }
      if(collectionLoops&&row.version===6&&['for...in','array.push','array.pop','array.set'].includes(row.name)){
        row.evidence=[row.evidence,'pine-taiwan-collection-loops.json（台股 v6 開發版）'].filter(Boolean).join(' · ')
        if((!hash||hash===collectionLoops.runtime)&&(!rendererHash||rendererHash===collectionLoops.renderer)&&row.status!=='已通過官方對照'){
          const detail='台積電九種週期的迴圈寫入與讀回已核對 '+collectionLoops.siteRows+' 根同輸入腳本 K 棒，越界錯誤的棒次與原始碼行數也相符'
          row.status=row.status==='待逐項對照'?detail:row.status+'。'+detail
        }
      }
    }
    const glyphsMatch=result=>result?.samples>0 && result.matched===result.samples && !result.pixelDifferences
    for(const [name,report,matched] of [
      ['九種圖表週期的當棒及前棒價格','pine-taiwan-price-sources.json',priceSourcesCompared],
      ['上市、上櫃成交量與除權日的跨股日 K','pine-taiwan-exchange-volume.json',exchangeVolumeCompared],
      ['逐筆交易金額、手續費及最大有利與不利變動','pine-taiwan-trade-values.json',tradeValues],
      ['台積電日 K 多空強制平倉、百分比費用及逐筆損益','pine-taiwan-margin-calls.json',margin],
      ['64 個繪圖輸出的計數與超額診斷','pine-taiwan-plot-budget.json',plotBudgetCompared],
      ['折線、階梯與菱形的座標及不透明度','pine-taiwan-candle-paths-v6.json',candlePaths],
      ['箭頭輪廓與縮放','pine-taiwan-marker-glyphs.json',glyphsMatch(markerGlyphs)],
      ['箭頭尺寸與邊緣像素','pine-taiwan-stock-sizes.json',glyphsMatch(stockSizes)],
      ['跨股及週線的公司股數、股東數與市值','pine-taiwan-issuer-equity.json',equity?.complete],
      ['台積電季報與年報普通股、半年報缺值及跨股股數精度','pine-taiwan-common-shares.json',shares],
    ]){
      allRows.push({version:6,kind:'台股逐棒案例',name,source:'TradingView Pine Editor',
        status:matched?'已通過官方對照':'待相同輸入及 v6 原生輸出全數相符',evidence:report+' · v6'})
    }
  }
  // Rows exercised by the native v6 probes (pine-probe-certificates.mjs).
  if(taiwanV6)applyProbeCertificates(allRows,logCertificates(parityDirectory,hash,probeCertificates(parityDirectory,hash)))
  const economicKinds=new Set(['經濟欄位','經濟地區','已登錄經濟來源'])
  const financialSources=taiwanFinancialSources(registered,taiwanV6)
  return allRows.filter(row=>{
    if(row.name==='request.economic')return taiwanV6
    if(economicKinds.has(row.kind))return false
    if(row.kind==='已登錄財報來源')return taiwanTicker(row.name)
    return !financialKinds.has(row.kind)||financialSources.has(row.name)
  })
}

export function coverageCSV(hash,options) {
  const fields = ['version', 'kind', 'name', 'source', 'status', 'evidence']
  const quote = value => '"' + String(value ?? '').replaceAll('"', '""') + '"'
  return '\uFEFF' + [fields.join(','), ...coverageRows(hash,options).map(row => fields.map(key => quote(row[key])).join(','))].join('\r\n') + '\r\n'
}

export function assertTaiwanSyntheticResults(grids,version) {
  const stockCaptures=(captures=[])=>captures.filter(c=>taiwanTicker(c.symbol)&&(!version||c.version===version))
  const charts=stockCaptures(grids?.captures)
  if(!charts.length||charts.some(c=>c.status!=='model'||c.differences!==0) ||
     (version===6?!['taiwan-open','taiwan-hour'].every(id=>charts.some(c=>c.id===id&&c.comparisons>0)):
       !grids.diagnostics?.length||grids.diagnostics.some(c=>c.status!=='diagnostic')))
    throw Error('完整 Pine 相容驗收未完成，台股合成行情及編譯診斷仍待通過。')
  const renko=stockCaptures(grids.renkoModes?.captures)
  if(!renko.length||renko.some(c=>c.absentBrickIndices.length||
     ['closedBricks','openBricks','closedMerge','openMerge'].some(key=>c[key].differences!==0)||
     c.widths.confirmedATR.some(row=>!row.boxMatched)))
    throw Error('完整 Pine 相容驗收未完成，台股 Renko 格距、歷史序列與即時資料仍待通過。')
  const widths=stockCaptures(grids.priceSizes?.widths)
  const pairs=stockCaptures(grids.priceSizes?.pairs)
  if(!widths.length||!pairs.length||widths.some(c=>c.frames.some(frame=>frame.pct.differences||frame.fixed.differences))||
     pairs.some(c=>[...Object.values(c.history),...Object.values(c.forming)].some(series=>series.differences)))
    throw Error('完整 Pine 相容驗收未完成，台股百分比格距的資料合併與即時差異仍待通過。')
}

export function assertPineRelease(hash,rendererHash) {
  const items=coverageRows(hash,{...taiwanPineReleaseScope,rendererHash})
  const outstanding=items.filter(item=>item.status!=='已通過官方對照'||!item.evidence)
  if(!items.length||outstanding.length)
    throw Error('完整 Pine 相容驗收未完成，台股 Pine v6 清單共 '+items.length+' 項，仍有 '+outstanding.length+' 項待核對。')
  const read=name=>{
    const file=new URL(name,parityDirectory)
    const report=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):undefined
    if(!/^[a-f0-9]{64}$/.test(report?.runtime_sha256)||hash&&report.runtime_sha256!==hash)
      throw Error('缺少本次台股 Pine v6 引擎的對照報告 · '+name)
    return report
  }
  const dataset=read('pine-dataset-syntax.json')
  const functions=taiwanFunctionOverloadEvidence(read('pine-taiwan-function-overloads.json'),read('pine-taiwan-function-overloads-workspace.json'))
  if(!functions || functions.renderer!==rendererHash)
    throw Error('台股 v6 的函式歷史、元組回傳與多載選擇仍缺本次個股頁及同輸入的逐棒對照。')
  const methods=taiwanMethodDispatchEvidence(read('pine-taiwan-method-dispatch.json'),read('pine-taiwan-method-dispatch-workspace.json'))
  if(!methods || methods.renderer!==rendererHash)
    throw Error('台股 v6 的自訂與內建方法多載仍缺本次個股頁及同輸入的逐棒對照。')
  const collectionLoops=taiwanCollectionLoopEvidence(read('pine-taiwan-collection-loops.json'),read('pine-taiwan-collection-loops-workspace.json'))
  if(!collectionLoops||collectionLoops.renderer!==rendererHash)
    throw Error('台股 v6 的集合迴圈仍缺本次個股頁的逐棒讀值與越界診斷對照。')
  const weeklyFile=new URL('pine-taiwan-adjusted-weeks.json',parityDirectory)
  const weekly=existsSync(weeklyFile) && verifyAdjustedWeeks(JSON.parse(readFileSync(weeklyFile)),verifiedTaiwanReplayInput)
  // The replay receipt binds every original stock-page log and both series to
  // the new build, preserving the resumption check from the earlier build.
  const replayWeeks=verifyWeekReplay(read('pine-taiwan-week-replay.json'),verifiedTaiwanReplayInput)
  if(!weekly || !replayWeeks || weekly.runtime!==replayWeeks.priorRuntime ||
      weekly.renderer!==rendererHash || replayWeeks.renderer!==rendererHash)
    throw Error('台股 v6 的跨股 20 週均線、復牌收棒、分鐘圖來源期間與字串缺值仍缺本次個股頁的同輸入對照。')
  const quarterlyPrecision=taiwanQuarterlyPrecisionEvidence(read('pine-taiwan-quarterly-precision.json'),read('pine-taiwan-quarterly-precision-workspace.json'))
  if(!quarterlyPrecision || quarterlyPrecision.renderer!==rendererHash || quarterlyPrecision.remainingCloses || quarterlyPrecision.remaining)
    throw Error('台股 v6 季報來源及直接財報請求在收錄期間內仍有同日讀值或資料落點待核對。')
  const halfYear=read('pine-taiwan-half-year-balances.json')
  if(!taiwanHalfYearBalanceEvidence(halfYear,hash)?.complete ||
      !verifyHalfYearWorkspace(read('pine-taiwan-half-year-workspace.json'),halfYear,rendererHash))
    throw Error('台股 v6 半年報的歷史讀值、不同週期的落點與兩種 gaps 仍待逐棒核對。')
  const firstAccountRun=new URL('pine-taiwan-honhai-equity-accounts.json',parityDirectory)
  if(!existsSync(firstAccountRun) || !taiwanEquityAccountEvidence(read('pine-taiwan-honhai-equity-window.json'),
      read('pine-taiwan-honhai-equity-workspace.json'),JSON.parse(readFileSync(firstAccountRun)),hash,rendererHash)?.complete)
    throw Error('台股 v6 鴻海半年報各項權益與負債的歷史更新仍待相同輸入逐棒核對。')
  if (!taiwanFiscalGrowthEvidence(read('pine-taiwan-fiscal-growth.json'),hash)?.complete)
    throw Error('台股 v6 財報年增率的發布時點、跨股及跨週期讀值仍待逐棒核對。')
  const rangeBoxes = read('pine-taiwan-range-boxes.json')
  if (!taiwanRangeBoxEvidence(rangeBoxes, read('pine-taiwan-range-boxes-legend.json'), hash, rendererHash))
    throw Error('台股 Pine v6 的方框座標、越界診斷與圖表讀值仍待逐棒核對。')
  if (!taiwanWeeklyInputEvidence(read('pine-taiwan-weekly-inputs.json'),hash))
    throw Error('台股 Pine v6 以獨立週行情重播的跨股月線及成分日 K 讀值仍待逐棒核對。')
  if (!taiwanStrokeEvidence(read('pine-taiwan-strokes.json'),read('pine-taiwan-strokes-legend.json'),hash,rendererHash))
    throw Error('台股 Pine v6 折線與水平線的原生數值及兩種個股繪圖模式仍待核對。')
  if (!taiwanEnumInputEvidence(read('pine-taiwan-enum-inputs.json'),read('pine-taiwan-enum-inputs-legend.json'),hash,rendererHash))
    throw Error('台股 Pine v6 的列舉選單、跨股重算、圖表讀值及編譯診斷仍待核對。')
  if (!taiwanActiveInputEvidence(read('pine-taiwan-active-inputs.json'),read('pine-taiwan-active-inputs-legend.json'),hash,rendererHash))
    throw Error('台股 Pine v6 的條件參數、設定值保留及重算仍待核對。')
  if (!taiwanFootprintRowsEvidence(read('pine-taiwan-footprint-rows.json'),read('pine-taiwan-footprint-rows-legend.json'),hash,rendererHash))
    throw Error('台股 v6 成交量足跡的原生價位列與本站行情仍待逐棒核對。')
  if (!taiwanResolutionEvidence(read('pine-taiwan-resolution-units.json'),hash,rendererHash))
    throw Error('台股 v6 主圖及跨股請求的週期、乘數、子棒與停牌日行情仍待逐棒核對。')
  if (!taiwanRegularMinuteEvidence(read('pine-taiwan-regular-minutes.json'),hash,rendererHash))
    throw Error('台股 v6 動態分鐘請求的原生輸出、歷史價量及子棒順序仍待核對。')
  if (!taiwanMinuteVolumeEvidence(read('pine-taiwan-minute-evidence.json'),hash,rendererHash))
    throw Error('台股 v6 分鐘量價、歷史修訂與跨月資料請求仍待逐棒核對。')
  if (!taiwanScriptNameEvidence(read('pine-taiwan-script-names.json'),hash))
    throw Error('台股 v6 腳本自訂名稱的逐棒輸出與未宣告名稱的編譯診斷仍待核對。')
  if (!taiwanQuoteTableEvidence(read('pine-taiwan-table-cells.json'),read('pine-taiwan-table-cells-legend.json'),hash,rendererHash))
    throw Error('台股 v6 報價表的同輸入逐棒結果與實際圖表尺寸仍待核對。')
  if (!taiwanTableRowEvidence(read('pine-taiwan-table-rows.json'),read('pine-taiwan-table-rows-legend.json'),hash,rendererHash))
    throw Error('台股 v6 表格的多行文字、空列及不同內外框的自動列高仍待核對。')
  if (!taiwanTableIndexEvidence(read('pine-taiwan-table-indices.json'),read('pine-taiwan-table-indices-legend.json'),hash,rendererHash))
    throw Error('台股 v6 表格儲存格的越界診斷、出錯 K 棒與缺值索引仍待核對。')
  if (!taiwanNamedTableCellEvidence(read('pine-taiwan-tables.json'),hash))
    throw Error('台股 v6 表格方法使用具名引數時的報價文字仍待核對。')
  const peerWeek = rangeBoxes.cases.find(c => c.id === 'peer-2330-1W')
  if (['PX copy right', 'PX copy top', 'PX updates'].some(name => peerWeek.all.columns[name].differences))
    throw Error('台股 Pine v6 跨股週線方框的複本座標與累計更新次數仍有逐棒差異。')
  const extremes=read('pine-taiwan-equity-extremes.json')
  if(!extremes.complete || !taiwanEquityExtremesEvidence(extremes,hash) ||
    !taiwanEquityArithmeticEvidence(read('pine-taiwan-equity-arithmetic.json'),hash) ||
    !taiwanMarginCallEvidence(read('pine-taiwan-margin-calls.json'),hash))
    throw Error('台股 Pine v6 的逐棒策略權益與數值精度仍待通過。')
  if(!taiwanChartEndpointEvidence(read('pine-taiwan-chart-endpoints.json'),hash))
    throw Error('台股 Pine v6 主圖、跨股與盤中請求的歷史起點及末棒仍待逐棒核對。')
  if(!taiwanTimestampEvidence(read('pine-taiwan-timestamps.json'),hash))
    throw Error('台股 Pine v6 的時間戳記、日期參數與回測成交仍待逐棒核對。')
  const polylines=read('pine-taiwan-polylines.json')
  const display=read('pine-taiwan-display.json')
  if(!taiwanMinuteConstituentEvidence(read('pine-taiwan-minute-constituents.json'),hash))
    throw Error('台股 Pine v6 商品輸入、分鐘子棒、歷史索引及原生診斷仍待逐棒核對。')
  if(stockHistoryReports.map(read).some(r=>!taiwanStockHistoryEvidence(r,hash)||!matchedStockHistory(r)))
    throw Error('台股 Pine v6 成交量函式庫或巢狀請求尚有逾時、差異或未驗證的原生資料。')
  if(!taiwanDisplayEvidence(display,hash)||!taiwanDisplayChartEvidence(display,read('pine-taiwan-display-legend.json'),hash,rendererHash))
    throw Error('台股 Pine v6 的顯示位置數值、原生診斷與圖表仍待核對。')
  const collection=read('pine-taiwan-polyline-collection.json')
  const allocation=read('pine-taiwan-polyline-allocation.json')
  if(!taiwanPolylineEvidence(polylines,hash)||!taiwanPolylineCollectionEvidence(collection,hash)||
    !taiwanPolylineCollectionEvidence(allocation,hash,'allocation')||
    [polylines,collection,allocation].some(report=>report.cases.some(c=>c.sameInputs.differences||c.native.differences)))
    throw Error('台股 Pine v6 多段線的建立、刪除及物件回收仍有逐棒差異。')
  assertTaiwanV6DatasetSyntax(dataset,hash??dataset.runtime_sha256)
  const earnings=dataset.nativeActualEarnings?.captures?.filter(c=>c.version===6)??[]
  const earningsBars={'1D':601,'60':3005,'15':2862,'5':8427,'1':7676}
  if(earnings.length!==Object.keys(earningsBars).length||!Object.entries(earningsBars).every(([frame,bars])=>
    earnings.some(c=>c.timeframe===frame&&c.status==='model'&&c.bars===bars&&recordedPineCSVMatches(c,{file:c.file,sha256:c.sha256})&&
     ['on_on','off_on','on_off','off_off'].every(key=>c.checks?.[key]?.compared===c.bars&&c.checks[key].differences===0))))
    throw Error('台股 Pine v6 的實際盈餘落點及四種資料合併仍待逐棒核對。')
  assertTaiwanSyntheticResults(read('pine-series-parity.json').nativeSyntheticCharts,6)
  const renko=read('pine-taiwan-renko.json')
  const replayed=row=>row?.totals?.compared>0&&row.totals.differences===0
  if(!['ticker-v6','ticker-v6-repeat','modifier-v6'].every(id=>renko.cases?.some(c=>
    c.version===6&&c.id===id&&replayed(c.native)&&replayed(c.independent)))||
     !['replay-current','replay-april','replay-august'].every(id=>renko.replayChecks?.replay?.some(c=>c.id===id&&replayed(c.withSiteWidth))))
    throw Error('台股 Pine v6 的合成商品、ATR 格距與不同截止日的回放仍待核對。')
}

function assertAllVersionsRelease(hash, rendererHash) {
  const outstanding = coverageRows(hash,{taiwanStocks:true,allVersions:true,rendererHash}).filter(item => item.status !== '已通過官方對照' || !item.evidence)
  if (outstanding.length) throw new Error('完整 Pine 相容驗收未完成，台股範圍仍有 ' + outstanding.length + ' 個版本項目待核對。')
  if(!taiwanTimeframeReplayEvidence(hash))
    throw Error('台股日 K 與週 K 的 Pine v5、v6 秒數及週期字串對照仍待通過。')
  if(!taiwanTimeframeReplayEvidence(hash,'calendar-transitions'))
    throw Error('台股日線跨年與週線請求的月、季切換仍待逐棒核對。')
  if(!taiwanLegacyCalendarDeltaEvidence(hash))
    throw Error('台股舊版週期起點與週線時間差仍待逐棒核對。')
  if(!taiwanDeclaredMainPeriodEvidence(hash))
    throw Error('台股指標宣告週期、請求內主週期及舊版名稱的編譯診斷仍待核對。')
  if(!taiwanNestedTickerEvidence(hash))
    throw Error('台股巢狀請求的主圖與當前商品代碼及舊版診斷仍待核對。')
  if(!taiwanExchangeVolumeEvidence(hash))
    throw Error('上市與上櫃成交股數及信驊除權前後的跨股日 K 仍待核對。')
  if(!taiwanPriceArrowEvidence(hash))
    throw Error('台積電日 K 的漲跌箭頭、位移與缺值仍待逐棒核對。')
  if(!tsmcFilingShareEvidence(hash))
    throw Error('台積電股數、稀釋 EPS 及舊版財報函式診斷仍待逐棒核對。')
  if(!taiwanTradeRecordEvidence(hash))
    throw Error('台積電逐筆交易的委託名稱、備註、成交棒與舊版函式診斷仍待核對。')
  if(!taiwanTradeValueEvidence(hash))
    throw Error('台積電策略逐筆費用、損益、持倉期間最大盈虧與舊版函式診斷仍待核對。')
  if(!taiwanTimeframeArgumentEvidence(hash))
    throw Error('台股週期秒數、缺值及引數診斷的逐棒對照仍待通過。')
  if(!taiwanChartTypeEvidence(hash))
    throw Error('台股圖形旗標、合成商品資料請求與舊版識別名稱診斷仍待通過。')
  if(!taiwanCorporateCalendarEvidence(hash))
    throw Error('台股股利與拆股的跨週期原生輸出、月 K 首棒及本站行情重播仍待核對。')
  if(!taiwanTrendEventEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股趨勢與事件的原生逐棒比對仍待通過。')
  if(!taiwanPlotOffsetEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股繪圖位移與圖層落點仍待通過。')
  if(!taiwanOscillatorEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股 RSI、隨機指標與波幅仍待逐棒核對。')
  if(!taiwanBandEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股通道、MACD 與跨週期元組仍待逐棒核對。')
  if(!taiwanDirectionEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股趨勢方向、資金流與跨股週 K 元組仍待逐棒核對。')
  if(!taiwanSeriesWindowEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股時間序列窗口及跨股週 K 統計仍待逐棒核對。')
  if(!taiwanQuartileEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股各版百分位值及窗口長度診斷仍待核對。')
  if(!taiwanCrossRangeEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股均線交叉與跨股振幅仍待逐棒核對。')
  if(!taiwanSessionFlagEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股交易時段、前棒與收盤回放仍待逐棒核對。')
  if(!taiwanHourGridEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股一小時 K 的跨股價格級距與取整精度仍待逐棒核對。')
  if(!taiwanAssignmentEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股各版複合賦值的數值、缺值與編譯診斷仍待逐棒核對。')
  if(!taiwanAssignmentEvidence(hash,true))
    throw Error('台股字串缺值、串接與整數變數除法的原生樣本仍待核對。')
  if(!taiwanStrategyAccountEvidence(hash))
    throw Error('台股策略持倉、報酬欄位與舊版診斷仍待原生對照。')
  if(!taiwanStrategyAccountEvidence(hash,'fees'))
    throw Error('台股同價成交、三種手續費及未平倉交易明細仍待原生對照。')
  if(!taiwanStrategyAccountEvidence(hash,'positions'))
    throw Error('台股策略的歷史最大持倉、進場名稱及舊版索引診斷仍待原生對照。')
  if(!taiwanStrategyAccountEvidence(hash,'sizing'))
    throw Error('台股策略的預設下單數量、常數值及舊版診斷仍待原生對照。')
  if(!taiwanVolumePressureEvidence(hash))
    throw Error('台股日內強弱與 Williams 變動累積派發指標的逐棒值及舊版診斷仍待原生對照。')
  if(!taiwanWindowMomentumEvidence(hash))
    throw Error('台股重心與錢德動量指標的精確逐棒值、缺值與舊版診斷仍待原生對照。')
  if(!taiwanWindowMomentumEvidence(hash,'stochastic'))
    throw Error('台股六版 KD 的逐棒值、交叉訊號及零振幅處理仍待原生對照。')
  if(!taiwanTrixEvidence(hash))
    throw Error('台股六版 TRIX 的三重 EMA、暖機、交叉與函式名稱診斷仍待原生對照。')
  if(!taiwanPlotStyleEvidence(hash))
    throw Error('台股六版繪圖樣式、逐棒數值及舊版診斷仍待原生對照。')
  if(!taiwanCandlePathEvidence(hash,rendererHash))
    throw Error('台股六版折線、階梯轉折及菱形標記仍待原生圖像對照。')
  if(!taiwanPriceMathEvidence(hash))
    throw Error('台股六版價差取整、極值、多空訊號及舊版參數診斷仍待原生對照。')
  if(!taiwanFieldSelectorEvidence(hash,'strategy-constants'))
    throw Error('台股六版策略方向、委託群組與手續費常數仍待原生對照。')
  if(!taiwanFieldSelectorEvidence(hash,'mixed-oca'))
    throw Error('台股六版混用字串與常數的委託群組仍待逐筆成交對照。')
  if(!taiwanFieldSelectorEvidence(hash,'volume-format',rendererHash))
    throw Error('台股成交量指標的逐棒數值與畫面讀數仍待原生對照。')
  if(!taiwanFieldSelectorEvidence(hash,'format-constants'))
    throw Error('台股 v4 至 v6 的五種格式常數字串值仍待原生對照。')
  if(!taiwanFieldSelectorEvidence(hash,'quote-strings'))
    throw Error('台股 v4 至 v6 的價格、漲跌幅及成交量文字仍待原生對照。')
  if(!taiwanSignalMarkerEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股圖形標記常數、逐棒訊號及布林價格座標仍待原生對照。')
  const glyphs=taiwanMarkerGlyphEvidence(hash)
  if(!glyphs||glyphs.matched!==glyphs.samples)
    throw Error('完整 Pine 相容驗收未完成，台股上下箭頭在各尺寸與縮放下的原生輪廓仍有待核對項目。')
  const smallArrows=taiwanMarkerGlyphEvidence(hash,true)
  if(!smallArrows||smallArrows.matched!==smallArrows.samples||smallArrows.pixelDifferences)
    throw Error('完整 Pine 相容驗收未完成，台股尺寸常數及成對小箭頭的原生像素仍待核對。')
  if(!taiwanPivotLevelEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股樞軸價位、條件式週期切換及跨股週線仍待原生對照。')
  if(!taiwanPanelEvidence(hash)?.controls)
    throw Error('完整 Pine 相容驗收未完成，台股圖表常數及各版表格數字字級的原生結果仍待核對。')
  if(!taiwanLegacyMergeOptionsEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，舊版台股跨股週線合併及診斷仍待原生對照。')
  if(!taiwanWeeklyBenchmarkEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股跨商品週均線與日線合併結果仍待逐版核對。')
  if(!taiwanTwentyWeekEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台積電 20 週均線及回放截止日仍待逐版核對。')
  if(!taiwanEtfVolumeEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股跨商品日週成交量與來源差值仍待逐版核對。')
  if(!taiwanLegacyInputEvidence(hash)||!taiwanInputEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股各版參數及由參數驅動的跨週期請求仍待逐棒核對。')
  if(!taiwanRequestExpressionEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股各版資料請求的前置變數與函式重算仍待原生對照。')
  if(!taiwanNestedExpressionEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股固定及動態巢狀資料請求仍待原生逐棒對照。')
  if(!taiwanNestedLowerTimeframeEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股巢狀低週期陣列仍待原生逐棒對照。')
  if(!taiwanIntrabarObjectEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股低週期物件陣列與編譯診斷仍待原生對照。')
  if(!taiwanNestedArgumentEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，函式選擇巢狀台股資料請求商品及週期仍待原生對照。')
  if(!taiwanNestedMergeEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股巢狀日週 K 的歷史合併與停牌缺值仍待原生對照。')
  if(!taiwanDeclarationEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股宣告日週 K、繪圖位移與編譯診斷仍待原生對照。')
  if(!taiwanBarStateEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股 K 棒狀態與舊版函式引數歷史仍待原生對照。')
  if(!taiwanFunctionHistoryEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股函式、條件與迴圈中的歷史索引仍待原生對照。')
  if(!taiwanScopeHistoryEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股函式外變數及跨週期請求的歷史仍待原生對照。')
  if(!taiwanWeightedIndicatorsEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股加權指標的逐棒輸出與版本診斷仍待原生對照。')
  if(!taiwanDrawingCoordinatesEvidence(hash)||!taiwanLinePriceRuntimeEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股繪圖座標、物件狀態與版本診斷仍待原生對照。')
  if(!taiwanDrawingConstantEvidence(hash))
    throw Error('台股線段與標籤樣式常數、座標與延伸方向仍待原生對照。')
  if(!taiwanTableEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股表格、局部清除和版本診斷仍待原生對照。')
  if(!taiwanPlotBudgetEvidence(hash,{complete:true}))
    throw Error('完整 Pine 相容驗收未完成，台股 plot 計數、超額及編譯診斷仍待原生對照。')
  if(!taiwanLegacyColorEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股舊版繪圖色值與水平線仍待原生對照。')
  if(!taiwanStringEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股字串、格式及診斷仍待核對。')
  if(!taiwanHourEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股一小時 K 和一分 K 陣列仍待逐棒核對。')
  if(!taiwanClockEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股日週月時間投影與跨年偏移仍待原生逐棒對照。')
  if(!taiwanClockCompositionEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股圖表偏移組合、跨年日週期及版本診斷仍待原生逐棒核對。')
  if(!taiwanCurrencyEvidence(hash,'currency-literals')||!taiwanCurrencyEvidence(hash,'dollar'))
    throw Error('缺少舊版台股幣別常數、字串比較及編譯診斷的同輸入對照')
  if(!taiwanPriceSourceEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股各版本的價格來源仍待原生逐棒核對。')
  if(!taiwanPeerPriceEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，跨台股的當棒與前棒價格來源仍待原生逐棒核對。')
  if(!taiwanVolumeHistoryEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股歷史價量、放量條件及跨股請求仍待逐棒核對。')
  if(!taiwanTimeframeFlagEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股主圖與跨股請求的週期欄位仍待逐棒核對。')
  if(!taiwanTrueRangeEvidence(hash))
    throw Error('缺少台股歷史真實波幅、首棒缺值及各版參數語法的原生比對。')
  if(!taiwanNamedPaletteEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股各版本具名線色與腳本內色值仍待逐棒核對。')
  if(!taiwanMissingSeriesEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股缺值、補值與非有限值仍待逐棒核對。')
  if(!taiwanRiskEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股風控、強制平倉與成交順序仍待逐棒核對。')
  if(!taiwanLegacyRiskEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，舊版台股策略風控及逐筆成交仍待原生對照。')
  if(!taiwanExitEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股限價出場、移動停損與逐筆交易仍待核對。')
  if(!taiwanMinuteExitEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股分鐘 K 的進出場時間與成交順序仍待核對。')
  if(!taiwanRequestBudgetEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股固定與動態資料請求的配額仍待核對。')
  if(!taiwanRequestBudgetEvidence(hash,true))
    throw Error('完整 Pine 相容驗收未完成，台股巢狀資料請求的配額仍待核對。')
  if(!taiwanZigZagEvidence(hash)||!taiwanZigZagPeriodEvidence(hash)||!taiwanZigZagProjectionEvidence(hash)||!taiwanZigZagUpdateEvidence(hash))
    throw Error('完整 Pine 相容驗收未完成，台股函式庫型別、歷史、繪圖與轉折投影仍待逐棒核對。')
  const file=new URL('pine-dataset-syntax.json',parityDirectory)
  const dataset=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):undefined
  if(dataset?.nativeActualEarnings?.differences!==0)
    throw Error('完整 Pine 相容驗收未完成，TradingView 實際 EPS 逐棒比對仍待通過。')
  const seriesFile=new URL('pine-series-parity.json',parityDirectory)
  const grids=existsSync(seriesFile)?JSON.parse(readFileSync(seriesFile,'utf8')).nativeSyntheticCharts:undefined
  assertTaiwanSyntheticResults(grids)
  const taiwanRenkoFile=new URL('pine-taiwan-renko.json',parityDirectory)
  const taiwanRenko=existsSync(taiwanRenkoFile)?JSON.parse(readFileSync(taiwanRenkoFile,'utf8')):undefined
  if(!taiwanRenko || hash&&taiwanRenko.runtime_sha256!==hash ||
     !taiwanRenko.summary?.native?.compared || taiwanRenko.summary.native.differences!==0 ||
     !taiwanRenko.summary?.independent?.compared || taiwanRenko.summary.independent.differences!==0 ||
     !taiwanRenko.replayChecks?.replay?.length || taiwanRenko.replayChecks.replay.some(row=>
       !row.withSiteWidth?.totals?.compared || row.withSiteWidth.totals.differences!==0))
    throw Error('完整 Pine 相容驗收未完成，台股合成商品識別字串與 ATR 回放仍待原生對照。')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const historical=process.argv.includes('--all-versions')
  const taiwanStocks=!historical||process.argv.includes('--taiwan-stocks')
  const checking=process.argv.includes('--check-release')
  let runtimeHash,rendererHash
  if(!historical){
    const preview=new URL('../dist/pine-preview/',import.meta.url)
    const runtime=new URL('pine-runtime.js',preview), assets=new URL('assets/',preview)
    if(existsSync(runtime)&&existsSync(assets)){
      const chunks=readdirSync(assets).filter(name=>/^PineWorkspace-[\w-]+\.js$/.test(name))
      if(chunks.length!==1)throw Error('請重新建置台股驗證版，核對單一圖表元件與執行引擎。')
      runtimeHash=sha256(readFileSync(runtime))
      rendererHash=sha256(readFileSync(new URL(chunks[0],assets)))
    }
  }
  if (checking) {
    if(historical) assertAllVersionsRelease()
    else assertPineRelease(runtimeHash,rendererHash)
  } else {
    process.stdout.write(coverageCSV(runtimeHash,{taiwanStocks,allVersions:historical,rendererHash}))
  }
}
