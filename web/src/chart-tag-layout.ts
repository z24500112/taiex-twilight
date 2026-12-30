// Where the K線標籤 go on a chart: like the 高／低 marks (chart-extrema.ts), a
// small box with a line to its candle. Boxes keep clear of those marks, of
// each other and, where there is room, of the candles; a mark without room is
// a dot on its candle, which shows its text once the chart is zoomed in.
import {EXTREMA_STYLE,type ExtremaRect} from './chart-extrema.ts'
import {tagColors,type TagMark} from './chart-tags.ts'

/** A candle on screen: its middle, where its high and low are drawn, and its body, `half` as wide to each side. */
export type TagCandle = {x:number;high:number;low:number;top:number;bottom:number;half:number}
export type PlacedTag = {mark:TagMark;lines:string[];x:number
  /** The box and the line to it; a mark without room has only its dot. */
  box?:ExtremaRect;leader?:number[][];dot:{x:number;y:number}}

// The page's own type: the tags are words, where the 高／低 marks are prices.
export const TAG_FONT = 'Inter,"Noto Sans TC","Microsoft JhengHei",system-ui,sans-serif'
const fontSize = 12, lineHeight = 16, maxLines = 3, maxChars = 18
/** A line's width in 12-pixel type: a Chinese character is as wide as it is high. */
export const textWidth = (text:string) => [...text].reduce((sum,char) => sum+(char.codePointAt(0)! < 0x2000 ? 7 : char.codePointAt(0)! > 0xffff ? 15 : fontSize),0)
/** A line too long for a box ends in …: the tooltip has all of it. */
function cut(line:string,most:number) {
  if (textWidth(line) <= most) return line
  let out = '', width = fontSize
  for (const char of line) {
    width += textWidth(char)
    if (width > most) break
    out += char
  }
  return out.trimEnd()+'…'
}
const boxLines = (lines:readonly string[],most:number) => lines.length > maxLines ? [...lines.slice(0,maxLines-1).map(line => cut(line,most)),`…還有 ${lines.length-maxLines+1} 行`] : lines.map(line => cut(line,most))

const covers = (a:ExtremaRect,b:ExtremaRect,room = 3) => a.x < b.x+b.width+room && b.x < a.x+a.width+room && a.y < b.y+b.height+room && b.y < a.y+a.height+room
const clamp = (n:number,min:number,max:number) => Math.max(min,Math.min(max,n))
const near = 9, farthest = 96

/** The marks of the candles on screen (`from` is the first one's index), the latest first
 *  where room is short. `taken`: what is drawn there already. */
