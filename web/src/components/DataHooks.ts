import { useCallback, useEffect, useRef, useState } from 'react'
import { api,today } from '../api'
import type { MarketSession } from '../realtime'
export function useResource<T = any>(path: string | null, interval = 0, scope = '') {
  const key = path == null ? null : `${scope}\u0000${path}`
  const [resource, setResource] = useState<{ key: string; value: T } | null>(null), [error, setError] = useState(''), [loading, setLoading] = useState(false)
  const [settledPath, setSettledPath] = useState<string | null>(null)
  const generation = useRef(0)
  const reload = useCallback(async () => {
    if (!path || !key) return
    const id = ++generation.current
    try { const result = await api<T>(path); if (id === generation.current) { setResource({ key, value: result }); setError('') } }
    catch (e) { if (id === generation.current) setError((e as Error).message) }
    finally { if (id === generation.current) { setLoading(false); setSettledPath(key) } }
  }, [path, key])
  // Only a new resource clears the old one. A changed polling interval (a run
  // that has just finished polls less often) refreshes the same data in place,
  // without a moment of no data in between.
  useEffect(() => { setResource(null); setError(''); setLoading(!!path) }, [key]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { reload(); const timer = interval ? window.setInterval(reload, interval) : 0; return () => { generation.current++; clearInterval(timer) } }, [reload, interval])
  // A changed URL must never briefly label the previous interval's candles as
  // the new period before the effect clears them. User-scoped resources also
  // drop the previous account's data immediately. Same-key refresh keeps data.
  return { data: resource?.key === key ? resource.value : null, error: settledPath === key ? error : '', loading: loading || (!!path && settledPath !== key), reload }
}

// Whether TWSE's regular session (09:00 to 13:30 on a trading day) is under
// way or over, by the server's clock and trading calendar; checked every minute.
export function useMarketSession(enabled = true) {
 return useResource<MarketSession>(enabled ? '/market-session' : null, 60000)
}

// A tab kept open across midnight must drop the old day even if a refresh fails.
export function useTaipeiDate(){
 const [date,setDate]=useState(today)
 useEffect(()=>{const update=()=>setDate(today());const timer=window.setInterval(update,1000);window.addEventListener('focus',update);return()=>{clearInterval(timer);window.removeEventListener('focus',update)}},[])
 return date
}
