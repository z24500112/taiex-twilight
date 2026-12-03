import type { CustomSeriesOption } from 'echarts/charts'
import { EXTREMA_FONT, EXTREMA_STYLE, layoutExtrema, type CandleExtremum } from './chart-extrema.ts'

/** Explicit wick coordinates, never ECharts' full-history/closing-price maximum. */
export function extremaSeries(extrema: CandleExtremum[]): CustomSeriesOption {
  return {
    id: 'visible-extrema', name: '可見區間高低價', type: 'custom',
    coordinateSystem: 'cartesian2d', xAxisIndex: 0, yAxisIndex: 0,
    silent: true, animation: false, z: 8, clip: false,
    tooltip: { show: false },
    dimensions: ['time', 'price'], encode: { x: 0, y: 1, tooltip: [] },
    data: extrema.map(e => [e.index, e.price]),
    renderItem(params, api) {
      const rect = params.coordSys as typeof params.coordSys & { x: number; y: number; width: number; height: number }
      const anchors = extrema.map(e => { const [x, y] = api.coord([e.index, e.price]); return { ...e, x, y } })
      const mark = layoutExtrema(anchors, rect)[params.dataIndex]
      if (!mark) return
      return { type: 'group', silent: true, children: [
        { type: 'polyline', silent: true, shape: { points: mark.leader }, style: { stroke: EXTREMA_STYLE[mark.kind], lineWidth: 1.2, fill: 'none' } },
        { type: 'rect', silent: true, shape: { ...mark.box, r: 5 }, style: { fill: EXTREMA_STYLE.background, stroke: EXTREMA_STYLE[mark.kind], lineWidth: 1.2 } },
        { type: 'text', silent: true, style: { x: mark.box.x + 8, y: mark.box.y + mark.box.height / 2, text: mark.text,
          fill: EXTREMA_STYLE.text, fontSize: 12, fontFamily: EXTREMA_FONT, verticalAlign: 'middle' } },
      ] }
    },
  }
}
