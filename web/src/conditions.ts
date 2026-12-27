export type Operand={field?:string;value?:number|string|boolean;period?:number;lag?:number;window?:number;aggregate?:string;at?:string}
// 盤中價 fields take a time: 'latest' (最新) or HH:MM, 09:01–13:30.
export const intradayTimes=['09:05','09:15','09:30','10:00','10:30','11:00','12:00','13:00','13:25']
export const intradayTimeText=(at?:string)=>at==='latest'?'最新':at||'—'
export const validIntradayTime=(at?:string)=>at==='latest'||(!!at&&/^(09:(0[1-9]|[1-5]\d)|1[0-2]:[0-5]\d|13:([0-2]\d|30))$/.test(at))
// A strategy judges a 盤中價 condition at its time and fills the next minute:
// 「最新」 and the close are not times it can trade after (research-v19).
export function strategyIntradayError(c:Condition|undefined,fields:{id?:string;intraday?:boolean}[]):string{if(!c)return '';for(const o of [c.left,c.right])if(o?.field&&fields.find(f=>f.id===o.field)?.intraday&&(o.at==='latest'||(o.at||'')>'13:25'))return '策略的盤中價須選 09:01～13:25 的時間點，在下一分鐘成交';for(const x of c.children||[]){const e=strategyIntradayError(x,fields);if(e)return e}return ''}
// Whether a condition reads a 盤中價 field anywhere.
export function usesIntraday(c:Condition|undefined,fields:{id?:string;intraday?:boolean}[]):boolean{if(!c)return false;return [c.left,c.right].some(o=>!!o?.field&&!!fields.find(f=>f.id===o.field)?.intraday)||(c.children||[]).some(x=>usesIntraday(x,fields))}
// What a member's Pine script writes on the day's candle, looked through for
// phrases (快速選股 only): the script by the hash the server keeps it under.
export type TextRule={script:string;name:string;match:'any'|'all'|'none'|'drawn';phrases:string[]}
export const scriptTextOp='pine_text'
export const textMatches:Record<TextRule['match'],string>={any:'出現任一個',all:'全部都出現',none:'都沒有出現',drawn:'有任何文字'}
export type Condition={op:string;text?:TextRule;children?:Condition[];left?:Operand;right?:Operand;upper?:number;window?:number;count?:number;_key?:string;shortcut?:'boll_horn'}
export const comparison:Record<string,string>={gt:'大於',gte:'大於等於',lt:'小於',lte:'小於等於',eq:'等於',neq:'不等於',between:'介於',cross_up:'向上交叉',cross_down:'向下交叉'}
export const groups:Record<string,string>={and:'全部符合 AND',or:'任一符合 OR',not:'不符合 NOT',consecutive:'連續成立',count:'期間成立次數'}
let serial=0
export const fresh=():Condition=>({_key:`condition-${++serial}`,op:'gt',left:{field:'close'},right:{field:'sma',period:20}})
export const freshText=():Condition=>({_key:`condition-${++serial}`,op:scriptTextOp,text:{script:'',name:'',match:'any',phrases:[]}})
/** The conditions that read a script, anywhere in the tree. */
export function textRules(c:Condition|undefined):TextRule[]{return !c?[]:[...(c.op===scriptTextOp&&c.text?[c.text]:[]),...(c.children||[]).flatMap(textRules)]}
export const describeText=(t:TextRule|undefined):string=>`腳本「${t?.name||'未選擇'}」的文字${textMatches[t?.match||'any']}${t?.match==='drawn'?'':`：${t?.phrases.join('、')||'—'}`}`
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
// 所屬產業資金流入前 N 名：資金流向頁近 5 天合計，股票所屬產業在全部產業中的名次。
export const industryTop=5
const industryShortcuts=[
 {id:'industry_share_top5',field:'industry_share5_rank',label:`所屬產業資金流入前${industryTop}`,description:`股票所屬產業近 5 日的成交占比，比更早 20 日的平均增加最多的前 ${industryTop} 個產業；和「資金流向」頁的排行相同`},
 {id:'industry_inst_top5',field:'industry_inst5_rank',label:`所屬產業法人買超前${industryTop}`,description:`股票所屬產業近 5 日外資、投信、自營商合計買超金額（估算）最多的前 ${industryTop} 個產業`},
 {id:'industry_broker_top5',field:'industry_broker5_rank',label:`所屬產業主力買超前${industryTop}`,description:`股票所屬產業近 5 日主力（前 15 大分點）合計買超金額（估算）最多的前 ${industryTop} 個產業`},
]
// A 前 N 名 condition is recognised by its form, so it stays the button's
// after the user changes how many places it keeps.
const rankCondition=(c:Condition,field:string)=>c.op==='lte'&&c.left?.field===field&&!c.left.lag&&!c.left.aggregate&&typeof c.right?.value==='number'
const hasRank=(root:Condition,field:string)=>(root.op==='and'?root.children||[]:[root]).some(c=>rankCondition(c,field))
export function foreignTrustShortcuts(root:Condition):number[]{
 return foreignTrustPeriods.filter(period=>hasRank(root,foreignTrustRank(period)))
}
// Adds the field's 前 N 名 condition to the conditions that all must hold,
// or removes it when it is there; an untouched new template starts over with it.
function toggleRank(root:Condition,field:string,top:number,prefilled:boolean):Condition{
 const item=keyed({op:'lte',left:{field},right:{value:top}})
 if(prefilled||(!root.children?.length&&(root.op==='and'||root.op==='or')))return groupRoot(item)
 if(root.op!=='and')return rankCondition(root,field)?keyed({op:'and',children:[]}):{...keyed({op:'and'}),children:[root,item]}
 const children=root.children||[]
 return children.some(c=>rankCondition(c,field))?{...root,children:children.filter(c=>!rankCondition(c,field))}:{...root,children:[...children,item]}
}
export const toggleForeignTrustShortcut=(root:Condition,period:number,prefilled:boolean):Condition=>toggleRank(root,foreignTrustRank(period),foreignTrustTop,prefilled)
// The horn condition a shortcut added leaves the tree; the other conditions stay.
function removeHornShortcut(root:Condition):Condition{
 const target=hornShortcut(root)
 if(!target)return root
 if(root===target)return keyed({op:'and',children:[]})
 const strip=(node:Condition):Condition=>node.children?{...node,children:node.children.filter(c=>c!==target).map(strip)}:node
 return strip(root)
}
// 快速套用：the ready-made conditions the picker offers, by group. Items that
// share a choice exclude each other (a stock is judged on one horn at a time).
export type QuickShortcut={id:string;group:string;label:string;description:string;fields:string[];choice?:string}
export const quickShortcuts:QuickShortcut[]=[
 {id:'boll_bull_horn',group:'技術面',label:'布林多喇叭',description:'日 K 布林 20 期／2 倍標準差：前一根帶寬排名在最低 20% 內，當根收盤達到上升的上軌',fields:['boll_bull_horn'],choice:'boll_horn'},
 {id:'boll_bear_horn',group:'技術面',label:'布林空喇叭',description:'日 K 布林 20 期／2 倍標準差：前一根帶寬排名在最低 20% 內，當根收盤達到下降的下軌',fields:['boll_bear_horn'],choice:'boll_horn'},
 ...foreignTrustPeriods.map(period=>({id:`foreign_trust_top${period}`,group:'籌碼面',label:`${period}日外投本比前${foreignTrustTop}`,
  description:`外資＋投信近 ${period} 日買超張數 ÷ 發行張數，在全部上市、上櫃股票中排名前 ${foreignTrustTop}；套用後名次可在條件裡改成 100 等`,fields:[`foreign_trust_rank${period}`]})),
 ...industryShortcuts.map(({id,field,label,description})=>({id,group:'產業面',label,description,fields:[field]})),
]
const foreignTrustShortcutID=(period:number)=>`foreign_trust_top${period}`
// The picker's items the conditions hold now.
export function appliedShortcuts(root:Condition):string[]{
 const horn=hornShortcut(root)?.left?.field,periods=foreignTrustShortcuts(root)
 return quickShortcuts.map(item=>item.id).filter(id=>id===horn||periods.some(period=>foreignTrustShortcutID(period)===id)||industryShortcuts.some(item=>item.id===id&&hasRank(root,item.field)))
}
// Brings the conditions to the picked items: adds what is newly picked and
// removes what is no longer. An untouched new template starts over with the
// first item added. added and removed list the 外投本比 periods that changed,
// for the result order.
export function applyShortcuts(root:Condition,wanted:string[],prefilled:boolean):{condition:Condition;added:number[];removed:number[]}{
 let condition=root,untouched=prefilled
 const had=hornShortcut(root)?.left?.field,horn=hornFields.find(field=>wanted.includes(field))
 if(horn&&horn!==had){condition=applyHornShortcut(condition,horn,untouched);untouched=false}
 else if(!horn&&had)condition=removeHornShortcut(condition)
 const before=foreignTrustShortcuts(root),added:number[]=[],removed:number[]=[]
 for(const period of foreignTrustPeriods){
  const want=wanted.includes(foreignTrustShortcutID(period))
  if(want===before.includes(period))continue
  condition=toggleForeignTrustShortcut(condition,period,untouched&&want)
  if(want){added.push(period);untouched=false}else removed.push(period)
 }
 for(const item of industryShortcuts){
  const want=wanted.includes(item.id)
  if(want===hasRank(root,item.field))continue
  condition=toggleRank(condition,item.field,industryTop,untouched&&want)
  if(want)untouched=false
 }
 return {condition,added,removed}
}
// Moving a condition block: a block is named by its path from the root (the
// index of each child on the way down); a place is a group that takes any
// number of conditions (AND / OR) and an index among its children.
export type ConditionPath=number[]
export type ConditionPlace={parent:ConditionPath;index:number}
const maxDepth=8,maxChildren=20
export const conditionAt=(root:Condition,path:ConditionPath):Condition|undefined=>path.reduce<Condition|undefined>((node,i)=>node?.children?.[i],root)
const isList=(c?:Condition)=>c?.op==='and'||c?.op==='or'
const height=(c:Condition):number=>c.children?.length?1+Math.max(...c.children.map(height)):0
const within=(path:ConditionPath,ancestor:ConditionPath)=>path.length>=ancestor.length&&ancestor.every((v,i)=>path[i]===v)
// Why a block cannot go to a place; '' when it can. Where it already is counts as no place.
export function dropProblem(root:Condition,from:ConditionPath,to:ConditionPlace):string{
 const node=conditionAt(root,from),target=conditionAt(root,to.parent)
 if(!from.length||!node||!target)return '不能移動'
 if(!isList(target))return '只能放進「全部符合」或「任一符合」的群組'
 if(within(to.parent,from))return '不能放進自己裡面'
 const same=to.parent.length===from.length-1&&within(from,to.parent),own=from.at(-1)!
 if(same&&(to.index===own||to.index===own+1))return '已在這個位置'
 if(to.index<0||to.index>(target.children?.length||0))return '不能移動'
 if(!same&&(target.children?.length||0)>=maxChildren)return `群組最多 ${maxChildren} 項`
 if(to.parent.length+1+height(node)>maxDepth)return `條件最多 ${maxDepth} 層`
 return ''
}
// Moves the block to the place. A group the move leaves without conditions is
// taken out with it (the root stays). Returns the new root and where the block
// is now; the same root when the move is not possible.
export function moveCondition(root:Condition,from:ConditionPath,to:ConditionPlace):{root:Condition;path:ConditionPath}{
 if(dropProblem(root,from,to))return {root,path:from}
 const node=conditionAt(root,from)!,target=conditionAt(root,to.parent)!,moved={...node}
 // Only the groups on the way to the place are rebuilt: the block itself keeps
 // its identity, by which it is then taken out of where it was.
 const insert=(c:Condition):Condition=>{
  if(c===target)return {...c,children:[...(c.children||[]).slice(0,to.index),moved,...(c.children||[]).slice(to.index)]}
  if(!c.children)return c
  const children=c.children.map(insert)
  return children.some((child,i)=>child!==c.children![i])?{...c,children}:c
 }
 // Taking the original out: a group emptied by it goes too.
 const remove=(c:Condition):Condition|null=>{
  if(!c.children||c===moved)return c
  const had=c.children.length,children=c.children.filter(child=>child!==node).map(remove).filter((child):child is Condition=>!!child)
  if(children.length===had&&children.every((child,i)=>child===c.children![i]))return c
  return children.length?{...c,children}:null
 }
 const next=remove(insert(root))||{...root,children:[]}
 const find=(c:Condition,path:ConditionPath):ConditionPath|null=>{
  if(c===moved)return path
  for(const [i,child] of (c.children||[]).entries()){const found=find(child,[...path,i]);if(found)return found}
  return null
 }
 return {root:next,path:find(next,[])||from}
}
// The places a block can go to, in reading order, with the block's own place
// between them: the keyboard moves it to the one before or after.
export function neighbourPlace(root:Condition,from:ConditionPath,direction:-1|1):ConditionPlace|null{
 const places:(ConditionPlace|'here')[]=[]
 const walk=(c:Condition,path:ConditionPath)=>{
  const list=isList(c)
  for(const [i,child] of (c.children||[]).entries()){
   if(list)places.push({parent:path,index:i})
   if(path.length===from.length-1&&within(from,path)&&i===from.at(-1))places.push('here')
   else walk(child,[...path,i])
  }
  if(list)places.push({parent:path,index:c.children?.length||0})
 }
 walk(root,[])
 const here=places.indexOf('here')
 for(let i=here+direction;i>=0&&i<places.length;i+=direction){
  const place=places[i]
  if(place!=='here'&&!dropProblem(root,from,place))return place
 }
 return null
}
export function clean(c:Condition):Condition{const {_key,children,...rest}=c;return {...rest,...(c.children?{children:c.children.map(clean)}:{})}}
export function changeGroup(c:Condition,op:string):Condition{
 if(c.op===op)return c
 if((op==='and'||op==='or')&&(c.op==='and'||c.op==='or'))return {...c,op}
 return keyed({op,children:[c],...(['count','consecutive'].includes(op)?{window:5,count:3}:{})})
}
type Field={id:string;name:string;unit:string;disabled?:boolean;intraday?:boolean}
export function operandText(o:Operand,fields:Field[],unit?:string):string{if(!o.field)return typeof o.value==='number'&&unit==='小數比例'?`${Number((o.value*100).toPrecision(12))}%`:typeof o.value==='number'&&unit==='名'?`第 ${o.value} 名`:typeof o.value==='boolean'?(o.value?'是':'否'):String(o.value??'—');let v=fields.find(f=>f.id===o.field)?.name||o.field;if(o.at)v+=`（${intradayTimeText(o.at)}）`;if(o.period)v+=`(${o.period})`;if(o.lag)v=`前${o.lag}期 ${v}`;if(o.aggregate)v=`最近${o.window||1}根${({sum:'合計',mean:'平均',min:'最低',max:'最高'} as Record<string,string>)[o.aggregate]} ${v}`;return v}
export function describe(c:Condition,fields:Field[]):string{if(c.op===scriptTextOp)return describeText(c.text);if(groups[c.op])return `${groups[c.op]}${c.window?`(${c.window}根)`:''}（${(c.children||[]).map(x=>describe(x,fields)).join(c.op==='or'?' 或 ':' 且 ')}）`;const unit=fields.find(f=>f.id===c.left?.field)?.unit;return `${operandText(c.left||{},fields)} ${comparison[c.op]} ${operandText(c.right||{},fields,unit)}${c.op==='between'?`～${operandText({value:c.upper},fields,unit)}`:''}`}
export function conditionError(c:Condition,fields:Field[],depth=0):string{
 if(depth===0){let nodes=0;const visit=(x:Condition)=>{nodes++;x.children?.forEach(visit)};visit(c);if(nodes>100)return '條件最多 100 節點'}
 if(depth>8)return '條件最多 8 層'
 if(depth===0&&new Set(textRules(c).map(t=>t.script).filter(Boolean)).size>3)return '一次選股最多使用 3 份不同的腳本'
 if(c.op===scriptTextOp)return !c.text?.script?'請選擇 Pine 腳本':c.text.match!=='drawn'&&!c.text.phrases.length?'請至少勾選一個要找的文字，或改成「有任何文字」':''
 if(groups[c.op]){if(!c.children?.length)return '請新增至少一條條件';if(c.children.length>20)return '群組最多 20 項';if(['count','consecutive'].includes(c.op)&&textRules(c).length)return '腳本文字只計算分析日當天，不能放進連續成立或期間成立次數';if(['count','consecutive'].includes(c.op)&&(!c.window||c.window<1||c.window>1250|| (c.op==='count'&&((c.count??0)<0||(c.count??0)>c.window))))return '請檢查期間與成立次數';return c.children.map(x=>conditionError(x,fields,depth+1)).find(Boolean)||''}
 const type=(o?:Operand)=>o?.field?(fields.find(f=>f.id===o.field)?.unit==='布林值'?'boolean':fields.find(f=>f.id===o.field)?.unit==='分類'?'string':'number'):typeof o?.value
 for(const o of [c.left,c.right]){if(!o||(!o.field&&o.value===undefined))return '請填寫比較值';if(o.field&&!fields.some(f=>f.id===o.field))return '未知欄位';if(fields.find(f=>f.id===o.field)?.disabled)return '此欄位不適用目前股票範圍';if(o.aggregate&&(!o.window||o.window<1))return '請填寫運算根數';if(o.field&&fields.find(f=>f.id===o.field)?.intraday){if(!validIntradayTime(o.at))return '盤中價的時間點須為「最新」或 09:01～13:30';if(o.lag||o.aggregate)return '盤中價只取當天到該時間的值，不能往前取值或做期間統計';if(c.op==='cross_up'||c.op==='cross_down')return '盤中價不能做交叉判斷'}}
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
 return value.toLocaleString('zh-TW',{maximumFractionDigits:unit==='張'?3:2})+(unit==='張'?' 張':unit==='百分點'?' 百分點':unit==='億元'?' 億元':'')
}

