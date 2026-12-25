// Room for the tables of the scripts. A table stands in a corner of the chart in
// front of the candles; the price scale leaves its place free, so that neither the
// candles nor the words a script writes at them are behind it (user, 2026-12-25:
// 「可是這樣k線上面的文字就會變看不到」).

export type Cover = {x:number; y:number; w:number; h:number}
/** What stands at x: from `above` pixels over the price `high` to `below` under `low`. */
export type Standing = {left:number; right:number; high:number; low:number; above:number; below:number}
export type PriceScale = {min:number; max:number; log?:boolean}

const gap=6
// Candles keep at least this part of the pane.
const least=.35

/** The scale with room for the covers at the top and at the bottom of a pane. */
export function scaleBesideTables<T extends PriceScale>(scale:T,height:number,covers:readonly Cover[],standing:readonly Standing[]):T {
  if(!covers.length||!(height>0)||!(scale.max>scale.min)||scale.log&&!(scale.min>0))return scale
  const at=(price:number)=>scale.log?Math.log(price):price
  const from=at(scale.min), to=at(scale.max)
  let low=from, high=to
  // Words at the first and the last price are not cut by the pane's edges either.
  const wide={x:-1e9,w:2e9,h:0}, places=[...covers,{...wide,y:0},{...wide,y:height}]
  // Room made at one end moves what stands at the other.
  for(let pass=0;pass<4;pass++){
    for(const cover of places){
      const top=cover.y+cover.h/2<height/2
      const edge=(top?cover.y+cover.h:height-cover.y)+gap
      for(const item of standing){
        if(item.right<cover.x-gap||item.left>cover.x+cover.w+gap)continue
        const price=at(top?item.high:item.low)
        if(!Number.isFinite(price))continue
        const share=Math.min(1-least/2,(edge+(top?item.above:item.below))/height)
        if(top)high=Math.max(high,(price-low*share)/(1-share))
        else low=Math.min(low,(price-high*share)/(1-share))
      }
    }
  }
  const spread=high-low, limit=(to-from)/least
  if(spread>limit){
    const part=(limit-(to-from))/(spread-(to-from))
    high=to+(high-to)*part
    low=from+(low-from)*part
  }
  if(high===to&&low===from)return scale
  return {...scale,min:scale.log?Math.exp(low):low,max:scale.log?Math.exp(high):high}
}

/** How far the words of a label reach from its point. */
export function labelReach(label:{style?:string;text?:string;yloc?:string},font:number):{above:number;below:number;half:number} {
  const lines=(label.text??'').split('\n'), words=lines.length*font*1.25+8, pointer=7
  // Full-width characters are as wide as the font, the others about half of it.
  const width=Math.max(...lines.map(line=>[...line].reduce((sum,c)=>sum+(c.charCodeAt(0)>0x2e7f?1:.58),0)))*font+12
  const shift=label.yloc==='abovebar'?14:0, drop=label.yloc==='belowbar'?14:0
  const reach=(above:number,below:number,half=width/2)=>({above:Math.max(0,above+shift-drop),below:Math.max(0,below+drop-shift),half})
  switch(label.style){
    case 'label_up':return reach(0,words+pointer)
    case 'label_left':case 'label_right':return reach(words/2,words/2,width+pointer)
    case 'label_center':case 'none':case 'text_outline':return reach(words/2,words/2)
    case 'label_upper_left':case 'label_upper_right':return reach(0,words+pointer,width+pointer)
    case 'label_lower_left':case 'label_lower_right':return reach(words+pointer,0,width+pointer)
    case 'label_down':case undefined:return reach(words+pointer,0)
  }
  // An arrow or another mark, with its words under it.
  return reach(font,label.text?words+font:font)
}
