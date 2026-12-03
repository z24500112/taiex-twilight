import {useLayoutEffect} from 'react'
import type {RefObject} from 'react'

type DateSelection = {message:string; date?:string}
export type PickChartDate = (requested:string, signal:AbortSignal) => DateSelection | Promise<DateSelection>
export interface StrategyChartLink {
  picker: RefObject<PickChartDate | null>
  report: (date:string) => void
}

// The chart owns the pin and viewport. Only its committed date drives the inspector.
export function useStrategyChartDate(link:StrategyChartLink|undefined, date:string, pick:PickChartDate) {
  useLayoutEffect(() => {
    if (!link) return
    link.picker.current=pick
    return () => { link.picker.current=null }
  },[link,pick])
  useLayoutEffect(() => {
    if (!link) return
    link.report(date)
    return () => link.report('')
  },[link,date])
}

export function dateAdjustment(requested:string, actual:string) {
  return {date:actual,message:requested===actual ? '' : requested+' 無可用 K 棒，已鎖定 '+actual+'。'}
}
