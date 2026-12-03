import {timeZone} from './pine-session-clock'

const taipei = timeZone('Asia/Taipei')!

// Keep the Pine declaration's literal default. A value chosen in the chart
// settings uses the interval identifier used by the chart's timeframe picker.
export function pineInputTimeframe(value: string) {
  return /^[DWM]$/.test(value) ? '1' + value : value
}

export function pineInputDateParts(stamp: number) {
  if (!Number.isFinite(new Date(stamp).getTime())) return {date: '', time: ''}
  const local = new Date(taipei.local(stamp)).toISOString()
  return {date: local.slice(0, 10), time: local.slice(11, 16)}
}

export function pineInputDateValue(date: string, time: string) {
  const wall = Date.parse(date + 'T' + time + ':00Z')
  return Number.isFinite(wall) ? taipei.instant(wall) : NaN
}

// A disabled fieldset covers the textbox, steppers, picker and switch as one
// control. Re-enabling it preserves the value and any native min/max limits.
export function pineInputField(target: HTMLElement) {
  const field = document.createElement('fieldset')
  field.style.display = 'contents'
  target.before(field)
  field.append(target)
  const painted = target.classList.contains('vela-field-row') ? [...target.children] : [target]
  return (enabled: boolean) => {
    if (field.disabled === !enabled) return
    field.disabled = !enabled
    field.setAttribute('aria-disabled', String(!enabled))
    for (const element of painted) element.classList.toggle('vela-field-dim', !enabled)
  }
}
