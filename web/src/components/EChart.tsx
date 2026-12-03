import { useLayoutEffect, useRef } from 'react'
import * as echarts from 'echarts/core'
import { CandlestickChart, LineChart, BarChart, TreemapChart, CustomChart } from 'echarts/charts'
import { TitleComponent, GridComponent, TooltipComponent, DataZoomComponent, LegendComponent, MarkLineComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
echarts.use([CandlestickChart, LineChart, BarChart, TreemapChart, CustomChart, TitleComponent, GridComponent, TooltipComponent, DataZoomComponent, LegendComponent, MarkLineComponent, CanvasRenderer])
export function EChart({ option, events = {}, label, height = 420 }: { option: any; events?: Record<string, (e: any, chart: any) => void>; label: string; height?: number }) {
  const node = useRef<HTMLDivElement>(null), instance = useRef<echarts.ECharts | null>(null), callbacks = useRef(events)
  callbacks.current = events
  useLayoutEffect(() => {
    if (!node.current) return
    const chart = echarts.init(node.current, undefined, { renderer: 'canvas' }); instance.current = chart
    for (const name of ['click', 'updateAxisPointer', 'datazoom', 'legendselectchanged']) chart.on(name, e => callbacks.current[name]?.(e, chart))
    chart.getZr().on('globalout', e => callbacks.current.globalout?.(e, chart))
    const resize = new ResizeObserver(() => chart.resize()); resize.observe(node.current)
    return () => { resize.disconnect(); chart.dispose(); instance.current = null }
  }, [])
  // A deferred full replacement leaves the new model paired with old canvas
  // targets during drag events. Complete the update before the next pointer event.
  useLayoutEffect(() => { instance.current?.setOption(option, { notMerge: true, lazyUpdate: false }) }, [option])
  return <div ref={node} className="echart" role="img" aria-label={label} style={{ height }}/>
}
