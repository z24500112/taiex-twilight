export function pineColorAlpha(transparency: number): number {
  const bounded = Number.isNaN(transparency) ? 100 : Math.max(0,Math.min(100,transparency))
  return Math.round((100-bounded)*255/100)
}

export function pineV6ColorAlpha(transparency: number): number {
  const bounded = Number.isNaN(transparency) ? 100 : Math.max(0,Math.min(100,transparency))
  // Dividing before subtraction matters at half-byte boundaries, including 90%.
  return Math.round((1 - bounded / 100) * 255)
}

export function pineColorLiteral(value: string): string {
  return (value.length===7 ? value+'ff' : value).toUpperCase()
}

export function pineColorOperand(value: unknown): unknown {
  return typeof value==='string'&&/^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(value)?pineColorLiteral(value):value
}

export function pineColorInput(value: unknown): unknown {
  const normalized=pineColorOperand(value)
  if(typeof normalized!=='string'||!/^#[0-9A-F]{8}$/.test(normalized))return normalized
  const alpha=Number.parseInt(normalized.slice(7),16)
  const transparency=Math.round((255-alpha)*100/255)
  const selected=pineColorAlpha(transparency).toString(16).padStart(2,'0').toUpperCase()
  return normalized.slice(0,7)+selected
}

export interface PineColorCallPlan {
  [site: string]: true | PineColorCallPlan
}
type PineColorContext = {
  stockColorPlan?: PineColorCallPlan
  stockColorEntries?: Map<string,PineColorCallPlan>
}

export function withPineColorPlan<T>(context: PineColorContext,site: string,entry: string,run:()=>T): T {
  const previous=context.stockColorPlan
  let plan=previous?.[site]
  if(entry&&!plan){
    const entries=context.stockColorEntries??=new Map()
    plan=entries.get(entry)
    if(!plan){
      plan=JSON.parse(entry) as PineColorCallPlan
      entries.set(entry,plan)
    }
  }
  if(!previous&&!plan)return run()
  context.stockColorPlan=plan===true?undefined:plan
  const restore=()=>{context.stockColorPlan=previous}
  let result:T
  try {result=run()} catch(error) {restore();throw error}
  // A function that waits for a request keeps its plan until it is done.
  if(result instanceof Promise)return result.finally(restore) as T
  restore()
  return result
}

function colorBytes(red: number, green: number, blue: number, alpha: number): string {
  // Pine packs each input into the same word before extracting individual bytes.
  // An out-of-range component can carry bits into the next channel.
  const packed = (red | green << 8 | blue << 16 | alpha << 24) >>> 0
  const rgba = (((packed & 0xff) << 24) | ((packed & 0xff00) << 8) |
    ((packed >>> 8) & 0xff00) | (packed >>> 24)) >>> 0
  return '#'+rgba.toString(16).padStart(8,'0').toUpperCase()
}

export function pineRgb(red: number, green: number, blue: number, transparency: number, v6 = false): string {
  return colorBytes(red,green,blue,v6 ? pineV6ColorAlpha(transparency) : pineColorAlpha(transparency))
}

export function pineV6Gradient(fraction: number, from: readonly number[], to: readonly number[]): string {
  const left = 1 - fraction
  const fromAlpha = Math.round(from[3] * 255), toAlpha = Math.round(to[3] * 255)
  const alpha = fromAlpha * left + toAlpha * fraction
  if (alpha === 0) return '#00000000'
  if (fraction === 0) return colorBytes(from[0],from[1],from[2],fromAlpha)
  if (fraction === 1) return colorBytes(to[0],to[1],to[2],toAlpha)
  const opacity = alpha / 255
  // Premultiply each color in byte units before interpolating. Keep the mixed
  // alpha fractional until the channels have been converted back to straight RGB.
  const channel = (i: number) => Math.trunc((from[i]*fromAlpha/255*left + to[i]*toAlpha/255*fraction) / opacity)
  return colorBytes(channel(0),channel(1),channel(2),Math.trunc(alpha))
}
