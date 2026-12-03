const assert=require('node:assert/strict')
const {sameNumericValue}=require('./pine-logs.cjs')

const minute=60_000
const fields=['time','closeTime','open','high','low','close','volume']
const tradesUnit=100_000_000
const units=value=>Math.round(Number(value)*tradesUnit)
const prices=['open','high','low','close']

function merge(rows,time,closeTime,forming) {
  assert.ok(rows.length)
  return {time,closeTime,forming,open:rows[0].open,high:Math.max(...rows.map(b=>b.high)),
    low:Math.min(...rows.map(b=>b.low)),close:rows.at(-1).close,
    volume:rows.reduce((n,b)=>n+units(b.volume),0)/tradesUnit}
}

function buildBinanceTape(candles,tape,expanded=[]) {
  assert.equal(candles.symbol,'BTCUSDT')
  assert.equal(tape.symbol,candles.symbol)
  const minutes=new Map(candles.rows.map(([time,open,high,low,close,volume,end],i)=>{
    assert.equal(time,candles.from+minute*i)
    assert.equal(end+1,time+minute)
    return [time,{time,closeTime:end+1,open:Number(open),high:Number(high),low:Number(low),close:Number(close),volume:Number(volume)}]
  }))
  assert.equal(minutes.size,(candles.to-candles.from)/minute)
  const details=new Map(expanded.map(d=>[d.from,d]))
  assert.equal(details.size,expanded.length)
  const partial=new Map()
  for(const [i,[id,stamp,rawPrice,qty,first,last]] of tape.rows.entries()){
    assert.ok(tape.from<=stamp&&stamp<tape.to)
    const earlier=tape.rows[i-1]
    if(earlier){
      assert.equal(id,earlier[0]+1)
      assert.equal(first,earlier[5]+1)
      assert.ok(stamp>=earlier[1])
    }
    const time=Math.floor(stamp/minute)*minute,price=Number(rawPrice)
    let current=partial.get(time)
    if(!current){
      current={open:price,high:price,low:price,amount:0,byVolume:new Map(),groups:[]}
      partial.set(time,current)
    }
    function process(q,trade){
      current.high=Math.max(current.high,price)
      current.low=Math.min(current.low,price)
      current.amount+=units(q)
      current.byVolume.set(current.amount,{time,closeTime:time+minute,open:current.open,high:current.high,low:current.low,
        close:price,volume:current.amount/tradesUnit,lastTrade:trade,stamp})
    }
    const expandedGroup=details.get(first)
    const before=current.amount
    if(expandedGroup){
      assert.equal(expandedGroup.symbol,candles.symbol)
      assert.equal(expandedGroup.to,last)
      assert.equal(expandedGroup.rows.length,last-first+1)
      assert.equal(expandedGroup.rows.reduce((n,r)=>n+units(r.qty),0),units(qty))
      for(const [index,fill] of expandedGroup.rows.entries()){
        assert.equal(fill.id,first+index)
        assert.equal(fill.time,stamp)
        assert.equal(fill.price,rawPrice)
        process(fill.qty,fill.id)
      }
      details.delete(first)
    }else process(qty,last)
    if(last>first&&!expandedGroup)current.groups.push({before,after:current.amount,first,last,stamp})
  }
  assert.equal(details.size,0,'Expanded trade must be part of the pinned aggregate window')

  function closedBar(time,tf) {
    const closeTime=time+minute*Number(tf),components=[]
    for(let m=time;m<closeTime;m+=minute){
      if(!minutes.has(m))return
      components.push(minutes.get(m))
    }
    return merge(components,time,closeTime,false)
  }

  function lookup(tf,tuple,asof) {
    const [time,end]=tuple,span=minute*Number(tf)
    assert.ok(Number.isFinite(time)&&time%span===0&&end===time+span,{tf,tuple})
    const same=bar=>fields.every((key,i)=>sameNumericValue(bar[key],tuple[i]))
    const complete=closedBar(time,tf)
    if(complete&&end<=asof&&same(complete)){
      return {bar:complete,stamp:end}
    }
    const wanted=units(tuple[6]),closed=[]
    let volume=0,group
    for(let m=time;m<end&&m<=asof;m+=minute){
      const prefix=wanted-volume
      if(prefix<0)break
      const record=partial.get(m),quote=record?.byVolume.get(prefix)
      if(quote&&quote.stamp<=asof){
        const bar=merge([...closed,quote],time,end,true)
        if(same(bar))return {bar,stamp:quote.stamp,lastTrade:quote.lastTrade}
      }
      group??=record?.groups.find(g=>g.before<prefix&&prefix<g.after&&g.stamp<=asof)
      const prior=minutes.get(m)
      if(!prior||prior.closeTime>asof)break
      closed.push(prior)
      volume+=units(prior.volume)
    }
    return {group}
  }

  function candlesBefore(tf,end) {
    const span=minute*Number(tf),start=Math.ceil(candles.from/span)*span,rows=[]
    for(let t=start;t+span<=end;t+=span){
      const bar=closedBar(t,tf)
      if(bar)rows.push(bar)
    }
    return rows
  }

  return {lookup,closedBar,candlesBefore}
}

module.exports={buildBinanceTape,fields,minute}
