// K線標籤 (user, 2026-12-30): the texts a member's Pine script writes on
// candles, shown on the stock page's own charts. From the script's model to
// what is on which candle; the calculation is chart-tag-engine.ts, the
// drawing chart-tag-layout.ts.
import {textRules} from './conditions.ts'
import {themed} from './theme-colors.ts'

/** `script`: what a Pine script writes; `screener`: 進場 on the days a 快速選股 template
 *  selects the stock (user, 2026-12-31). */
export type TagKind = 'script'|'screener'
export type ChartTag = {id:number;kind:TagKind;name:string;screener_id:number|null;script_id:number|null;source:string;match:'any'|'drawn';phrases:string[]
  color:TagColor;timeframes:string[];enabled:boolean;problem?:string
  /** The template's name, and what changes with it. */
  screener?:string;version?:string}
export type TagDraft = Omit<ChartTag,'id'|'problem'|'screener'|'version'>
/** A template to ask the days of. */
export type TagScreen = {id:number;version:string;name:string}
/** What a tag's texts come from: a script, by its source, or a template. */
export type TagOrigin = {key:string;script?:string;screen?:TagScreen}
export const scriptOrigin = (source:string):TagOrigin => ({key:source,script:source})
export const screenOrigin = (screen:TagScreen):TagOrigin => ({key:'screener:'+screen.id+':'+screen.version,screen})
export const tagOrigin = (tag:Pick<ChartTag,'kind'|'source'|'screener_id'|'screener'|'version'>):TagOrigin => tag.kind === 'screener'
  ? screenOrigin({id:tag.screener_id ?? 0,version:tag.version ?? '',name:tag.screener ?? ''}) : scriptOrigin(tag.source)

/** What the days a template selected say. */
export const selectedWord = '進場'
export const selectedTexts = (days:readonly string[],screener:string):TagText[] => days.map(day => ({time:Date.parse(day+'T09:00:00+08:00'),
  side:'below',text:selectedWord,tooltip:`選股範本「${screener}」選中`,forming:false}))
/** The marks as a list, the newest first: those of one tag, or all, that say what is looked for. */
export function listedMarks(marks:readonly TagMark[],tag:number,find:string):TagMark[] {
  const words = find.trim().toLowerCase()
  return marks.filter(mark => (!tag || mark.tag === tag) && (!words || [mark.name,...mark.full].some(text => text.toLowerCase().includes(words)))).reverse()
}
export const addDays = (date:string,days:number) => new Date(Date.parse(date+'T00:00:00Z')+days*86_400_000).toISOString().slice(0,10)
/** Why a template cannot tell its days of one stock, in a few words, or '' (ScreenDefinition.DaysOfOneStock). */
export function unusableScreen(definition:{pine?:unknown;condition?:unknown;sort?:unknown}):string {
  if (definition.pine || textRules(definition.condition as never).length) return '含 Pine 腳本，不支援'
  return /"field":"intraday_/.test(JSON.stringify([definition.condition,definition.sort])) ? '含盤中價條件，不支援' : ''
}

/** The charts of the stock page: daily candles and the minute intervals. */
export const tagTimeframes:[string,string][] = [['1D','日 K'],['1','1 分'],['5','5 分'],['10','10 分'],['15','15 分'],['30','30 分'],['60','60 分']]
export const tagColorNames = {gold:'金',red:'紅',green:'綠',blue:'藍',purple:'紫',cyan:'青',orange:'橘',gray:'灰'} as const
export type TagColor = keyof typeof tagColorNames
/** Read in the current colour theme (theme-colors.ts); the values are the dark theme's. */
export const tagColors:Record<TagColor,string> = themed({gold:'#dec18c',red:'#ee7f87',green:'#62c7aa',blue:'#8fc8ff',
  purple:'#bba0ee',cyan:'#6fd3e3',orange:'#f2a65a',gray:'#acb7c6'})

