// 規則組合 (策略優化模組): a condition set taken apart into rules of five
// kinds, as research.SplitSet does, and the combinations of them.
import {clean, describe, type Condition} from './conditions.ts'

export type RuleKind = 'entry'|'exit'|'stop'|'hold'|'add'
export const ruleKinds:{kind:RuleKind;label:string;none:string}[] = [
  {kind:'entry',label:'進場',none:''},{kind:'exit',label:'出場',none:''},{kind:'stop',label:'停損',none:'沿用共用停損'},
  {kind:'hold',label:'續抱',none:'關閉'},{kind:'add',label:'加碼',none:'關閉'},
]
export const kindLabel = (kind:RuleKind) => ruleKinds.find(k=>k.kind===kind)!.label
export type RuleBody = {condition?:Condition;hold_days?:number;take_profit?:number;take_profit_if?:Condition;stop_loss?:number;add_ratio?:number;max_adds?:number}
export type StrategyRule = {id:number;kind:RuleKind;name:string;version:number;version_id:number;rule:RuleBody;used:number}
export type ComboRuleRef = {rule_id:number;name:string;version_id:number;version:number;rule:RuleBody;latest_id:number;latest:number}
export type Combo = {id:number;name:string;enabled:boolean;rules:Partial<Record<RuleKind,ComboRuleRef>>}
export type Chosen = Partial<Record<RuleKind,number>>

type Set_ = Record<string,any>
/** A set's rules. A kind it has nothing of is left out. */
export function splitSet(set:Set_):Partial<Record<RuleKind,RuleBody>>{
  const part=(own:Record<string,any>):RuleBody=>Object.fromEntries(Object.entries(own).filter(([,v])=>v!=null).map(([k,v])=>[k,k==='condition'||k==='take_profit_if'?clean(v):v]))
  const out:Partial<Record<RuleKind,RuleBody>>={entry:part({condition:set.entry}),exit:part({condition:set.exit,hold_days:set.hold_days,take_profit:set.take_profit,take_profit_if:set.take_profit_if})}
  if(set.stop_loss!=null||set.stop_loss_if)out.stop=part({condition:set.stop_loss_if,stop_loss:set.stop_loss})
  if(set.hold_if)out.hold=part({condition:set.hold_if})
  if(set.add_if)out.add=part({condition:set.add_if,add_ratio:set.add_ratio,max_adds:set.max_adds})
  return out
}
/** The same text for the same rule, however its keys are ordered. */
export function sameKey(v:unknown):string{
  if(Array.isArray(v))return '['+v.map(sameKey).join(',')+']'
  if(v&&typeof v==='object')return '{'+Object.entries(v).filter(([,x])=>x!==undefined&&!(x&&typeof x==='object'&&!Array.isArray(x)&&!Object.keys(x).length))
    .sort(([a],[b])=>a<b?-1:1).map(([k,x])=>JSON.stringify(k)+':'+sameKey(x)).join(',')+'}'
  return JSON.stringify(v)??'null'
}

const percent = (v:number) => Number((v*100).toPrecision(12))+'%'
/** What a rule says, in a line. */
export function ruleText(kind:RuleKind,r:RuleBody,fields:any[]):string{
  const condition=r.condition?describe(r.condition,fields):''
  return [
    kind==='stop'&&r.stop_loss!=null&&(r.stop_loss?`虧損達 ${percent(r.stop_loss)}`:'不停損'),
    condition,
    r.take_profit!=null&&(r.take_profit?`停利 ${percent(r.take_profit)}`:'不停利'),
    r.take_profit_if&&`停利條件：${describe(r.take_profit_if,fields)}`,
    r.hold_days!=null&&`持有 ${r.hold_days} 日`,
    kind==='add'&&`每次 ${percent(r.add_ratio??.5)}、最多 ${r.max_adds??2} 次`,
  ].filter(Boolean).join('；')
}

/** Every combination of the rules chosen of each kind, one of each; 0 goes
 * without the kind. In the order of the kinds, the last changing fastest. */
export function expand(chosen:Record<RuleKind,number[]>):Chosen[]{
  return ruleKinds.reduce<Chosen[]>((list,{kind})=>{
    const picks=chosen[kind].length?chosen[kind]:[0]
    return list.flatMap(c=>picks.map(v=>v?{...c,[kind]:v}:c))
  },[{}]).filter(c=>c.entry&&c.exit)
}
/** Combinations are the same when they have the same rules, by rule id. */
export const chosenKey = (c:Chosen) => ruleKinds.map(({kind})=>c[kind]||0).join('-')
/** A name from the rules' own, within the 40 characters a name may have. */
export function comboName(c:Chosen,rules:Pick<StrategyRule,'id'|'name'>[]):string{
  const name=ruleKinds.map(({kind})=>rules.find(r=>r.id===c[kind])?.name).filter(Boolean).join('＋')
  return name.length>40?name.slice(0,39)+'…':name
}
/** The rules a card no longer has at their latest versions. */
/** A combination's result, with the rules it was made of. */
export type ComboResult = {state:string;performance?:{total_return:number;win_rate:number|null;max_drawdown:number}|null;combo?:{rules?:{kind:RuleKind;name:string;version:number}[]}|null}
export type RuleAverage = {key:string;name:string;count:number;won:number;total:number;win:number|null;drawdown:number}
/** What each rule gave on average of the finished combinations that use it,
 * the best first; of a kind they all have in common there is nothing to say. */
export function ruleAverages(items:ComboResult[]):{kind:RuleKind;rules:RuleAverage[]}[]{
  const ended=items.filter(i=>i.state==='completed'&&i.performance)
  return ruleKinds.flatMap(({kind,none})=>{
    const by=new Map<string,ComboResult[]>()
    for(const i of ended){const r=i.combo?.rules?.find(r=>r.kind===kind),name=r?r.name+(r.version>1?`（第 ${r.version} 版）`:''):none||'—';by.set(name,[...by.get(name)||[],i])}
    if(by.size<2)return []
    const mean=(v:number[])=>v.reduce((a,b)=>a+b,0)/v.length
    const rules=[...by].map(([name,of])=>{const wins=of.map(i=>i.performance!.win_rate).filter((v):v is number=>v!=null)
      return {key:name,name,count:of.length,won:of.filter(i=>i.performance!.total_return>0).length,total:mean(of.map(i=>i.performance!.total_return)),win:wins.length?mean(wins):null,drawdown:mean(of.map(i=>i.performance!.max_drawdown))}})
    return [{kind,rules:rules.sort((a,b)=>b.total-a.total)}]
  })
}
export const outdated = (c:Combo) => ruleKinds.filter(({kind})=>c.rules[kind]&&c.rules[kind]!.version<c.rules[kind]!.latest).map(({kind})=>kind)
