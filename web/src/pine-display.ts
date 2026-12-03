// The five named destinations do not exhaust display.all. TradingView also
// distinguishes the remainder after removing all five. These private bits
// model those distinctions without exposing a number as a Pine value.
const destinations = ['pane','price_scale','status_line','data_window','pine_screener'] as const
const all = (1 << (destinations.length + 1)) - 1
const values = Array.from({length:all+1},()=>Symbol())
const masks = new Map(values.map((value,index)=>[value,index]))

function mask(value:symbol) {
  const result = masks.get(value)
  if(result===undefined)throw TypeError('Unknown Pine display value')
  return result
}

export const pineDisplay = Object.freeze({
  none:values[0], all:values[all],
  ...Object.fromEntries(destinations.map((key,i)=>[key,values[1<<i]])),
  __union:(left:symbol,right:symbol)=>values[mask(left)|mask(right)],
  __minus:(left:symbol,right:symbol)=>values[mask(left)&~mask(right)],
})

// Only the plot option crosses the adapter as text. Values held in Pine
// variables and passed through functions retain their identity.
export function plotDisplayOption(value:unknown) {
  if(typeof value!=='symbol')return value
  const bits=mask(value)
  if(bits===0)return 'none'
  if(bits===all)return 'all'
  return destinations.filter((_,i)=>bits&(1<<i)).join('')+(bits&(1<<destinations.length)?'~':'')
}