export function fieldAvailabilityText(field:{availability?:string;screen_only?:boolean}|undefined,administrator=false):string|undefined {
 if(!administrator&&field?.screen_only&&/未驗證/.test(field.availability??''))return '僅適用快速選股，不能用於交易策略；統計週與週增減依選取日期對齊。'
 return field?.availability
}

export function fieldEvidenceText(info:Record<string,any>,administrator=false):string {
 if(info.algorithm==='chart-volume-inclusive-v1')return `成交量計算 ${info.from?`${info.from}～`:''}${info.date} · 含當根近${info.period}根${info.reason?` · ${info.reason}`:''}`
 if(/^valuation-days-/.test(info.algorithm??''))return `估值日 ${info.date}${info.reason?` · ${info.reason}`:' · 個股頁「估值」同一套算法'}`
 if(/^industry-flow-/.test(info.algorithm??''))return `${info.note?`所屬產業：${info.note} · `:''}截至 ${info.date}${info.reason?` · ${info.reason}`:' · 和「資金流向」頁近 5 天合計相同'}`
 if(info.stat_date)return `採用統計週 ${info.stat_date}${info.previous_stat_date?` · 比較週 ${info.previous_stat_date}`:''}${administrator?` · ${info.note||'歷史發布時間未驗證'}`:''}`
 const whole=info.rounding==='daily_lots'
 return `籌碼截止 ${info.date} · 近 ${info.period} 個交易日${whole?` · 整張累計${info.from?` · ${info.from}～${info.date}`:''}${info.ranking?' · 區間前15名重新排名':''}`:''}${info.shares_date?` · 股數生效 ${info.shares_date}`:''}${whole&&info.issued_shares!=null?` · 分母 ${Number(info.issued_shares).toLocaleString('zh-TW',{maximumFractionDigits:3})} 股`:''}`
}