type ModelLabel = {text?:unknown;tooltip?:unknown;xloc?:unknown;x?:unknown;y?:unknown;yloc?:unknown;style?:unknown}
export type TagModel = {labels?:readonly ModelLabel[];anchorTime?:number}
export type TagBar = {time:number;high:number;low:number;forming?:boolean}
/** A text of the script on one candle: the candle's opening time. */
export type TagText = {time:number;side:'above'|'below';text:string;tooltip?:string;forming:boolean}

/** A short name for a script: one may be hundreds of kilobytes. */
export function scriptKey(source:string) {
  let a = 0x811c9dc5, b = 0x01000193
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i)
    a = Math.imul(a^code,0x01000193)
    b = Math.imul(b+code,0x5bd1e995)^(b>>>15)
  }
  return source.length+'-'+(a>>>0).toString(16)+(b>>>0).toString(16)
}

/** The last bar at or before a time. */
function barAt(bars:readonly {time:number}[],time:number) {
  let lo = 0, hi = bars.length
  while (lo < hi) {
    const mid = (lo+hi)>>>1
    if (bars[mid].time <= time) lo = mid+1
    else hi = mid
  }
  return lo-1
}

/** Which side of its candle a text goes to. The script's own candle tells: it may be
 *  adjusted for a split, and the page's is not. */
function sideOf(label:ModelLabel,bar:TagBar,overlay:boolean):'above'|'below' {
  if (label.yloc === 'abovebar' || label.yloc === 'top') return 'above'
  if (label.yloc === 'belowbar' || label.yloc === 'bottom') return 'below'
  // A bubble stands on the side its arrow does not point to.
  if (label.style === 'label_down') return 'above'
  if (label.style === 'label_up') return 'below'
  // On a pane of its own, the script's heights are no prices.
  return !overlay || typeof label.y !== 'number' || !(label.y < (bar.high+bar.low)/2) ? 'above' : 'below'
}

/** Every text of a model, with the candle it is on. One to the right of the last candle
 *  says how the stock stands now: it goes with the last. */
export function tagTexts(model:TagModel,bars:readonly TagBar[],overlay = true):TagText[] {
  if (!bars.length || !model.labels?.length) return []
  const anchor = model.anchorTime === undefined ? 0 : bars.findIndex(bar => bar.time === model.anchorTime)
  if (anchor < 0) return []
  const texts:TagText[] = []
  for (const label of model.labels) {
    if (typeof label.text !== 'string' || !label.text.trim() || typeof label.x !== 'number' || !Number.isFinite(label.x)) continue
    const at = label.xloc === 'bar_time' ? barAt(bars,label.x) : anchor+Math.round(label.x)
    if (at < 0) continue
    const bar = bars[Math.min(at,bars.length-1)]
    texts.push({time:bar.time,side:sideOf(label,bar,overlay),text:label.text,
      ...typeof label.tooltip === 'string' && label.tooltip.trim() ? {tooltip:label.tooltip} : {},forming:bar.forming === true})
  }
  return texts
}

/** A text's lines, trimmed (internal/pinetext Lines). */
export const linesOf = (text:string) => text.split('\n').map(line => line.trim()).filter(Boolean)
/** The lines a tag shows of a text: those that contain one of its phrases, or, of a tag
 *  that shows every text, the first. */
export function shownLines(text:string,tag:Pick<ChartTag,'match'|'phrases'>):string[] {
  const lines = linesOf(text)
  if (tag.match === 'drawn') return lines.slice(0,1)
  return [...new Set(lines.filter(line => tag.phrases.some(phrase => phrase !== '' && line.includes(phrase))))]
}

/** What one tag puts on one side of one candle of the chart. */
export type TagMark = {tag:number;name:string;color:TagColor;index:number;side:'above'|'below';lines:string[]
  /** The texts as the script wrote them, for the tooltip. */
  full:string[]
  /** The candle is still under way: the text may go again. */
  forming:boolean}

/** The marks of the tags on a chart's candles. `indexOf`: the chart's candle that a time is on, or -1.
 *  A tag that shows every text leaves out what another one of the script says there already. */
