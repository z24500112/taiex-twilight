import {useMemo,useState} from 'react'
import {usePhone} from '../phone'
import {PhoneAbout} from './PhoneList'
import {post,type Row} from '../api'
import {clean,describe,type Condition} from '../conditions'
import {kindLabels,type NotifyKind,type NotifyRule} from '../notifications'
import {ruleTemplates,templateDraft,templateGroups,type RuleTemplate,type TemplateGroup} from '../notify-templates'
import {useResource} from './DataHooks'

/** 範本規則 (user, 2026-12-23): ready rules by kind, each taken over with one
 *  click, or opened in the editor first. `channels` are the kinds the member
 *  has set up; without one the page says a rule reaches nobody yet. */
export function NotifyTemplates({rules,limits,fields,channels,onSaved,onEdit,onOpen,onMethods,notify}:{rules:NotifyRule[];limits:{rules:number;enabled:number};fields:Row[]
  channels:NotifyKind[]|null;onSaved:()=>Promise<unknown>;onEdit:(t:RuleTemplate)=>void;onOpen:(rule:NotifyRule)=>void;onMethods:()=>void;notify:(text:string)=>void}) {
  // All of them are a dozen screens of a phone: the first ones, until asked.
  const phone=usePhone(),[more,setMore]=useState(false)
  const [group,setGroup]=useState<TemplateGroup|''>(''),[busy,setBusy]=useState(''),[error,setError]=useState('')
  // How many stocks the member watches: a rule for them needs some.
  const [watched]=useWatched()
  const taken=useMemo(()=>new Map(rules.map(r=>[JSON.stringify(plain(r.definition.condition)),r])),[rules])
  const ruleOf=(t:RuleTemplate)=>taken.get(JSON.stringify(plain(t.condition)))??rules.find(r=>r.name===t.name)
  const enabled=rules.filter(r=>r.enabled).length, full=rules.length>=limits.rules
  const list=ruleTemplates.filter(t=>!group||t.group===group).sort((a,b)=>Number(!!b.starter)-Number(!!a.starter))
  const apply=async(t:RuleTemplate)=>{
    setBusy(t.id);setError('')
    const on=enabled<limits.enabled
    try {
      const draft=templateDraft(t,channels??[])
      await post('/notify/rules',{...draft,enabled:on,definition:{...draft.definition,condition:clean(draft.definition.condition)}})
      await onSaved()
      notify(on?`已套用並啟用「${t.name}」`:`已建立「${t.name}」，但同時最多啟用 ${limits.enabled} 條，請先停用其他規則再啟用它`)
    } catch(e) {setError((e as Error).message)} finally {setBusy('')}
  }
  const short=!!phone&&!more&&list.length>8
  return <section className="panel notify-templates" aria-label="範本規則">
    <h2>選一個範本開始</h2>
    <PhoneAbout title="範本怎麼用"><p className="small-note">按「套用並啟用」就會在盤中每 5 分鐘掃描一次，新符合的股票合併成一則通知，同一檔一天只通知一次。之後隨時可以改條件、範圍與頻率。範本是常見的價量、籌碼與評價條件，用來幫你留意變化，不是投資建議。</p></PhoneAbout>
    {channels&&!channels.length&&<p className="notice notify-templates-reach" role="status">還沒有可以收通知的地方。<button type="button" className="link-button" onClick={onMethods}>先到「通知方式」啟用這個瀏覽器</button></p>}
    {error&&<p className="notice error" role="alert">{error}</p>}
    <div className="notify-template-groups" role="group" aria-label="範本分類">
      {[{id:'' as const,label:'全部'},...templateGroups].map(g=><button key={g.id} type="button" aria-pressed={group===g.id} className={group===g.id?'active':''} onClick={()=>setGroup(g.id)}>
        {g.label}<small>{g.id?ruleTemplates.filter(t=>t.group===g.id).length:ruleTemplates.length}</small></button>)}
    </div>
    <ul className="notify-template-list">
      {(short?list.slice(0,8):list).map(t=>{
        const rule=ruleOf(t)
        return <li key={t.id} data-template={t.id}>
          <div className="notify-template-head"><b>{t.name}</b>{t.starter&&<span className="badge completed">新手推薦</span>}</div>
          <p>{t.hint}</p>
          <p className="notify-template-facts"><span>{t.watch?`只看自選股${watched===null?'':`（${watched} 檔）`}`:'上市＋上櫃'}</span>{t.perDay&&<span>平均每天約 {t.perDay} 檔</span>}
            {t.start&&<span>{t.start}～{t.end}</span>}{!t.watch||watched!==0?null:<b className="notify-warn">先把股票加入自選股才會通知</b>}</p>
          <details><summary>條件內容</summary><p className="small-note">{describe(t.condition,fields as never)}</p></details>
          <div className="notify-template-actions">
            {rule?<><button type="button" onClick={()=>onOpen(rule)}>查看規則</button><span className={'badge '+(rule.enabled?'completed':'')}>{rule.enabled?'已啟用':'已建立，未啟用'}</span></>
              :<><button type="button" className="primary" disabled={!!busy||full} title={full?`每位會員最多 ${limits.rules} 條規則`:undefined} onClick={()=>void apply(t)}>{busy===t.id?'套用中…':'套用並啟用'}</button>
                <button type="button" disabled={!!busy||full} onClick={()=>onEdit(t)}>先調整</button></>}
          </div>
        </li>})}
    </ul>
    {short&&<button type="button" className="phone-wide" onClick={()=>setMore(true)}>看全部 {list.length} 組範本</button>}
    <p className="small-note">已啟用 {enabled}／{limits.enabled} 條{channels?.length?`；通知會送到${channels.map(k=>kindLabels[k]).join('、')}`:''}。每天檔數是 2026 年 12 月 9 日至 22 日收盤時符合的平均，實際會隨行情變動。</p>
  </section>
}

function useWatched():[number|null] {
  const list=useResource<{items:Row[]}>('/watchlists')
  return [list.data?new Set(list.data.items.map(w=>w.symbol)).size:null]
}

/** A condition without the editor's keys and with a lone group around one condition taken off. */
function plain(c:Condition):Condition {
  const out=clean(c)
  return (out.op==='and'||out.op==='or')&&out.children?.length===1?plain(out.children[0]):out
}
