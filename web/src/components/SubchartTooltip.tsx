import { useLayoutEffect, useRef, type PointerEvent, type ReactNode } from 'react'
import { placeTooltip } from '../chart'

export type TooltipPoint = { x: number; y: number }

export function subchartPoint(event: PointerEvent<SVGSVGElement>): TooltipPoint {
  const panel = event.currentTarget.parentElement!
  const rect = panel.getBoundingClientRect()
  return { x: event.clientX - rect.left - panel.clientLeft, y: event.clientY - rect.top - panel.clientTop }
}

export function SubchartTooltip({ point, children }: { point: TooltipPoint; children: ReactNode }) {
  const tip = useRef<HTMLDivElement>(null)
  const anchor = useRef(point)
  function position() {
    const element = tip.current
    const panel = element?.offsetParent
    if (!element || !(panel instanceof HTMLElement)) return
    const rect = panel.getBoundingClientRect()
    const scrollport = panel.closest('.workbench-center')?.getBoundingClientRect()
    const origin = rect.top + panel.clientTop
    const top = Math.max(0, Math.max(0, scrollport?.top ?? 0) - origin)
    const bottom = Math.min(panel.clientHeight, Math.min(window.innerHeight, scrollport?.bottom ?? window.innerHeight) - origin)
    const pos = placeTooltip({ x: anchor.current.x, y: anchor.current.y - top },
      { width: panel.clientWidth, height: bottom - top }, element.getBoundingClientRect())
    element.style.left = pos.x + 'px'
    element.style.top = top + pos.y + 'px'
  }
  useLayoutEffect(() => { anchor.current = point; position() }, [point, children])
  useLayoutEffect(() => {
    const element = tip.current!
    const observer = new ResizeObserver(position)
    observer.observe(element)
    if (element.offsetParent) observer.observe(element.offsetParent)
    return () => observer.disconnect()
  }, [])
  return <div ref={tip} role="tooltip" className="subchart-tooltip">{children}</div>
}
