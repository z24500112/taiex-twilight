export type Operand={field?:string;value?:number|string|boolean;period?:number;lag?:number;window?:number;aggregate?:string}
export type Condition={op:string;children?:Condition[];left?:Operand;right?:Operand;upper?:number;window?:number;count?:number;_key?:string;shortcut?:'boll_horn'}
export const comparison:Record<string,string>={gt:'大於',gte:'大於等於',lt:'小於',lte:'小於等於',eq:'等於',neq:'不等於',between:'介於',cross_up:'向上交叉',cross_down:'向下交叉'}
export const groups:Record<string,string>={and:'全部符合 AND',or:'任一符合 OR',not:'不符合 NOT',consecutive:'連續成立',count:'期間成立次數'}
let serial=0
export const fresh=():Condition=>({_key:`condition-${++serial}`,op:'gt',left:{field:'close'},right:{field:'sma',period:20}})
export function keyed(c:Condition):Condition{return {...c,_key:c._key||`condition-${++serial}`,children:c.children?.map(keyed)}}
export function groupRoot(c:Condition):Condition{return keyed(c.op==='and'||c.op==='or'?c:{op:'and',children:[c]})}
export const hornFields=['boll_bull_horn','boll_bear_horn'] as const
type HornField=typeof hornFields[number]
export function hornShortcut(root:Condition):Condition|undefined {
 if(root.shortcut==='boll_horn' && root.op==='eq' && root.right?.value===true && hornFields.some(field=>field===root.left?.field))return root
 for(const child of root.children||[]){
  const match=hornShortcut(child)
  if(match)return match
 }
}
export function applyHornShortcut(root:Condition,field:HornField,prefilled:boolean):Condition {
 const previous=hornShortcut(root)
 if(previous?.left?.field===field)return root
 const horn=keyed({op:'eq',shortcut:'boll_horn',left:{field},right:{value:true},_key:previous?._key})
 if(prefilled || (!root.children?.length && (root.op==='and' || root.op==='or')))return groupRoot(horn)
 if(previous){
  const replace=(node:Condition):Condition=>{
   if(node===previous)return horn
   return node.children?{...node,children:node.children.map(replace)}:node
  }
  return replace(root)
 }
 if(root.op==='and')return {...root,children:[...(root.children||[]),horn]}
 return {...keyed({op:'and'}),children:[root,horn]}
}
// 外投本比前 N 名：外資＋投信近 1／5／10／20 日買超占股本在全部上市、上櫃股票中的名次。
export const foreignTrustPeriods=[1,5,10,20] as const
export const foreignTrustTop=15
const foreignTrustRank=(period:number)=>`foreign_trust_rank${period}`
// A period's condition is recognised by its form, so it stays the button's
// after the user changes how many places it keeps.
const foreignTrustCondition=(c:Condition,period:number)=>c.op==='lte'&&c.left?.field===foreignTrustRank(period)&&!c.left.lag&&!c.left.aggregate&&typeof c.right?.value==='number'
export function foreignTrustShortcuts(root:Condition):number[]{
 const own=root.op==='and'?root.children||[]:[root]
 return foreignTrustPeriods.filter(period=>own.some(c=>foreignTrustCondition(c,period)))
}
// Adds the period's 前 15 名 condition to the conditions that all must hold,
// or removes it when it is there; an untouched new template starts over with it.
export function toggleForeignTrustShortcut(root:Condition,period:number,prefilled:boolean):Condition{
 const item=keyed({op:'lte',left:{field:foreignTrustRank(period)},right:{value:foreignTrustTop}})
 if(prefilled||(!root.children?.length&&(root.op==='and'||root.op==='or')))return groupRoot(item)
 if(root.op!=='and')return foreignTrustCondition(root,period)?keyed({op:'and',children:[]}):{...keyed({op:'and'}),children:[root,item]}
 const children=root.children||[]
 return children.some(c=>foreignTrustCondition(c,period))?{...root,children:children.filter(c=>!foreignTrustCondition(c,period))}:{...root,children:[...children,item]}
}
export function clean(c:Condition):Condition{const {_key,children,...rest}=c;return {...rest,...(c.children?{children:c.children.map(clean)}:{})}}
export function changeGroup(c:Condition,op:string):Condition{
 if(c.op===op)return c
 if((op==='and'||op==='or')&&(c.op==='and'||c.op==='or'))return {...c,op}
 return keyed({op,children:[c],...(['count','consecutive'].includes(op)?{window:5,count:3}:{})})
}
type Field={id:string;name:string;unit:string;disabled?:boolean}
export function operandText(o:Operand,fields:Field[],unit?:string):string{if(!o.field)return typeof o.value==='number'&&unit==='小數比例'?`${Number((o.value*100).toPrecision(12))}%`:typeof o.value==='number'&&unit==='名'?`第 ${o.value} 名`:String(o.value??'—');let v=fields.find(f=>f.id===o.field)?.name||o.field;if(o.period)v+=`(${o.period})`;if(o.lag)v=`前${o.lag}期 ${v}`;if(o.aggregate)v=`最近${o.window||1}根${({sum:'合計',mean:'平均',min:'最低',max:'最高'} as Record<string,string>)[o.aggregate]} ${v}`;return v}
export function describe(c:Condition,fields:Field[]):string{if(groups[c.op])return `${groups[c.op]}${c.window?`(${c.window}根)`:''}（${(c.children||[]).map(x=>describe(x,fields)).join(c.op==='or'?' 或 ':' 且 ')}）`;const unit=fields.find(f=>f.id===c.left?.field)?.unit;return `${operandText(c.left||{},fields)} ${comparison[c.op]} ${operandText(c.right||{},fields,unit)}${c.op==='between'?`～${operandText({value:c.upper},fields,unit)}`:''}`}
export function conditionError(c:Condition,fields:Field[],depth=0):string{
 if(depth===0){let nodes=0;const visit=(x:Condition)=>{nodes++;x.children?.forEach(visit)};visit(c);if(nodes>100)return '條件最多 100 節點'}
 if(depth>8)return '條件最多 8 層'
 if(groups[c.op]){if(!c.children?.length)return '請新增至少一條條件';if(c.children.length>20)return '群組最多 20 項';if(['count','consecutive'].includes(c.op)&&(!c.window||c.window<1||c.window>1250|| (c.op==='count'&&((c.count??0)<0||(c.count??0)>c.window))))return '請檢查期間與成立次數';return c.children.map(x=>conditionError(x,fields,depth+1)).find(Boolean)||''}
 const type=(o?:Operand)=>o?.field?(fields.find(f=>f.id===o.field)?.unit==='布林值'?'boolean':fields.find(f=>f.id===o.field)?.unit==='分類'?'string':'number'):typeof o?.value
 for(const o of [c.left,c.right]){if(!o||(!o.field&&o.value===undefined))return '請填寫比較值';if(o.field&&!fields.some(f=>f.id===o.field))return '未知欄位';if(fields.find(f=>f.id===o.field)?.disabled)return '此欄位不適用目前股票範圍';if(o.aggregate&&(!o.window||o.window<1))return '請填寫運算根數'}
 if(type(c.left)!==type(c.right))return '兩側資料型別不相容'
 if(c.left?.field&&c.right?.field&&fields.find(f=>f.id===c.left?.field)?.unit!==fields.find(f=>f.id===c.right?.field)?.unit)return '比較欄位的單位不同，請選擇相同單位'
 if(type(c.left)!=='number'&&!['eq','neq'].includes(c.op))return '文字與是／否僅支援等於或不等於'
 if(c.op==='between'&&(c.upper==null||c.upper<Number(c.right?.value)))return '上限須大於或等於下限'
 return ''
}

