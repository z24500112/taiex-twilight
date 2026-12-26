import type {PineRead} from './pine-data'

/** Reads under way are shared: scripts ask for several timeframes at once, and
 *  4-hour bars, say, come from the same pages of one-minute candles as the
 *  minutes themselves. Each reader gets its own copy, but of candles, of which
 *  every reader makes bars of its own (pine-data.ts). Nothing is kept. */
export function shareReads(read:PineRead): PineRead {
  const under = new Map<string,Promise<unknown>>()
  return <T>(path:string, options?:RequestInit) => {
    if (options?.method && options.method !== 'GET') return read<T>(path,options)
    let page = under.get(path)
    if (!page) {
      under.set(path,page = read<T>(path,options))
      const done = () => {under.delete(path)}
      page.then(done,done)
      return page as Promise<T>
    }
    return page.then(value => (path.startsWith('/realtime/candles/') ? value : structuredClone(value)) as T)
  }
}
