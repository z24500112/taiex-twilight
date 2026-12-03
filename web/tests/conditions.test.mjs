import {test} from 'node:test'
import assert from 'node:assert/strict'
import {fresh,groupRoot,clean,changeGroup,describe,conditionError,formatConditionValue,fieldEvidenceText,applyHornShortcut,hornShortcut} from '../src/conditions.ts'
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
