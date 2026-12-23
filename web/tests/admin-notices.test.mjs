import {test,after} from 'node:test'
import assert from 'node:assert/strict'
import {isAdministrator} from '../src/auth.ts'
import {fieldEvidenceText,fieldAvailabilityText} from '../src/conditions.ts'
import {loadNoticeFixture} from './helpers/admin-notice-bundle.mjs'

const {fixture,cleanup}=await loadNoticeFixture()
after(cleanup)
const admin={role:'admin',status:'active',capabilities:{manage_data:true}}
const others=[null,undefined,{}, {role:'member',status:'active'}, {role:'member',status:'active',capabilities:{manage_data:true}}, {role:'admin'}, {role:'admin',status:'pending'}, {role:'admin',status:'suspended'}, {role:'operator',status:'active'}]

test('only an active administrator may mount management content',()=>{
 assert.equal(isAdministrator(admin),true)
 assert.deepEqual(fixture.guardMountsChild(admin),{mounted:true,html:'<p>管理診斷</p>'})
 for(const identity of others){assert.equal(isAdministrator(identity),false);assert.deepEqual(fixture.guardMountsChild(identity),{mounted:false,html:''})}
})

test('administrator sees recovery, source budget, verification and repair diagnostics',()=>{
 const html=fixture.renderNotices(admin)
 for(const text of ['缺段等待盤後正式資料補齊','請求額度','依使用者及週期保存','歷史發布時間未驗證','未驗證歷史發布時間','未與其他軟體逐項驗證','驗收算法版本','原325檔查核紀錄','來源紀錄未被捏造','完整性仍須由缺漏查核確認'])assert.ok(html.includes(text),text)
})

test('all other identities receive no management notice nodes while chart values remain',()=>{
 for(const identity of others){
  const html=fixture.renderNotices(identity)
  for(const text of ['recovery-notice','live-status','chip-rounding-note','歷史發布時間未驗證','未驗證歷史發布時間','未與其他軟體逐項驗證','依使用者及週期保存','驗收算法版本','原325檔查核紀錄','查核與修復歷程','來源紀錄未被捏造','pipeline-panel','job-processing'])assert.ok(!html.includes(text),`${JSON.stringify(identity)}: ${text}`)
  for(const text of ['大戶持股比例（週）','84.25','81.16','−1.28%','一般行情提醒：此區間資料缺漏','2026-11-13','2026-11-06','股數基準'])assert.ok(html.includes(text),text)
 }
})

test('role changes are decided from the current provider, with no remembered admin access',()=>{
 assert.ok(fixture.renderNotices(admin).includes('recovery-notice'))
 assert.ok(!fixture.renderNotices({role:'member',status:'active'}).includes('recovery-notice'))
 assert.ok(!fixture.renderNotices(null).includes('recovery-notice'))
 assert.ok(fixture.renderNotices(admin).includes('recovery-notice'))
})

test('holding evidence keeps statistical dates and supported uses without admin diagnostics',()=>{
 const info={stat_date:'2026-11-13',previous_stat_date:'2026-11-06',note:'歷史發布時間未驗證'}
 assert.equal(fieldEvidenceText(info),'採用統計週 2026-11-13 · 比較週 2026-11-06')
 assert.match(fieldEvidenceText(info,true),/歷史發布時間未驗證/)
 const field={screen_only:true,availability:'歷史發布時間未驗證，僅供研究選股，不可正式回測'}
 assert.doesNotMatch(fieldAvailabilityText(field),/未驗證/)
 assert.match(fieldAvailabilityText(field),/不能用於交易策略/)
 assert.equal(fieldAvailabilityText(field,true),field.availability)
 assert.equal(fieldAvailabilityText({availability:'含當根5根均量'}),'含當根5根均量')
 // A field for screenings alone says itself what it is.
 assert.equal(fieldAvailabilityText({availability:'個股頁估值，僅供快速選股',screen_only:true}),'個股頁估值，僅供快速選股')
 assert.equal(fieldEvidenceText({algorithm:'valuation-days-v1',date:'2026-12-22'}),'估值日 2026-12-22 · 個股頁「估值」同一套算法')
 assert.equal(fieldEvidenceText({algorithm:'valuation-days-v1',date:'2026-12-22',reason:'近四季財報不完整'}),'估值日 2026-12-22 · 近四季財報不完整')
})