export function layoutTags(marks:readonly TagMark[],candles:readonly (TagCandle|null)[],from:number,plot:ExtremaRect,taken:readonly ExtremaRect[] = []):PlacedTag[] {
  if (plot.width < 40 || plot.height < 40) return []
  const top = plot.y+3, bottom = plot.y+plot.height-3, left = plot.x+3, right = plot.x+plot.width-3
  // On a phone a long line leaves no room for the others.
  const most = clamp(plot.width*.3,6*fontSize,maxChars*fontSize)
  const busy = [...taken], placed:PlacedTag[] = [], dots = new Map<string,number>()
  // Where each tag has written each of its words.
  const written = new Map<string,number[]>()
  const shown = marks.filter(mark => candles[mark.index-from]).slice().sort((a,b) => b.index-a.index)
  // The candles as a box meets them.
  const step = candles.length > 1 ? plot.width/candles.length : plot.width
  const clear = (box:ExtremaRect) => {
    const first = clamp(Math.floor((box.x-plot.x)/step),0,candles.length-1), last = clamp(Math.floor((box.x+box.width-plot.x)/step),0,candles.length-1)
    for (let i = first; i <= last; i++) {
      const candle = candles[i]
      if (!candle || box.y >= candle.low+2 || box.y+box.height <= candle.high-2) continue
      const body = box.y < candle.bottom+2 && box.y+box.height > candle.top-2, half = body ? Math.max(2,candle.half+2) : 2
      if (box.x < candle.x+half && box.x+box.width > candle.x-half) return false
    }
    return true
  }
  for (const mark of shown) {
    const candle = candles[mark.index-from]!, above = mark.side === 'above'
    const lines = boxLines(mark.lines,most), width = Math.ceil(Math.max(...lines.map(textWidth)))+14, height = lines.length*lineHeight+6
    const wick = above ? candle.high : candle.low
    const level = (dots.get(mark.index+mark.side) ?? 0)
    const dot = {x:candle.x,y:clamp(above ? wick-6-level*7 : wick+6+level*7,top,bottom)}
    let box:ExtremaRect|undefined
    if (width <= right-left) {
      const xs = [candle.x-width/2,candle.x-width+12,candle.x-12,candle.x-width-8,candle.x+8].map(x => clamp(x,left,right-width))
      const spots:ExtremaRect[] = []
      // Days in a row say the same: a word close by is enough for them, and another one
      // stands only right at its candle, clear of the others.
      const word = mark.tag+'/'+mark.side+lines.join('\n'), said = written.get(word) ?? []
      const again = said.some(x => Math.abs(x-candle.x) < width*1.6)
      for (let far = near; far <= (again ? near+11 : farthest); far += 11) for (const x of xs) {
        const y = above ? wick-far-height : wick+far
        if (y >= top && y+height <= bottom) spots.push({x,y,width,height})
      }
      const free = spots.filter(spot => busy.every(other => !covers(spot,other)))
      // Over other candles only close to its own: a long line across them says little.
      box = free.find(clear)
      if (!box && !again) box = free.find(spot => Math.abs(above ? wick-spot.y-height : spot.y-wick) <= near+11)
      // At the edge of the chart, or where the highest price is written: beside the wick.
      if (!box && !again) search: for (const aside of [10,26,46]) for (let down = 0; down <= height; down += 7) for (const x of [candle.x-width-aside,candle.x+aside]) {
        const spot = {x,y:above ? wick-height/2+down : wick-height/2-down,width,height}
        if (x >= left && x+width <= right && spot.y >= top && spot.y+height <= bottom && clear(spot) && busy.every(other => !covers(spot,other))) {box = spot; break search}
      }
      if (box) written.set(word,[...said,candle.x])
    }
    if (!box) {
      dots.set(mark.index+mark.side,level+1)
      placed.push({mark,lines,x:candle.x,dot})
      continue
    }
    busy.push(box)
    // To the nearest point of the box, a little inside its corners.
    const beside = candle.x < box.x || candle.x > box.x+width, end = above ? box.y+height : box.y
    const to = beside && (above ? end > wick : end < wick) ? [clamp(candle.x,box.x,box.x+width),clamp(wick,box.y+4,box.y+height-4)] : [clamp(candle.x,box.x+5,box.x+width-5),end]
    placed.push({mark,lines,x:candle.x,dot,box,leader:[[candle.x,wick+(above ? -2 : 2)],to]})
  }
  return placed.reverse()
}

/** The marks as ECharts shapes, for the minute charts. */
export function tagShapes(placed:readonly PlacedTag[]) {
  return placed.flatMap<Record<string,unknown>>(({mark,lines,box,leader,dot}) => {
    const color = tagColors[mark.color], dash = mark.forming ? [3,3] : undefined
    if (!box) return [{type:'circle',silent:true,shape:{cx:dot.x,cy:dot.y,r:3},style:{fill:color}}]
    return [
      {type:'polyline',silent:true,shape:{points:leader},style:{stroke:color,lineWidth:1.2,fill:'none',lineDash:dash}},
      {type:'rect',silent:true,shape:{...box,r:4},style:{fill:EXTREMA_STYLE.background,stroke:color,lineWidth:1.2,lineDash:dash}},
      ...lines.map((text,i) => ({type:'text',silent:true,style:{x:box.x+7,y:box.y+3+lineHeight*(i+.5),text,fill:EXTREMA_STYLE.text,fontSize,fontFamily:TAG_FONT,verticalAlign:'middle'}})),
    ]
  })
}
export const tagTextY = (box:ExtremaRect,line:number) => box.y+3+lineHeight*line+12
