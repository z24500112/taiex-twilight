// TradingView's trade CSV lists the exit row first, followed by its paired entry.
import assert from 'node:assert/strict'

function localTradeTime(stamp, resolution) {
  if (!Number.isFinite(stamp)) return undefined
  const taipei = new Date(stamp + 28_800_000).toISOString()
  return resolution === 'minute' ? taipei.slice(0, 16).replace('T', ' ') : taipei.slice(0, 10)
}

function parseTrades(raw, resolution = 'day', includeOpenMetrics = false, accountCurrency = 'TWD') {
  assert.ok(resolution === 'day' || resolution === 'minute')
  const datePattern = resolution === 'minute' ? /^\d{4}-\d\d-\d\d \d\d:\d\d$/ : /^\d{4}-\d\d-\d\d$/
  const [header, ...records] = raw.toString('utf8').replace(/^\uFEFF/, '').trimEnd().split(/\r?\n/)
  const fields = header.split(',')
  const names = ['Trade number', 'Type', 'Date and time', 'Signal', 'Price TWD', 'Size (qty)', 'Net PnL '+accountCurrency, 'Commission '+accountCurrency, 'Duration (bars)']
  const positions = names.map(name => fields.indexOf(name))
  assert.ok(positions.every(i => i >= 0))
  const trades = []
  for (let i = 0; i < records.length; i += 2) {
    const [out, entry] = [records[i], records[i + 1]].map(line => {
      const cells = line.split(',')
      assert.equal(cells.length, fields.length)
      return positions.map(i => cells[i])
    })
    const [number, kind, entryDate, entryId, entryPrice, qty, pnl, fee, duration] = entry
    const [exitNumber, exitKind, exitDate, exitId, exitPrice] = out
    const side = kind.slice('Entry '.length), open = exitDate === 'Open'
    assert.equal(number, String(trades.length + 1))
    assert.equal(exitNumber, number)
    assert.ok(side === 'long' || side === 'short')
    assert.equal(kind, 'Entry ' + side)
    assert.equal(exitKind, 'Exit ' + side)
    assert.match(entryDate, datePattern)
    if (!open) assert.match(exitDate, datePattern)
    assert.ok([entryPrice, qty, pnl, fee, duration].every(value => value && Number.isFinite(Number(value))))
    if (open) assert.equal(exitId, 'Open')
    else assert.ok(exitPrice && Number.isFinite(Number(exitPrice)))
    trades.push({ side, open, qty: Number(qty), entryDate, entryId, entryPrice: Number(entryPrice),
        ...!open && { exitDate, exitId, exitPrice: Number(exitPrice) },
        ...(!open || includeOpenMetrics) && { pnl: Number(pnl), commission: Number(fee), duration: Number(duration) } })
  }
  return trades
}

function tradeLedger(csv, accountCurrency = 'TWD', resolution = 'day') {
  const trades=parseTrades(csv,resolution,true,accountCurrency)
  const [header,...rows]=csv.toString('utf8').trimEnd().split(/\r?\n/).map(line=>line.split(','))
  const favorable=header.indexOf('Favorable excursion '+accountCurrency),adverse=header.indexOf('Adverse excursion '+accountCurrency)
  assert.ok(favorable>=0 && adverse>=0)
  return trades.map((trade,i)=>{
    const row=rows[2*i+1]
    const maxRunup=Number(row[favorable]),maxDrawdown=-Number(row[adverse])
    assert.ok(row[favorable]&&row[adverse]&&Number.isFinite(maxRunup)&&Number.isFinite(maxDrawdown))
    return {...trade,maxRunup,maxDrawdown}
  })
}

function tradeFields(fill, indexes, lastBarTime) {
  return {
    side:fill?.side, open:fill?.open, qty:fill?.qty,
    // The export's Signal column uses the order comment when one is supplied.
    entryId:fill?.entry?.comment||fill?.entry?.id, entryDate:localTradeTime(fill?.entry?.time), entryPrice:fill?.entry?.price,
    exitId:fill?.exit?.comment||fill?.exit?.id, exitDate:localTradeTime(fill?.exit?.time), exitPrice:fill?.exit?.price,
    pnl:fill?.pnl, commission:fill?.commission, maxRunup:fill?.maxRunup, maxDrawdown:fill?.maxDrawdown,
    duration:indexes.get(fill?.open?lastBarTime:fill?.exit?.time)-indexes.get(fill?.entry?.time),
  }
}

const cents = new Intl.NumberFormat('en-US', {useGrouping:false, maximumFractionDigits:2})
const significant = new Intl.NumberFormat('en-US', {useGrouping:false, maximumSignificantDigits:10})

// The large-trade CSV prints the shortest decimal that round-trips to the
// single-precision P&L/excursion. The Pine getters preserve more digits.
function compactTradeAmount(amount) {
  const single = Math.fround(amount)
  for (let digits = 1; digits <= 9; digits++) {
    const candidate = Number(single.toPrecision(digits))
    if (Math.fround(candidate) === single) return Number(cents.format(candidate))
  }
}

function sameTradeField(field, expected, actual, moneyFormat) {
  if (!['pnl','commission','maxRunup','maxDrawdown'].includes(field)) return expected===actual
  if (!Number.isFinite(actual)) return false
  if (moneyFormat==='compact') {
    if (field==='commission') return expected===Number(significant.format(Number(cents.format(actual))))
    return expected===compactTradeAmount(actual)
  }
  return Math.abs(actual-expected)<=0.0050000001
}

// The diagnostic script plots its last two closed trades and its open lot.
// Read the first bar that reports each close, including double fills on one bar.
function plottedTradeAmounts(columns, rows) {
  const positions=new Map(columns.map((name,i)=>[name,i]))
  function read(row, name) {
    const value=row[positions.get(name)]
    assert.ok(Number.isFinite(value),name)
    return value
  }
  function amounts(row,prefix) {
    return {pnl:read(row,prefix==='Open'?'Open trade profit':prefix+' profit'),
      commission:read(row,prefix+' fee'), maxDrawdown:read(row,prefix+' drawdown'), maxRunup:read(row,prefix+' runup')}
  }
  const trades=[]
  for (const row of rows) {
    const count=read(row,'Closed trades')
    const added=count-trades.length
    assert.ok(Number.isInteger(added) && added>=0 && added<=2)
    if (added===2) trades.push(amounts(row,'Previous'))
    if (added>0) trades.push(amounts(row,'Last'))
  }
  const last=rows.at(-1)
  assert.equal(read(last,'Open trades'),1)
  trades.push(amounts(last,'Open'))
  return trades
}

function comparePlottedTradeAmounts(fills, expected) {
  assert.equal(fills.length,expected.length)
  let compared=0, differences=0, first
  for (const [i,trade] of expected.entries()) {
    for (const [field,value] of Object.entries(trade)) {
      compared++
      if (fills[i][field]===value) continue
      differences++
      first??={trade:i+1,field,expected:value,actual:fills[i][field]}
    }
  }
  return {compared,differences,...first && {first}}
}

export {localTradeTime,parseTrades,tradeLedger,tradeFields,sameTradeField,plottedTradeAmounts,comparePlottedTradeAmounts}
