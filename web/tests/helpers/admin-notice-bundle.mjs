import {build} from 'esbuild'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve,dirname,basename} from 'node:path'
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'

export async function loadNoticeFixture(){
 const temporaryRoot=resolve(tmpdir())
 const directory=mkdtempSync(join(temporaryRoot,'twstock-admin-notice-tests-'))
 const cleanup=()=>{
  if(dirname(resolve(directory))!==temporaryRoot||!basename(directory).startsWith('twstock-admin-notice-tests-'))throw new Error('Unexpected test artifact directory')
  rmSync(directory,{recursive:true,force:true})
 }
 const outfile=join(directory,'fixture.cjs')
 try{
  await build({entryPoints:[fileURLToPath(new URL('../fixtures/admin-notice-render.tsx',import.meta.url))],outfile,bundle:true,platform:'node',format:'cjs',jsx:'automatic',loader:{'.css':'empty'},logLevel:'silent',plugins:[{
   name:'component-data-fixture',setup(builder){builder.onLoad({filter:/[\\/]components[\\/]DataHooks\.ts$/},()=>({loader:'ts',contents:`
    export const useTaipeiDate=()=> '2026-11-18';
    export function useResource(path){
     let data=null;
     if(path==='/realtime/status')data={state:'collecting',message:'盤中快照每 10 秒收集；分鐘 K 為採樣資料',budget:[{used:25}],limit:100,date:'2026-11-18'};
     if(path?.includes('/holders?'))data={items:[{date:'2026-11-13',total_shares:100000,ratio400:.8425,ratio1000:.8116,people400:720,people1000:390,change400:-1.28,change1000:-1.7,missing:[]}],note:'400張以上採400,001股起；僅供研究，未驗證歷史發布時間。'};
     if(path?.startsWith('/quality/issues/'))data={issue:{category:'resolved',date:'2026-11-18',window_from:'2026-10-20',price_days:20,window_days:20,raw_broker_days:19,broker_days:20,main10:.01,main20:.02,gaps:[],confirmed_no_trade_dates:['2026-11-17'],checked_at:'2026-11-18T01:00:00Z'},seed:{reason:'已修復',original_missing_dates:[]},events:[],history:[]};
     return {data,error:'',loading:false,reload:()=>{}};
    }
   `}))}
  }]})
  const fixture=createRequire(import.meta.url)(outfile)
  return {fixture,cleanup}
 }catch(error){cleanup();throw error}
}
