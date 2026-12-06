// The texts a chart shows on its last bar: what the Pine script notification
// reports for each stock. A label.new() label is placed by bar index, counted
// from the model's anchor bar, or by bar time; plotshape() and plotchar() reach
// the model as one label per marked bar, placed by time.

export type LastLabel = {text:string;tooltip?:string;xloc:'bar_index'|'bar_time';x:number}
type ModelLabel = {text?:unknown;tooltip?:unknown;xloc?:unknown;x?:unknown}

/** The labels on the last bar or to its right, in the model's order. A label
 *  drawn back in time (a negative offset) is on an earlier bar and is left out. */
export function lastBarLabels(model:{labels?:readonly ModelLabel[];anchorTime?:number}, bars:readonly {time:number}[]): LastLabel[] {
  const last = bars.at(-1)
  if (!last || !model.labels?.length) return []
  const anchor = model.anchorTime===undefined ? 0 : bars.findIndex(bar=>bar.time===model.anchorTime)
  if (anchor < 0) return []
  const lastIndex = bars.length-1-anchor
  const found: LastLabel[] = []
  for (const label of model.labels) {
    if (typeof label.text!=='string' || !label.text.trim() || typeof label.x!=='number') continue
    const byTime = label.xloc==='bar_time'
    if (label.x < (byTime ? last.time : lastIndex)) continue
    found.push({text:label.text,...(typeof label.tooltip==='string'&&label.tooltip?{tooltip:label.tooltip}:{}),
      xloc:byTime?'bar_time':'bar_index',x:label.x})
  }
  return found
}
