import type {CustomSeriesOption} from 'echarts/charts'
import {layoutExtrema,type CandleExtremum} from './chart-extrema.ts'
import {layoutTags,tagShapes} from './chart-tag-layout.ts'
import type {TagMark} from './chart-tags.ts'

/** The K線標籤 of a minute chart: all of them one item, as they make room for each other.
 *  `candles` are those on screen, the first at `from`; `marks` are on them. */
export function tagSeries(marks:readonly TagMark[],candles:readonly ({open:number;high:number;low:number;close:number}|null)[],from:number,extrema:readonly CandleExtremum[]):CustomSeriesOption {
  const carrier = marks[0].index
  return {
    id:'chart-tags',name:'K線標籤',type:'custom',coordinateSystem:'cartesian2d',xAxisIndex:0,yAxisIndex:0,
    silent:true,animation:false,z:7,clip:false,tooltip:{show:false},
    dimensions:['time','price'],encode:{x:0,y:1,tooltip:[]},
    data:[[carrier,candles[carrier-from]?.close ?? 0]],
    renderItem(params,api) {
      const plot = params.coordSys as typeof params.coordSys&{x:number;y:number;width:number;height:number}
      const anchors = extrema.map(e => {const [x,y] = api.coord([e.index,e.price]); return {...e,x,y}})
      const placed = layoutTags(marks,candles.map((candle,i) => {
        if (!candle) return null
        const [x,high] = api.coord([from+i,candle.high]), y = (price:number) => api.coord([from+i,price])[1]
        return {x,high,low:y(candle.low),top:y(Math.max(candle.open,candle.close)),bottom:y(Math.min(candle.open,candle.close)),half:plot.width/candles.length*.3}
      }),from,plot,layoutExtrema(anchors,plot).map(mark => mark.box))
      return {type:'group',silent:true,children:tagShapes(placed)} as never
    },
  }
}
