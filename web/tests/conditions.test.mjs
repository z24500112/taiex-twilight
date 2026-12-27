import {test} from 'node:test'
import assert from 'node:assert/strict'
import {fresh,groupRoot,clean,changeGroup,describe,conditionError,formatConditionValue,fieldEvidenceText,applyHornShortcut,hornShortcut,foreignTrustShortcuts,toggleForeignTrustShortcut,quickShortcuts,appliedShortcuts,applyShortcuts,dropProblem,moveCondition,neighbourPlace,usesIntraday,validIntradayTime,intradayTimes,strategyIntradayError,textRules,freshText} from '../src/conditions.ts'
const fields=[{id:'close',name:'收盤',unit:'元'},{id:'sma',name:'SMA',unit:'元'},{id:'m10',name:'主10',unit:'小數比例'},{id:'k',name:'K',unit:'0～100'}]
test('horn shortcuts distinguish prefilled, saved and manually authored conditions',()=>{
 const first=groupRoot(fresh()), bull='boll_bull_horn',bear='boll_bear_horn'
 const single=applyHornShortcut(first,bear,true)
 assert.equal(single.children.length,1)
 assert.equal(hornShortcut(single).left.field,bear)
 assert.equal(applyHornShortcut(single,bear,false),single)
 assert.equal(applyHornShortcut(first,bear,false).children[0],first.children[0])

 const manual={op:'eq',left:{field:bull},right:{value:true}}
 const custom=groupRoot({op:'or',children:[manual,fresh()]})
 const added=applyHornShortcut(custom,bull,false)
 assert.equal(added.op,'and')
 assert.equal(added.children[0],custom)
 const reopened=groupRoot(JSON.parse(JSON.stringify(clean(added))))
 const switched=applyHornShortcut(reopened,bear,false)
 assert.deepEqual(clean(switched.children[0]),clean(custom))
 assert.equal(switched.children.length,2)
 assert.equal(hornShortcut(switched).left.field,bear)
 assert.equal(hornShortcut(switched)._key,hornShortcut(reopened)._key)
 const regrouped=changeGroup(switched,'or')
 const nested=applyHornShortcut(changeGroup(regrouped,'not'),bull,false)
 assert.equal(nested.op,'not')
 assert.equal(nested.children[0].op,'or')
 assert.equal(nested.children[0].children.length,2)
 assert.equal(hornShortcut(nested).left.field,bull)
})
test('group edits preserve all branches and stable identities',()=>{
 const a=groupRoot(fresh());a.children.push(fresh());const b=changeGroup(a,'or');assert.equal(b.children.length,2);assert.equal(a.children[1]._key,b.children[1]._key)
 const c=changeGroup(b,'not');assert.equal(c.children[0].children.length,2);assert.deepEqual(clean(c).children[0],clean(b));assert.equal(JSON.stringify(clean(c)).includes('_key'),false)
})
test('percentage summaries use display units without mutating canonical values',()=>{
 const c={op:'gt',left:{field:'m10'},right:{value:.01}};assert.equal(describe(c,fields),'主10 大於 1%');assert.equal(c.right.value,.01)
 assert.equal(describe({...c,left:{field:'k'},right:{value:20}},fields),'K 大於 20');assert.equal(conditionError(c,fields),'')
 assert.match(conditionError({op:'and',children:[]},fields),/至少/)
 assert.match(conditionError({...c,right:{value:true}},fields),/型別/)
})

test('chip conditions preserve lots, percent, signs and numeric precision',()=>{
 const catalog=[...fields,{id:'foreign_net_lots5',name:'外資近5日淨買賣超（張）',unit:'張'},{id:'foreign_net',name:'外資淨股數',unit:'股'},{id:'trust_capital10',name:'投信近10日占股本',unit:'小數比例'}]
 const condition={op:'and',children:[{op:'gte',left:{field:'foreign_net_lots5'},right:{value:-1234.5678}},{op:'or',children:[{op:'gte',left:{field:'trust_capital10'},right:{value:.01}},{op:'gte',left:{field:'m10'},right:{value:.02}}]}]}
 assert.equal(conditionError(condition,catalog),'')
 assert.match(describe(condition,catalog),/1%/)
 assert.match(conditionError({op:'gte',left:{field:'foreign_net_lots5'},right:{field:'foreign_net'}},catalog),/單位不同/)
 assert.equal(formatConditionValue(-1234.5678,'張'),'-1,234.568 張')
 assert.equal(formatConditionValue(0,'張'),'0 張')
 assert.equal(formatConditionValue(.010001,'小數比例'),'1.00%')
 assert.equal(formatConditionValue(null,'小數比例'),'—')
 assert.equal(condition.children[0].right.value,-1234.5678)
 assert.equal(condition.children[1].children[0].right.value,.01)
})

