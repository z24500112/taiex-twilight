import type {OHLCV,PreparedScript} from '@luxalgo/vela/plugin'

// Order from the v5/v6 language references. PineTS's property schema groups
// shared properties together, so its array order differs from the call signature.
export const declarationParameters={
  indicator:'title shorttitle overlay format precision scale max_bars_back timeframe timeframe_gaps explicit_plot_zorder max_lines_count max_labels_count max_boxes_count calc_bars_count max_polylines_count dynamic_requests behind_chart'.split(' '),
  strategy:'title shorttitle overlay format precision scale pyramiding calc_on_order_fills calc_on_every_tick max_bars_back backtest_fill_limits_assumption default_qty_type default_qty_value initial_capital currency slippage commission_type commission_value process_orders_on_close close_entries_rule margin_long margin_short explicit_plot_zorder max_lines_count max_labels_count max_boxes_count calc_bars_count risk_free_rate use_bar_magnifier fill_orders_on_standard_ohlc max_polylines_count dynamic_requests behind_chart'.split(' '),
  library:['title','overlay','dynamic_requests'],
}

type DeclarationArgument={type:string;properties?:NamedArgument[]}
type NamedArgument={key:{name:string};value:DeclarationArgument}

export function bindDeclaration(
  kind:keyof typeof declarationParameters,args:DeclarationArgument[],
  property:(key:string,value:DeclarationArgument)=>NamedArgument,
  object:(properties:NamedArgument[])=>DeclarationArgument,
) {
  const last=args.at(-1)
  const hasNames=last?.type==='ObjectExpression'
  const positional=hasNames?args.slice(0,-1):args
  const names=declarationParameters[kind]
  if(positional.length>names.length)throw Error(kind+'() 的位置參數過多')
  const named=positional.map((value,index)=>property(names[index],value)).concat(hasNames?last.properties??[]:[])
  const seen=new Set<string>()
  for(const {key:{name}} of named){
    if(seen.has(name))throw Error(kind+'() 重複指定 '+name)
    seen.add(name)
  }
  return object(named)
}

export function requireCalculatedBars(value:unknown):number {
  if(typeof value!=='number' || !Number.isSafeInteger(value) || value<0)
    throw Error('calc_bars_count 必須是大於或等於 0 的整數')
  return value
}

export function addCalculatedBarsInput(inputs:PreparedScript['inputs'],count:number|undefined) {
  if(count===undefined)return
  let key='@pine/calc_bars_count'
  while(inputs.some(input=>input.key===key))key='@'+key
  inputs.push({key,title:'計算根數',group:'計算',type:'int',defval:count,min:0})
  return key
}

type TimedBar=OHLCV & {forming?:boolean;firstTrade?:number;syntheticIndex?:number}
function compareBarKey(a:TimedBar,b:TimedBar) {
  return a.time-b.time || (a.firstTrade??-1)-(b.firstTrade??-1) || (a.syntheticIndex??-1)-(b.syntheticIndex??-1)
}

export function calculationWindow() {
  let first:TimedBar|undefined
  let initialLast:TimedBar|undefined
  let applied=0
  function boundaryIndex(source:TimedBar[],boundary:TimedBar,after=false) {
    let lo=0,hi=source.length
    while(lo<hi){
      const mid=(lo+hi)>>>1
      const order=compareBarKey(source[mid],boundary)
      if(order<0 || after && order===0)lo=mid+1
      else hi=mid
    }
    return lo
  }
  return {
    reset(){first=undefined;initialLast=undefined;applied=0},
    bars(source:TimedBar[],count:number){
      if(!count || !source.length)return source
      // A shared request can widen historical calculations after the first
      // pass. New live bars still extend the original window on its right.
      if(!first || count>applied){
        const end=initialLast?boundaryIndex(source,initialLast,true):source.length
        initialLast??=source.at(-1)
        first=source[Math.max(0,end-count)]
        applied=count
      }
      const lo=boundaryIndex(source,first)
      return lo?source.slice(lo):source
    },
  }
}
