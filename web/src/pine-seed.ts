// request.seed is an expression-valued request. Lower the call before PineTS
// slices its dependency graph, so user functions, history, and tuples execute
// in the seed feed rather than being evaluated on the main series.
const prefix='__PINE_SEED__~'
const names=['source','symbol','expression','ignore_invalid_symbol','calc_bars_count']
function literalEnd(source:string,i:number) {
  const char=source[i]
  if(char==='/'&&source[i+1]==='/') {
    const end=source.indexOf('\n',i+2)
    return end<0?source.length:end
  }
  if(char!=='"'&&char!=="'")return i
  const delimiter=source.startsWith(char.repeat(3),i)?char.repeat(3):char
  for(let j=i+delimiter.length;j<source.length;j++){
    if(source[j]==='\\'){j++;continue}
    if(source.startsWith(delimiter,j))return j+delimiter.length
  }
  return source.length
}
function callArguments(source:string,start:number) {
  let depth=0,from=start
  const parts:string[]=[]
  for(let i=start;i<source.length;i++){
    const end=literalEnd(source,i)
    if(end!==i){i=end-1;continue}
    const c=source[i]
    if(c===')'&&depth===0)return {parts:[...parts,source.slice(from,i)],end:i+1}
    if(c===','&&!depth){parts.push(source.slice(from,i));from=i+1}
    if(c==='('||c==='['||c==='{')depth++
    if(c===')'||c===']'||c==='}')depth--
  }
  throw Error('request.seed() 括號不完整')
}
function seedCall(parts:string[]) {
  const args=new Map<string,string>()
  let named=false
  for(const [index,raw] of parts.entries()){
    const name=/^\s*([a-zA-Z_]\w*)\s*=(?!=|>)/.exec(raw)
    if(named&&!name)throw Error('request.seed() 的位置參數必須在具名參數之前')
    named ||= !!name
    const key=name?.[1]??names[index]
    if(!names.includes(key)||args.has(key))throw Error('request.seed() 參數無效：'+key)
    args.set(key,lowerPineSeeds((name?raw.slice(name[0].length):raw).trim()))
  }
  for(const required of names.slice(0,3))if(!args.get(required))throw Error('request.seed() 缺少 '+required)
  const ignore=args.get('ignore_invalid_symbol')??'false'
  const ticker='"'+prefix+'" + ('+args.get('source')+') + "~" + ('+args.get('symbol')+') + (('+ignore+') ? "~i" : "~r")'
  const count=args.get('calc_bars_count')
  return 'request.security('+ticker+', "1D", '+args.get('expression')+', gaps=barmerge.gaps_on, lookahead=barmerge.lookahead_off'+(count?', calc_bars_count='+count:'')+')'
}
export function lowerPineSeeds(source:string):string {
  source=source.replace(/\r\n?/g,'\n')
  if(!source.includes('seed'))return source
  let from=0,out=''
  const seedStart=/request\s*\.\s*seed\s*\(/y
  for(let i=0;i<source.length;){
    const end=literalEnd(source,i)
    if(end!==i){i=end;continue}
    if(source[i]==='r'&&(i===0||!/[\w.]/.test(source[i-1]))) {
      seedStart.lastIndex=i
      const match=seedStart.exec(source)
      if(match) {
        const call=callArguments(source,i+match[0].length)
        out+=source.slice(from,i)+seedCall(call.parts)
        i=call.end;from=i;continue
      }
    }
    i++
  }
  return out+source.slice(from)
}
export function parseSeedTicker(ticker:string) {
  if (!ticker.startsWith(prefix))return null
  const parts=ticker.slice(prefix.length).split('~')
  if(parts.length!==3 || !parts[0] || !parts[1]) throw Error('request.seed() 的來源或代號無效')
  return {source:parts[0],symbol:parts[1],ignore:parts[2]==='i'}
}