test('whole-lot fields retain precision selection and window evidence',()=>{
 const catalog=[{id:'foreign_whole_lots5',name:'外資近5日淨買賣超（整張累計，張）',unit:'張'},{id:'trust_whole_capital10',name:'投信近10日占股本（整張累計，%）',unit:'小數比例'}]
 const condition={op:'and',children:[{op:'gte',left:{field:'foreign_whole_lots5'},right:{value:75}},{op:'gte',left:{field:'trust_whole_capital10'},right:{value:.01}}]}
 assert.equal(conditionError(condition,catalog),'')
 assert.match(describe(condition,catalog),/整張累計.*1%/)
 assert.equal(JSON.parse(JSON.stringify(clean(condition))).children[1].right.value,.01)
 const info={rounding:'daily_lots',from:'2026-10-13',date:'2026-11-11',period:20,issued_shares:93661403,shares_date:'2026-11-11',ranking:{}}
 const evidence=fieldEvidenceText(info)
 for(const text of ['整張累計','2026-10-13～2026-11-11','區間前15名重新排名','93,661,403 股'])assert.ok(evidence.includes(text))
 assert.equal(fieldEvidenceText({...info,rounding:undefined}),'籌碼截止 2026-11-11 · 近 20 個交易日 · 股數生效 2026-11-11')
})
test('外投本比 shortcuts add and remove a 前 15 名 condition for each period',()=>{
 const rank={id:'foreign_trust_rank5',name:'5日外投本比全市場排名',unit:'名'}
 // An untouched new template starts over with the condition alone.
 const first=toggleForeignTrustShortcut(groupRoot(fresh()),5,true)
 assert.deepEqual(clean(first),{op:'and',children:[{op:'lte',left:{field:'foreign_trust_rank5'},right:{value:15}}]})
 assert.deepEqual(foreignTrustShortcuts(first),[5])
 assert.equal(conditionError(first,[...fields,rank]),'')
 assert.equal(describe(first,[...fields,rank]),'全部符合 AND（5日外投本比全市場排名 小於等於 第 15 名）')
 // The user's own conditions stay; a second period joins them.
 const custom=groupRoot(fresh())
 const two=toggleForeignTrustShortcut(toggleForeignTrustShortcut(custom,1,false),20,false)
 assert.equal(two.children.length,3)
 assert.equal(two.children[0],custom.children[0])
 assert.deepEqual(foreignTrustShortcuts(two),[1,20])
 // A condition whose place the user changed to 100 is still the button's, and pressing again removes it.
 const edited={...two,children:two.children.map(c=>c.left?.field==='foreign_trust_rank1'?{...c,right:{value:100}}:c)}
 assert.deepEqual(foreignTrustShortcuts(edited),[1,20])
 const removed=toggleForeignTrustShortcut(edited,1,false)
 assert.deepEqual(foreignTrustShortcuts(removed),[20])
 assert.equal(removed.children.length,2)
 // Conditions joined by OR are kept whole beside the new one.
 const either=groupRoot({op:'or',children:[fresh(),fresh()]})
 const joined=toggleForeignTrustShortcut(either,10,false)
 assert.equal(joined.op,'and')
 assert.equal(joined.children[0],either)
 assert.deepEqual(foreignTrustShortcuts(joined),[10])
 assert.equal(formatConditionValue(3,'名'),'第 3 名')
 assert.equal(formatConditionValue(1234,'名'),'第 1,234 名')
})
test('快速套用 brings the conditions to the picked items and leaves the member\'s own conditions alone',()=>{
 assert.deepEqual(quickShortcuts.map(item=>item.id),['boll_bull_horn','boll_bear_horn','foreign_trust_top1','foreign_trust_top5','foreign_trust_top10','foreign_trust_top20','industry_share_top5','industry_inst_top5','industry_broker_top5'])
 assert.deepEqual([...new Set(quickShortcuts.map(item=>item.group))],['技術面','籌碼面','產業面'])
 // An untouched new template starts over with the first item; the others join it.
 const start=groupRoot(fresh())
 const picked=applyShortcuts(start,['boll_bear_horn','foreign_trust_top5','foreign_trust_top20'],true)
 assert.deepEqual(clean(picked.condition),{op:'and',children:[
  {op:'eq',shortcut:'boll_horn',left:{field:'boll_bear_horn'},right:{value:true}},
  {op:'lte',left:{field:'foreign_trust_rank5'},right:{value:15}},{op:'lte',left:{field:'foreign_trust_rank20'},right:{value:15}}]})
 assert.deepEqual([picked.added,picked.removed],[[5,20],[]])
 assert.deepEqual(appliedShortcuts(picked.condition),['boll_bear_horn','foreign_trust_top5','foreign_trust_top20'])
 // The same picks again change nothing.
 const again=applyShortcuts(picked.condition,appliedShortcuts(picked.condition),false)
 assert.equal(again.condition,picked.condition)
 assert.deepEqual([again.added,again.removed],[[],[]])
 // The other horn replaces the first; a period unticked leaves; the member's own condition stays.
 const own={...picked.condition,children:[...picked.condition.children,fresh()]}
 const changed=applyShortcuts(own,['boll_bull_horn','foreign_trust_top20','foreign_trust_top1'],false)
 assert.deepEqual(appliedShortcuts(changed.condition),['boll_bull_horn','foreign_trust_top1','foreign_trust_top20'])
 assert.deepEqual([changed.added,changed.removed],[[1],[5]])
 assert.equal(changed.condition.children.length,4)
 assert.ok(changed.condition.children.includes(own.children.at(-1)))
 // Nothing picked takes every ready-made item out and keeps the rest.
 const none=applyShortcuts(changed.condition,[],false)
 assert.deepEqual(appliedShortcuts(none.condition),[])
 assert.deepEqual(none.condition.children,[own.children.at(-1)])
 assert.deepEqual(none.removed,[1,20])
 // A saved template without the picker's items shows none.
 assert.deepEqual(appliedShortcuts(start),[])
 assert.equal(applyShortcuts(start,[],true).condition,start)
})
test('快速套用 adds and takes out the industry conditions beside the others',()=>{
 const start=groupRoot(fresh()),top=field=>({op:'lte',left:{field},right:{value:5}})
 const first=applyShortcuts(start,['industry_share_top5'],true)
 assert.deepEqual(clean(first.condition),{op:'and',children:[top('industry_share5_rank')]})
 assert.deepEqual([first.added,first.removed],[[],[]])
 const more=applyShortcuts(first.condition,['foreign_trust_top5','industry_share_top5','industry_inst_top5'],false)
 assert.deepEqual(clean(more.condition).children,[top('industry_share5_rank'),{op:'lte',left:{field:'foreign_trust_rank5'},right:{value:15}},top('industry_inst5_rank')])
 // Another number of places is still the item's; unticking it takes it out.
 const edited={...more.condition,children:more.condition.children.map((c,i)=>i===0?{...c,right:{value:10}}:c)}
 assert.deepEqual(appliedShortcuts(edited),['foreign_trust_top5','industry_share_top5','industry_inst_top5'])
 assert.equal(applyShortcuts(edited,appliedShortcuts(edited),false).condition,edited)
 const less=applyShortcuts(edited,['foreign_trust_top5'],false)
 assert.deepEqual([appliedShortcuts(less.condition),less.condition.children.length],[['foreign_trust_top5'],1])
 assert.equal(formatConditionValue(-1234.5,'億元'),'-1,234.5 億元')
 assert.equal(fieldEvidenceText({algorithm:'industry-flow-5d-v1',date:'2026-12-24',note:'半導體業'}),'所屬產業：半導體業 · 截至 2026-12-24 · 和「資金流向」頁近 5 天合計相同')
 assert.equal(fieldEvidenceText({algorithm:'industry-flow-5d-v1',date:'2026-12-24',reason:'這一天的法人買賣超還沒公布'}),'截至 2026-12-24 · 這一天的法人買賣超還沒公布')
})
test('a condition block moves between groups, and a group it empties goes with it',()=>{
 const leaf=name=>({op:'gt',left:{field:name},right:{value:0},_key:name})
 const names=c=>c.children?`${c.op}(${c.children.map(names).join(',')})`:c.left.field
 // The screenshot's case: one condition, then an OR group of two.
 const root={op:'and',_key:'root',children:[leaf('foreign'),{op:'or',_key:'either',children:[leaf('trust10'),leaf('trust5')]}]}
 assert.equal(names(root),'and(foreign,or(trust10,trust5))')
 // trust5 goes up beside the single condition, after it.
 let moved=moveCondition(root,[1,1],{parent:[],index:1})
 assert.equal(names(moved.root),'and(foreign,trust5,or(trust10))')
 assert.deepEqual(moved.path,[1])
 assert.equal(moved.root.children[0],root.children[0],'untouched blocks keep their identity')
 assert.equal(moved.root.children[1]._key,'trust5')
 // The last condition leaves the OR group: the empty group is taken out.
 moved=moveCondition(moved.root,[2,0],{parent:[],index:0})
 assert.equal(names(moved.root),'and(trust10,foreign,trust5)')
 assert.deepEqual(moved.path,[0])
 // Reordering inside one group; a place that changes nothing is refused.
 assert.equal(names(moveCondition(root,[0],{parent:[],index:2}).root),'and(or(trust10,trust5),foreign)')
 for(const index of [0,1])assert.equal(dropProblem(root,[0],{parent:[],index}),'已在這個位置')
 assert.equal(moveCondition(root,[0],{parent:[],index:1}).root,root)
 // A single condition goes into a group; a whole group moves too, but never into itself.
 assert.equal(names(moveCondition(root,[0],{parent:[1],index:1}).root),'and(or(trust10,foreign,trust5))')
 const nested={op:'and',_key:'root',children:[{op:'or',_key:'a',children:[leaf('x'),{op:'and',_key:'b',children:[leaf('y')]}]},leaf('z')]}
 assert.equal(names(moveCondition(nested,[0,1],{parent:[],index:2}).root),'and(or(x),z,and(y))')
 assert.equal(dropProblem(nested,[0],{parent:[0,1],index:0}),'不能放進自己裡面')
 assert.equal(dropProblem(nested,[0],{parent:[0],index:0}),'不能放進自己裡面')
 assert.equal(dropProblem(nested,[],{parent:[0],index:0}),'不能移動')
 // NOT and counting groups hold one condition: nothing is dropped into them, and one left empty goes.
 const wrapped={op:'and',_key:'root',children:[{op:'not',_key:'n',children:[leaf('p')]},{op:'or',_key:'o',children:[leaf('q')]}]}
 assert.equal(dropProblem(wrapped,[1,0],{parent:[0],index:0}),'只能放進「全部符合」或「任一符合」的群組')
 assert.equal(names(moveCondition(wrapped,[0,0],{parent:[1],index:0}).root),'and(or(p,q))')
 // Limits: twenty conditions in a group, eight levels deep.
 const full={op:'and',_key:'root',children:[{op:'or',_key:'big',children:Array.from({length:20},(_,i)=>leaf('c'+i))},leaf('extra')]}
 assert.equal(dropProblem(full,[1],{parent:[0],index:3}),'群組最多 20 項')
 assert.equal(dropProblem(full,[0,5],{parent:[0],index:0}),'','reordering a full group is allowed')
 let deep=leaf('bottom')
 for(let i=0;i<7;i++)deep={op:'and',_key:'d'+i,children:[deep]}
 const tall={op:'and',_key:'root',children:[deep,{op:'and',_key:'pair',children:[leaf('m')]}]}
 assert.equal(dropProblem(tall,[1],{parent:[0,0,0,0,0,0,0],index:0}),'條件最多 8 層')
 assert.equal(dropProblem(tall,[1,0],{parent:[0,0,0,0,0,0,0],index:0}),'')
})
test('the keyboard walks a block through every place in reading order',()=>{
 const leaf=name=>({op:'gt',left:{field:name},right:{value:0},_key:name})
 const names=c=>c.children?`${c.op}(${c.children.map(names).join(',')})`:c.left.field
 let state={root:{op:'and',_key:'root',children:[leaf('a'),{op:'or',_key:'g',children:[leaf('b'),leaf('c')]},leaf('d')]},path:[0]}
 const step=direction=>{
  const place=neighbourPlace(state.root,state.path,direction)
  if(!place)return false
  state=moveCondition(state.root,state.path,place)
  return true
 }
 const seen=[names(state.root)]
 while(step(1))seen.push(names(state.root))
 // Down: into the group at its top, through it, out below it, past the last condition.
 assert.deepEqual(seen,['and(a,or(b,c),d)','and(or(a,b,c),d)','and(or(b,a,c),d)','and(or(b,c,a),d)','and(or(b,c),a,d)','and(or(b,c),d,a)'])
 const back=[]
 while(step(-1))back.push(names(state.root))
 assert.deepEqual(back,seen.slice(0,-1).reverse())
 assert.equal(neighbourPlace(state.root,state.path,-1),null)
})

