import {useCallback, type ReactNode} from 'react'
import {post} from '../api'
import {behindText, earlierDay, fieldNames, isReady, shortDay, type Readiness} from '../readiness'
import {useChoice} from './ConfirmDialog'
import './DataReadiness.css'

/** What is behind, one line a source. */
export function BehindList({value}: {value: Readiness}) {
  return <ul className="behind-list">
    {value.wanted && <li><b>今天的日行情</b><span>{shortDay(value.wanted)} 還沒匯入，最新的行情是 {shortDay(value.end)}</span></li>}
    {value.items.map(item => <li key={item.id}><b>{item.name}</b>
      {(item.days ?? []).map(day => <span key={day.date}>{behindText(day)}</span>)}
      {item.note && <span>{item.note}</span>}
      {fieldNames(item).length > 0 && <small>用到的條件：{fieldNames(item).join('、')}</small>}
    </li>)}
  </ul>
}

/** Asks before a run whose conditions read data that is not in yet:
 *  `const [ready, dialog] = useReadiness()`, render `dialog`, and
 *  `await ready('/screening-check', body, {...})` resolves 'run' (also when
 *  all is in), the earlier day to run to instead, or null when cancelled. A
 *  check that fails does not stand in the run's way: the run says what is
 *  wrong itself. */
export function useReadiness(): [(path: string, body: unknown, options: {effect: string; ranged?: boolean; fixed?: boolean}) => Promise<{day: string; start: string} | 'run' | null>, ReactNode] {
  const [choose, dialog] = useChoice<'earlier' | 'run'>()
  const ask = useCallback(async (path: string, body: unknown, {effect, ranged = false, fixed = false}: {effect: string; ranged?: boolean; fixed?: boolean}) => {
    let value: Readiness
    try { value = await post(path, body) } catch { return 'run' as const }
    if (isReady(value)) return 'run' as const
    const earlier = fixed ? '' : earlierDay(value, ranged), late = value.items.length > 0
    const to = ranged ? '算到' : '用'
    const picked = await choose({
      title: late ? '條件用到的資料還沒更新' : '今天的行情還沒匯入',
      message: <><BehindList value={value}/>{late && <p className="behind-effect">{effect}</p>}</>,
      choices: [
        ...(earlier ? [{value: 'earlier' as const, label: `改${to} ${shortDay(earlier)}`, note: '資料都到齊的最近一天'}] : []),
        {value: 'run' as const, label: late ? `仍然${to} ${shortDay(value.end)}` : `${to} ${shortDay(value.end)} 執行`, note: late ? '用目前已有的資料' : '目前最新的行情'},
      ],
      cancel: '先不執行',
    })
    return picked === 'earlier' ? {day: earlier, start: value.start} : picked
  }, [choose])
  return [ask, dialog]
}
