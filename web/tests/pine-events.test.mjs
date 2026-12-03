import test from 'node:test'
import assert from 'node:assert/strict'
import { loadPineEventDataset, loadPineEventSeries, loadPineSeedBars } from '../src/pine-events.ts'

test('Pine event requests keep the exchange, leading zeros, account scope and date cutoff', async () => {
  const controller = new AbortController()
  const result = await loadPineEventSeries('dividends', 'TWSE:0050', 'gross', undefined, '2020-06-04', async (path, options) => {
    assert.equal(options.signal, controller.signal)
    assert.equal(path, '/pine-data/TWSE%3A0050?function=dividends&field=gross&end=2020-06-04')
    return { items: [] }
  }, controller.signal)
  assert.deepEqual(result, [])
})

test('Pine Seeds and Quandl use their own IDs and propagate availability', async () => {
  const bar = { openTime: 100, closeTime: 200, availableAt: 300, open: 1, high: 3, low: 1, close: 2, volume: 0 }
  assert.deepEqual(await loadPineSeedBars('seed_my_repo', 'TEST_CLOSE', '2020-02-01', async path => {
    assert.equal(path, '/pine-data/seed_my_repo?function=seed&field=TEST_CLOSE&end=2020-02-01')
    return { items: [bar] }
  }), [bar])
  const series = await loadPineEventSeries('quandl', 'BCHAIN/HRATE', '0', undefined, '2020-02-01', async path => {
    assert.equal(path, '/pine-data/BCHAIN%2FHRATE?function=quandl&field=0&end=2020-02-01')
    return { items: [{ time: 100, value: 0 }] }
  })
  assert.deepEqual(series, [{ time: 100, value: 0 }])
})

test('invalid Pine tickers and unsupported financial sources have different status', async () => {
  const unsupported = Object.assign(new Error('missing source adapter'), { status: 422 })
  const fetchMissingSource = async () => { throw unsupported }
  for (const symbol of ['2330', 'BAD EXCHANGE:X']) {
    await assert.rejects(loadPineEventSeries('financial', symbol, 'TOTAL_ASSETS', 'FQ', '2020-06-04', fetchMissingSource), { status: 404 })
  }
  // A valid financial ID and period without a usable site value plots na, as
  // TradingView does for a symbol without that value; an invalid one still
  // stops the script.
  assert.deepEqual(await loadPineEventSeries('financial', 'TWSE:2330', 'TOTAL_ASSETS', 'FQ', '2020-06-04', fetchMissingSource), [])
  const invalid = Object.assign(new Error('無效的財報欄位或期間'), { status: 422 })
  await assert.rejects(loadPineEventSeries('financial', 'TWSE:2330', 'TOTAL_ASSETS', 'TTM', '2020-06-04', async () => { throw invalid }), error => error === invalid)
  await assert.rejects(loadPineEventSeries('earnings', 'TWSE:2330', 'actual', undefined, '2020-06-04', fetchMissingSource), error => error === unsupported)
  // An economic series or a supported currency pair the site lacks plots na;
  // an unsupported currency still stops the script.
  const answer = message => async () => { throw Object.assign(new Error(message), { status: 422 }) }
  assert.deepEqual(await loadPineEventSeries('economic', 'TW', 'GDP', undefined, '2020-06-04', answer('本站尚無對應的總經資料集')), [])
  assert.deepEqual(await loadPineEventSeries('currency_rate', 'USD', 'TWD', undefined, '2020-06-04', answer('本站尚未匯入 USD/TWD 的臺灣銀行牌告匯率')), [])
  await assert.rejects(loadPineEventSeries('currency_rate', 'XYZ', 'TWD', undefined, '2020-06-04', answer('本站匯率資料集未收錄 XYZ')), { status: 422 })
})

test('quarterly share precision retains dates, missing values, integral counts and other source series',async()=>{
  const items=[{time:1,value:14105463857.014061},{time:2,value:null},{time:3,value:14132159000}]
  const dataset={unit:'shares',items}
  const read=async()=>dataset
  const load=(symbol,field,period)=>loadPineEventDataset('financial',symbol,field,period,'2026-12-02',read)
  const field='DILUTED_SHARES_OUTSTANDING'
  assert.deepEqual((await load('TWSE_DLY:2317',field,'FQ')).items.map(p=>p.value),[14105463857.0141,null,14132159000])
  assert.equal((await load('TWSE:2317',field,'FY')),dataset)
  assert.equal((await load('TWSE:2317','TOTAL_SHARES_OUTSTANDING','FQ')),dataset)
  assert.equal((await load('TWSE:2330',field,'FQ')),dataset)
  assert.equal(items[0].value,14105463857.014061)
})
