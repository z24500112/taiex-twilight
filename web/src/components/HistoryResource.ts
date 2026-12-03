import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import type { PriceHistoryResponse } from '../chart'

// Automatic cutoffs retain the mounted chart until replacement history arrives.
// Explicit historical queries and another symbol never reuse the previous data.
export function useHistoryResource(path:string,symbol:string,follow:boolean){
 const [value,setValue]=useState<{path:string;symbol:string;data:PriceHistoryResponse}|null>(null)
 const [failure,setFailure]=useState<{path:string;message:string}|null>(null)
 const seq=useRef(0)
 useEffect(()=>{let alive=true;const reload=async()=>{const generation=++seq.current
  try{const data=await api<PriceHistoryResponse>(path);if(alive&&seq.current===generation){setValue({path,symbol,data});setFailure(null)}}
  catch(e){if(alive&&seq.current===generation)setFailure({path,message:(e as Error).message})}
 };reload();const timer=setInterval(reload,30000);return()=>{alive=false;seq.current++;clearInterval(timer)}},[path,symbol])
 const data=value&&(value.path===path||(follow&&value.symbol===symbol))?value.data:null
 return {data,loading:!data,error:failure?.path===path?failure.message:'',refreshing:!!data&&value?.path!==path}
}
