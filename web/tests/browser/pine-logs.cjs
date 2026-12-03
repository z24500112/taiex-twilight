function parseLogs(messages) {
  let meta = {}, header = []
  const rows = new Map()
  for (const line of messages) {
    if (line.startsWith('OPSMETA|')) meta = Object.fromEntries(line.slice(8).split(',').map(s=>s.split('=')))
    if (line.startsWith('OPSHEAD|')) header = line.slice(8).split(',')
    if (line.startsWith('OPS|') || line.startsWith('OPSLAST|')) {
      for (const row of line.slice(line.indexOf('|')+1).split('|')) {
        const values = row.split(',')
        rows.set(Number(values[0]),values)
      }
    }
  }
  return {meta,header,rows}
}

function messagesFromCSV(csv) {
  const data=csv.replaceAll('\r\n','\n').trimEnd()
  const headerEnd=data.indexOf('\n')
  if(headerEnd===-1)return []
  const record=/[^,\n]+,(?:"((?:[^"]|"")*)"|([^\n]*))(?:\n|$)/y
  const messages=[]
  for(let start=headerEnd+1;start<data.length;){
    record.lastIndex=start
    const match=record.exec(data)
    if(!match)throw Error('Invalid Pine Logs CSV record at character '+start)
    messages.push(match[1]===undefined?match[2]:match[1].replaceAll('""','"'))
    start=record.lastIndex
  }
  return messages
}

function pineMessages(logs=[],pattern) {
  const messages=[]
  for(const {text} of logs){
    const value=/^\[[^\]]+\]\s+(.*)$/s.exec(text)?.[1]
    if(value && pattern.test(value))messages.push(value)
  }
  return messages
}

function sameValue(a,b) {
  if (a===b) return true
  if (typeof a!=='string' || typeof b!=='string') return false
  const parts = s => s.split(/([;:/\[\]])/)
  const left = parts(a), right = parts(b)
  return left.length===right.length && left.every((v,i)=>{
    if (v===right[i]) return true
    if (!v || !right[i]) return false
    const x=Number(v),y=Number(right[i])
    if (Number.isSafeInteger(x) && Number.isSafeInteger(y)) return x===y
    return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x-y)<=1e-9+1e-9*Math.abs(y)
  })
}

function sameNumericValue(actual,expected) {
  return actual===expected || Number.isFinite(actual) && Number.isFinite(expected) &&
    !(Number.isSafeInteger(actual) && Number.isSafeInteger(expected)) &&
    Math.abs(actual-expected)<=1e-8+64*Number.EPSILON*Math.abs(expected)
}

module.exports = {parseLogs,messagesFromCSV,pineMessages,sameValue,sameNumericValue}
