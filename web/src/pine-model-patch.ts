// The model of a script as the Rust engine tells it (pine-rs/pine-draw/src/patch.rs): a
// chart of minutes has megabytes in it. The points of its long series come as columns, and
// what an update of a chart that goes on changes comes in the place of the whole.

/** `null`: the same; `v`: another value; `o`: keys with other values; `i`: items with
 *  others; `a`: the first and the last items of the list before, and those in between. */
export type Patch = null | {v:unknown} | {o:Record<string,Patch>} | {i:[number,Patch][]} | {a:[number,number,unknown[]]}

/** What `patch` makes of `old`, which stays as it is: what is the same is shared. */
export function patched(old:any,patch:Patch):any {
  if (patch === null) return old
  if ('v' in patch) return patch.v
  if ('o' in patch) {
    const next = {...old}
    for (const [key,change] of Object.entries(patch.o)) next[key] = patched(old[key],change)
    return next
  }
  if ('i' in patch) {
    const next = old.slice()
    for (const [at,change] of patch.i) next[at] = patched(old[at],change)
    return next
  }
  const [first,last,items] = patch.a
  return [...old.slice(0,first),...items,...last ? old.slice(-last) : []]
}

type Columns = {time:string|number;value:string;color?:string;colors?:string[]}
function bytesOf(text:string) {
  const native = (Uint8Array as unknown as {fromBase64?(text:string):Uint8Array<ArrayBuffer>}).fromBase64
  return native ? native.call(Uint8Array,text) : Uint8Array.from(atob(text),c => c.charCodeAt(0))
}
function pointsOf({time,value,color,colors}:Columns,times:Float64Array[]) {
  if (typeof time === 'string') times.push(new Float64Array(bytesOf(time).buffer))
  const at = typeof time === 'string' ? times[times.length-1] : times[time]
  const values = new Float64Array(bytesOf(value).buffer), painted = color && new Uint16Array(bytesOf(color).buffer)
  const points = new Array<{time:number;value:number|null;color?:string}>(values.length)
  for (let i = 0; i < values.length; i++) {
    const n = values[i], shown = n === n ? n : null
    points[i] = painted && painted[i] ? {time:at[i],value:shown,color:colors![painted[i]-1]} : {time:at[i],value:shown}
  }
  return points
}
/** What the engine told with the points of all its series: `told` itself, which is used up. */
export function unpacked<T>(told:T):T {
  const times:Float64Array[] = []
  const of = (value:any):any => {
    if (value === null || typeof value !== 'object') return value
    if (value.$points) return pointsOf(value.$points,times)
    if (Array.isArray(value)) for (let i = 0; i < value.length; i++) value[i] = of(value[i])
    else for (const key of Object.keys(value)) value[key] = of(value[key])
    return value
  }
  return of(told)
}

/** Long lists that nobody writes on: the chart takes another list for each model. */
const shared = new Set(['points','bars','barColors','trades'])
/** A model for the chart, which writes on its parts (the pane each is on), but for the
 *  points and the bars. */
export function handedOut<T>(model:T):T {
  if (Array.isArray(model)) return model.map(handedOut) as T
  if (model === null || typeof model !== 'object') return model
  return Object.fromEntries(Object.entries(model).map(([key,value]) => [key,shared.has(key) ? value : handedOut(value)])) as T
}
