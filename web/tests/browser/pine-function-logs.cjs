const fields=['time','closeTime','open','high','low','close','volume']
const calls={FCH:['close','open','alternate','repeated','skipped'],FSH:['all','direct','nested']}
const channels={
  FCH:['calls','calls[1]','x','x[1]','x[2]','doubled[1]'],
  FSH:['x','x[1]','x[2]','x[3]','y[1]','y[2]','y[3]','clock[1]','clock[2]','clock[3]','high[1]','sma','count','count[1]'],
}
const overloadOutputs=['function.bool','function.string','function.float','tuple.bool','tuple.string','tuple.float','identity.float','identity.bool','identity.string']
const methodOutputs={
  MOD:['quote.float','quote.bool','quote.string','spread.named','array.float','quote.function','quote.int','spread.function','quote.nested'],
  MOB:['array.get(0)','array.get(1)','array.string','array.named','range.top','range.bottom','range.default','range.factor','range.bool'],
  MOC:['intArray.level','floatArray.level','forward.intArray','forward.floatArray','get.intZero','get.intOne','get.floatOne','get.floatHalf','array.get'],
}

function observations(lines,tag,market,validate){
  const result=new Map()
  for(const line of lines){
    const r=line.split('|'),bar=Object.fromEntries(fields.map((f,i)=>[f,Number(r[i+3])]))
    if(r[0]!==tag || r[1]!==market.symbol || r[2]!==market.timeframe)throw Error('Unexpected Pine log symbol, timeframe or script')
    if(validate && r.length!==(calls[tag]?11+calls[tag].length:10+overloadOutputs.length))throw Error('Unexpected Pine log column count')
    if(!Number.isSafeInteger(bar.time) || result.has(bar.time))throw Error('Invalid or repeated Pine log bar time')
    const values=new Map()
    if(calls[tag]){
      values.set('step',r[10])
      for(const [i,name] of calls[tag].entries()){
        const text=r[11+i]
        if(text==='skip'){values.set(name+'.skip','skip');continue}
        for(const [j,invocation] of text.split(';').entries()){
          const parts=invocation.split(',')
          if(validate && parts.length!==channels[tag].length)throw Error('Unexpected Pine function result count')
          for(const [k,field] of channels[tag].entries())values.set(name+'['+j+'].'+field,parts[k])
        }
      }
    }else{
      for(const [i,field] of (methodOutputs[tag]??overloadOutputs).entries())values.set(field,r[10+i])
    }
    result.set(bar.time,{bar,values})
  }
  return result
}

module.exports={fields,calls,observations}