export function formatConditionValue(value:unknown,unit?:string):string {
 if(value==null)return '—'
 if(typeof value==='boolean')return value?'是':'否'
 if(typeof value!=='number')return String(value)
 if(unit==='小數比例')return `${(value*100).toLocaleString('zh-TW',{minimumFractionDigits:2,maximumFractionDigits:2})}%`
 if(unit==='名')return `第 ${value.toLocaleString('zh-TW')} 名`
 return value.toLocaleString('zh-TW',{maximumFractionDigits:unit==='張'?3:2})+(unit==='張'?' 張':unit==='百分點'?' 百分點':'')
}

export function fieldAvailabilityText(field:{availability?:string;screen_only?:boolean}|undefined,administrator=false):string|undefined {
 if(!administrator&&field?.screen_only)return '僅適用快速選股，不能用於交易策略；統計週與週增減依選取日期對齊。'
 return field?.availability
}

export function fieldEvidenceText(info:Record<string,any>,administrator=false):string {
 if(info.algorithm==='chart-volume-inclusive-v1')return `成交量計算 ${info.from?`${info.from}～`:''}${info.date} · 含當根近${info.period}根${info.reason?` · ${info.reason}`:''}`
 if(info.stat_date)return `採用統計週 ${info.stat_date}${info.previous_stat_date?` · 比較週 ${info.previous_stat_date}`:''}${administrator?` · ${info.note||'歷史發布時間未驗證'}`:''}`
 const whole=info.rounding==='daily_lots'
 return `籌碼截止 ${info.date} · 近 ${info.period} 個交易日${whole?` · 整張累計${info.from?` · ${info.from}～${info.date}`:''}${info.ranking?' · 區間前15名重新排名':''}`:''}${info.shares_date?` · 股數生效 ${info.shares_date}`:''}${whole&&info.issued_shares!=null?` · 分母 ${Number(info.issued_shares).toLocaleString('zh-TW',{maximumFractionDigits:3})} 股`:''}`
}
