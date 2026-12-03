import { useEffect, useMemo, useState } from 'react'
import { countdownText, retryClockAnchor, retryClockNow, retrySeconds, retryTimeText } from '../jobs'

interface Props {
  state: string
  nextRun?: string | null
  serverTime?: string | null
}
export function JobRetrySchedule(props: Props) {
  // A paused job can retain an old next_run; it is not an automatic retry schedule.
  if (props.state !== 'waiting') return null
  return <WaitingSchedule nextRun={props.nextRun} serverTime={props.serverTime}/>
}
function WaitingSchedule({ nextRun, serverTime }: Omit<Props, 'state'>) {
  const anchor = useMemo(() => retryClockAnchor(serverTime, Date.now(), performance.now()), [serverTime])
  const [clock, setClock] = useState(() => performance.now())
  useEffect(() => {
    const tick = () => setClock(performance.now())
    tick()
    const timer = window.setInterval(tick, 1000)
    document.addEventListener('visibilitychange', tick)
    window.addEventListener('focus', tick)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
      window.removeEventListener('focus', tick)
    }
  }, [serverTime])
  const remaining = retrySeconds(nextRun, retryClockNow(anchor, clock))
  return <div className="job-retry-schedule" data-testid="job-retry-schedule">
    <div className="job-retry-at"><span>下次重試</span><time dateTime={remaining == null ? undefined : nextRun ?? undefined}>{retryTimeText(nextRun)}</time><small>台北時間</small></div>
    {remaining == null
      ? <span className="job-retry-unknown">尚無有效重試時間</span>
      : remaining === 0
        ? <span className="job-retry-due">已到重試時間，等待執行</span>
        : <div className="job-retry-countdown"><span>倒數</span><strong role="timer" aria-live="off">{countdownText(remaining)}</strong></div>}
  </div>
}

