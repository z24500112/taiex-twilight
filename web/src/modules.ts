// 策略優化模組 (user, 2026-12-24): optional parts of 策略研究 and 回測結果.
// Each member turns on the ones they want; until then the pages stay as they
// were and ask the server for nothing of them.
import {useEffect, useSyncExternalStore} from 'react'
import {api, post} from './api'
import {useAuth} from './components/AuthContext'

export type ModuleID = 'conditions'|'combos'|'reminders'
export const moduleList:{id:ModuleID;name:string;where:string;note:string}[] = [
  {id:'conditions',name:'條件分析',where:'回測結果',note:'比較每個進場條件與組合的勝率、平均單日報酬和報酬分布，並標出達到勝率目標的條件。以前跑過的回測也能分析，不用重跑。'},
  {id:'combos',name:'規則組合',where:'策略研究',note:'把進場、出場、停損、續抱、加碼存成可重複使用的規則，自由搭配成多個組合，一次送出回測並排比較。'},
  {id:'reminders',name:'個股提醒',where:'新的選單頁面',note:'進場後第幾天，或某個條件成立時，提醒你回來看某檔股票。可以從回測的期末持倉加入，也可以登記自己買進的股票。'},
]
export type Modules = Record<ModuleID,boolean>
type State = {user?:number;modules:Modules|null;error:string}
const off:Modules = {conditions:false,combos:false,reminders:false}
let state:State = {modules:null,error:''}
const listeners = new Set<() => void>()
const set = (next:State) => { state=next; listeners.forEach(f=>f()) }

async function load(user:number) {
  set({user,modules:null,error:''})
  try {
    const {modules} = await api<{modules:Modules}>('/preferences/modules')
    if (state.user===user) set({user,modules:{...off,...modules},error:''})
  } catch (e) { if (state.user===user) set({user,modules:null,error:(e as Error).message}) }
}
export async function turnModule(id:ModuleID, on:boolean) {
  const user=state.user
  const {modules} = await post('/preferences/modules',{modules:{[id]:on}},'PUT') as {modules:Modules}
  if (state.user===user) set({user,modules:{...off,...modules},error:''})
}
/** The signed-in member's modules; null until they are known. The page's root,
 * which provides the account to the rest, names it. */
export function useModules(account?:number):State & {reload:() => void} {
  const known=useAuth()?.id as number|undefined, user=account??known
  const value=useSyncExternalStore(f=>{listeners.add(f);return()=>{listeners.delete(f)}},()=>state)
  useEffect(()=>{if(user&&state.user!==user)void load(user)},[user])
  const own=value.user===user?value:{user,modules:null,error:''}
  return {...own,reload:()=>{if(user)void load(user)}}
}