export function tagMarks(tags:readonly Pick<ChartTag,'id'|'kind'|'name'|'color'|'match'|'phrases'|'source'|'screener_id'|'screener'|'version'>[],
  texts:(key:string) => readonly TagText[]|undefined,indexOf:(time:number) => number):TagMark[] {
  const marks:TagMark[] = [], said = new Set<string>()
  // Those that look for something first: they are placed first, too.
  for (const tag of [...tags].sort((a,b) => Number(a.match === 'drawn')-Number(b.match === 'drawn'))) {
    const byCandle = new Map<string,TagMark>(), {key:origin} = tagOrigin(tag)
    for (const text of texts(origin) ?? []) {
      const found = shownLines(text.text,tag), index = found.length ? indexOf(text.time) : -1
      if (index < 0) continue
      const lines = tag.match === 'drawn' ? found.filter(line => !said.has(JSON.stringify([origin,index,text.side,line]))) : found
      if (!lines.length) continue
      if (tag.match !== 'drawn') for (const line of lines) said.add(JSON.stringify([origin,index,text.side,line]))
      const key = index+text.side, mark = byCandle.get(key)
      const full = text.text.trim()+(text.tooltip ? '\n'+text.tooltip.trim() : '')
      if (!mark) byCandle.set(key,{tag:tag.id,name:tag.name,color:tag.color,index,side:text.side,lines,full:[full],forming:text.forming})
      else {
        mark.lines = [...new Set([...mark.lines,...lines])]
        if (!mark.full.includes(full)) mark.full.push(full)
      }
    }
    marks.push(...byCandle.values())
  }
  return marks.sort((a,b) => a.index-b.index)
}

/** Finds a chart's candle by the opening time of the script's: the one it opens in, of the
 *  same day. `starts` are the chart's own, in order; NaN is a gap. */
export function candleFinder(starts:readonly number[],days:readonly string[]) {
  const known = starts.map((time,index) => ({time,index})).filter(entry => Number.isFinite(entry.time))
  return (time:number) => {
    const at = barAt(known,time)
    if (at < 0) return -1
    const {index} = known[at]
    return days[index] === taipeiDay(time) ? index : -1
  }
}
export const taipeiDay = (time:number) => new Date(time+8*3_600_000).toISOString().slice(0,10)

/** The lines the script really wrote on this stock's candles, with how many of them, most first. */
export function seenLines(texts:readonly TagText[],most = 200):{text:string;stocks:number}[] {
  const counts = new Map<string,Set<number>>()
  for (const {text,time} of texts) for (const line of linesOf(text)) {
    const on = counts.get(line)
    if (on) on.add(time); else counts.set(line,new Set([time]))
  }
  return [...counts].map(([text,on]) => ({text,stocks:on.size})).sort((a,b) => b.stocks-a.stocks || a.text.localeCompare(b.text,'zh-Hant')).slice(0,most)
}

export const newTag = (color:TagColor,timeframe:string,kind:TagKind = 'script'):TagDraft => ({kind,name:'',screener_id:null,script_id:null,source:'',
  match:kind === 'screener' ? 'drawn' : 'any',phrases:[],color,timeframes:kind === 'screener' || timeframe === '1D' ? ['1D'] : ['1D',timeframe],enabled:true})
/** The first colour no other tag has. */
export const freeColor = (tags:readonly Pick<ChartTag,'color'>[]) =>
  (Object.keys(tagColorNames) as TagColor[]).find(color => !tags.some(tag => tag.color === color)) ?? 'gold'
/** Why a tag cannot be saved, and the part of the form it is about. */
export function tagProblem(draft:TagDraft):{field:string;message:string}|null {
  if (draft.kind === 'screener' && draft.screener_id === null) return {field:'tag-screener',message:'請選擇快速選股範本。'}
  if (draft.kind === 'script' && !draft.source.trim()) return {field:'tag-script',message:'請選擇或貼上 Pine 腳本。'}
  if (!draft.name.trim()) return {field:'tag-name',message:'請填標籤名稱。'}
  if (draft.match === 'any' && !draft.phrases.length) return {field:'tag-phrases',message:'請至少勾選一個要找的文字，或改成「全部標籤都顯示」。'}
  if (!draft.timeframes.length) return {field:'tag-timeframes',message:'請至少選一種 K 線週期。'}
  return null
}