test('盤中價 operands show their time and take a valid one only',()=>{
 const intraday=[...fields,{id:'intraday_price',name:'盤中價',unit:'元',intraday:true}]
 const c={op:'gt',left:{field:'intraday_price',at:'10:00'},right:{field:'close'}}
 assert.equal(describe(c,intraday),'盤中價（10:00） 大於 收盤')
 assert.equal(describe({...c,left:{field:'intraday_price',at:'latest'}},intraday),'盤中價（最新） 大於 收盤')
 assert.equal(conditionError(c,intraday),'')
 for(const at of [undefined,'09:00','13:31','9:30','10:60'])assert.match(conditionError({...c,left:{field:'intraday_price',at}},intraday),/時間點/,String(at))
 for(const at of ['latest','09:01','12:59','13:30',...intradayTimes])assert.ok(validIntradayTime(at),at)
 assert.match(conditionError({...c,left:{field:'intraday_price',at:'10:00',lag:1}},intraday),/不能往前取值/)
 assert.match(conditionError({...c,op:'cross_up'},intraday),/交叉/)
 assert.ok(usesIntraday(groupRoot(c),intraday))
 assert.ok(!usesIntraday(groupRoot(fresh()),intraday))
})
test('a strategy takes 盤中價 at a time it can trade after',()=>{
 const intraday=[...fields,{id:'intraday_price',name:'盤中價',unit:'元',intraday:true}]
 const at=t=>groupRoot({op:'gt',left:{field:'intraday_price',at:t},right:{field:'close'}})
 assert.equal(strategyIntradayError(at('10:00'),intraday),'')
 assert.equal(strategyIntradayError(at('13:25'),intraday),'')
 for(const t of ['latest','13:26','13:30'])assert.match(strategyIntradayError(at(t),intraday),/09:01～13:25/,t)
})
test('腳本文字 conditions describe themselves and say what is missing',()=>{
 const text=(more={})=>({op:'pine_text',text:{script:'a'.repeat(64),name:'暮盤',match:'any',phrases:['進多','帶量主攻'],...more}})
 assert.equal(describe(text(),fields),'腳本「暮盤」的文字出現任一個：進多、帶量主攻')
 assert.equal(describe(text({match:'drawn'}),fields),'腳本「暮盤」的文字有任何文字')
 assert.equal(conditionError(text(),fields),'')
 assert.equal(conditionError(text({match:'drawn',phrases:[]}),fields),'')
 assert.match(conditionError(text({phrases:[]}),fields),/至少勾選/)
 assert.match(conditionError(text({script:''}),fields),/請選擇 Pine 腳本/)
 assert.match(conditionError({op:'count',window:5,count:1,children:[text()]},fields),/不能放進/)
 const four=['a','b','c','d'].map(c=>text({script:c.repeat(64)}))
 assert.match(conditionError({op:'and',children:four},fields),/最多使用 3 份/)
 assert.equal(conditionError({op:'and',children:[...four.slice(0,3),four[0]]},fields),'')
 assert.deepEqual(textRules({op:'and',children:[fresh(),{op:'not',children:[text()]}]}).map(t=>t.name),['暮盤'])
 // The wire form keeps the script and drops the editor's key.
 assert.deepEqual(clean(groupRoot(freshText())),{op:'and',children:[{op:'pine_text',text:{script:'',name:'',match:'any',phrases:[]}}]})
})
